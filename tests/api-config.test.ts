import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { Weft, WeftApiError, type AgUiEvent } from '../packages/sdk/src/index.ts';

async function createTestApiKey(
  runtime: ReturnType<typeof createRuntime>,
  scopes: string[],
  name = 'config-test-key',
): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, scopes }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { token: string }).token;
}

function sdkFor(runtime: ReturnType<typeof createRuntime>, apiKey: string): Weft {
  return new Weft({
    baseUrl: 'http://anonymous.local',
    apiKey,
    fetch: (input, init) => runtime.dispatchFetch(input, init as never) as never,
  });
}

test('@weft/sdk configures plugins, multi-provider agent specs, credentials, models, MCP servers, and runtime policies with secret redaction', async () => {
  const runtime = createRuntime();
  try {
    const adminKey = await createTestApiKey(runtime, [
      'agents:read',
      'agents:write',
      'config:read',
      'config:write',
      'sessions:read',
      'sessions:write',
      'sessions:run',
      'tokens:mint',
    ]);
    const weft = sdkFor(runtime, adminKey);

    // 1. Discover built-in DSH plugins via /api/v1/plugins
    const catalog = await weft.plugins.list();
    assert.ok(catalog.upstream.length > 0);
    const pluginIds = catalog.plugins.map(p => p.id);
    assert.ok(pluginIds.includes('tool-todo'), `expected tool-todo in ${JSON.stringify(pluginIds)}`);
    assert.ok(pluginIds.includes('tool-fs'), `expected tool-fs in ${JSON.stringify(pluginIds)}`);
    assert.ok(pluginIds.includes('tool-bash'), `expected tool-bash in ${JSON.stringify(pluginIds)}`);
    assert.ok(pluginIds.includes('plan-mode'), `expected plan-mode in ${JSON.stringify(pluginIds)}`);

    // 2. Write-only credentials never echo plaintext secrets anywhere
    const secretValue = 'sk-super-secret-value-99999';
    const setRes = await weft.config.credentials.set('OPENAI_API_KEY', secretValue);
    assert.equal(setRes.ref, 'OPENAI_API_KEY');
    assert.equal(setRes.configured, true);

    const listedCreds = await weft.config.credentials.list();
    assert.ok(listedCreds.some(c => c.ref === 'OPENAI_API_KEY' && c.configured));
    const describedCreds = await weft.config.credentials.list(['OPENAI_API_KEY', 'MISSING_CRED_REF']);
    assert.equal(describedCreds.find(c => c.ref === 'OPENAI_API_KEY')?.configured, true);
    assert.equal(describedCreds.find(c => c.ref === 'MISSING_CRED_REF')?.configured, false);

    // 3. Configure default model + provider settings
    const updatedModels = await weft.config.models.update({
      default: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    });
    assert.equal(updatedModels.models.defaultModel?.provider, 'deepseek-official');
    assert.equal(updatedModels.models.defaultModel?.model, 'deepseek-reasoner');
    assert.equal(updatedModels.models.defaultModel?.reasoningEffort, 'high');

    // 4. Configure remote MCP servers (redacts header values, rejects non-HTTPS/local URLs)
    const mcpHeaderSecret = 'Bearer mcp-secret-token-123';
    const savedMcp = await weft.config.mcpServers.set([
      {
        name: 'docs',
        url: 'https://mcp.example.com/stream',
        headers: { Authorization: mcpHeaderSecret },
        toolCallTimeoutMs: 30_000,
        enabled: true,
      },
    ]);
    assert.equal(savedMcp.length, 1);
    assert.equal(savedMcp[0]?.name, 'docs');
    assert.deepEqual(savedMcp[0]?.headerNames, ['Authorization']);
    assert.equal(JSON.stringify(savedMcp).includes(mcpHeaderSecret), false);

    await assert.rejects(
      () => weft.config.mcpServers.set([
        { name: 'bad', url: 'http://localhost:8080/mcp', enabled: true },
      ]),
      (err: unknown) => err instanceof WeftApiError && err.status === 400 && err.code === 'CONFIG_REJECTED',
    );

    // 5. Update runtime policy (shell, containerInstance, maxParallelToolCalls) & inspect via namespaces
    const updatedRuntime = await weft.config.runtime.update({
      shell: 'worker',
      containerInstance: 'standard-1',
      maxParallelToolCalls: 4,
    });
    assert.equal(updatedRuntime.workspaceRuntime.shell, 'worker');
    assert.equal(updatedRuntime.workspaceRuntime.containerInstance, 'standard-1');
    assert.equal(updatedRuntime.loop.maxParallelToolCalls, 4);

    const loopNs = await weft.config.namespaces.get('agent-loop');
    assert.equal(loopNs.ns, 'agent-loop');
    assert.equal(loopNs.value.maxParallelToolCalls, 4);

    // Full config view never leaks secret values
    const fullConfig = await weft.config.get();
    const serializedConfig = JSON.stringify(fullConfig);
    assert.equal(serializedConfig.includes(secretValue), false);
    assert.equal(serializedConfig.includes(mcpHeaderSecret), false);
    assert.ok(fullConfig.credentials.some(c => c.ref === 'OPENAI_API_KEY'));

    // Delete credential cleanly
    const delRes = await weft.config.credentials.delete('OPENAI_API_KEY');
    assert.equal(delRes.configured, false);
    const afterDelete = await weft.config.credentials.list(['OPENAI_API_KEY']);
    assert.equal(afterDelete[0]?.configured, false);

    // 6. Publish a cloud-dsh Agent with multi-provider model + custom plugin selection & config
    const published = await weft.agents.publish(
      {
        id: 'sdk-configured-agent',
        name: 'SDK Configured Agent',
        persona: 'You are configured completely through @weft/sdk.',
        workspaceId: 'default',
        model: { provider: 'openai', name: 'gpt-5', reasoningEffort: 'medium' },
        plugins: [
          { id: 'tool-todo', config: { allowParallelInProgress: false } },
          { id: 'tool-fs', config: {} },
          { id: 'tool-web', config: {}, disabled: true },
        ],
        allowClientPlugins: false,
      },
      0,
    );
    assert.equal(published.revision, 1);
    assert.equal(published.spec.model?.provider, 'openai');
    assert.equal(published.spec.model?.name, 'gpt-5');
    assert.equal(published.spec.model?.reasoningEffort, 'medium');
    assert.equal(published.spec.plugins.length, 3);

    const fetched = await weft.agents.get('sdk-configured-agent');
    assert.deepEqual(fetched.spec.plugins, published.spec.plugins);

    // 7. Run session with published agent + run-level model override in validation backend
    const session = await weft.sessions.create({
      title: 'SDK Agent Run',
      agent: { id: 'sdk-configured-agent' },
    });
    const agUiEvents: AgUiEvent[] = [];
    for await (const ev of session.runAgUi('hello', {
      model: { provider: 'validation', model: 'scripted' },
    })) {
      agUiEvents.push(ev);
    }
    const finished = agUiEvents.at(-1);
    assert.ok(finished && finished.type === 'RUN_FINISHED' && finished.outcome === 'success');

    // 8. Scope enforcement & non-delegable capability check
    const limitedKey = await createTestApiKey(runtime, ['sessions:read'], 'limited-key');
    const limitedWeft = sdkFor(runtime, limitedKey);
    await assert.rejects(
      () => limitedWeft.config.get(),
      (err: unknown) => err instanceof WeftApiError && err.status === 403 && err.code === 'SCOPE_DENIED',
    );
    await assert.rejects(
      () => weft.tokens.mint({
        scopes: ['config:read'],
        resource: { kind: 'session', id: session.id },
      }),
      (err: unknown) => err instanceof WeftApiError && err.status === 403 && err.code === 'SCOPE_DENIED',
    );
  } finally {
    await runtime.dispose();
  }
});
