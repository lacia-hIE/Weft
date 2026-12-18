import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Response as MiniflareResponse } from 'miniflare';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { Weft, WeftApiError, type RuntimeEvent } from '../packages/sdk/src/index.ts';

async function createTestApiKey(
  runtime: ReturnType<typeof createRuntime>,
  scopes: string[],
): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'runs-test-key', scopes }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { token: string }).token;
}

function sdkFor(runtime: ReturnType<typeof createRuntime>, apiKey: string, endUserId?: string): Weft {
  return new Weft({
    baseUrl: 'http://anonymous.local',
    apiKey,
    ...(endUserId ? { endUserId } : {}),
    fetch: (input, init) => runtime.dispatchFetch(input, init as never) as never,
  });
}

test('@weft/sdk drives standalone sandbox + streaming/async Durable Agent runs, idempotency, resume and capability isolation', async () => {
  const callbacks: { url: string; signature: string | null; deliveryId: string | null; body: unknown }[] = [];
  const runtime = createRuntime(undefined, {
    outbound: async request => {
      const target = new URL(request.url);
      if (target.hostname === 'hooks.customer.example') {
        callbacks.push({
          url: request.url,
          signature: request.headers.get('x-weft-signature'),
          deliveryId: request.headers.get('x-weft-delivery-id'),
          body: await request.json(),
        });
        return new MiniflareResponse(JSON.stringify({ received: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new MiniflareResponse('unexpected outbound', { status: 502 });
    },
  });

  try {
    const apiKey = await createTestApiKey(runtime, [
      'sandboxes:read',
      'sandboxes:write',
      'sandboxes:exec',
      'sessions:read',
      'sessions:write',
      'sessions:run',
      'sessions:approve',
      'agents:read',
      'tokens:mint',
    ]);

    const weft = sdkFor(runtime, apiKey, 'customer_42');
    const whoami = await weft.whoami();
    assert.equal(whoami.tenantId, tenantId('alpha'));
    assert.equal(whoami.endUserId, 'customer_42');

    // 1. Create a standalone sandbox and verify file + exec via SDK.
    const sandbox = await weft.sandboxes.create({ backend: 'worker' });
    await sandbox.files.write('/workspace/note.txt', 'runtime ok');
    const execRes = await sandbox.exec('cat /workspace/note.txt');
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.stdout.trim(), 'runtime ok');

    // 2. Create a durable session mounted to that sandbox.
    const session = await weft.sessions.create({
      title: 'SDK test session',
      sandboxId: sandbox.id,
      metadata: { source: 'sdk-test' },
    });
    assert.equal(session.record.sandboxId, sandbox.id);
    assert.equal(session.record.endUserId, 'customer_42');

    // 3. Stream a real Agent run (triggers tool call + assistant response in scripted model).
    const streamed: RuntimeEvent[] = [];
    for await (const event of session.run('Use your identity tool')) {
      streamed.push(event);
    }
    assert.equal(streamed[0]?.type, 'run.started');
    assert.ok(streamed.some(ev => ev.type === 'tool.started'), 'expected tool.started event');
    assert.ok(streamed.some(ev => ev.type === 'tool.completed'), 'expected tool.completed event');
    const completed = streamed.find(ev => ev.type === 'run.completed');
    assert.ok(completed && completed.type === 'run.completed', `expected run.completed, got ${JSON.stringify(streamed)}`);
    assert.equal(completed.outputText, `Tenant: ${tenantId('alpha')}`);

    // 4. Verify persisted event pagination via session.events().
    const allEvents = await session.events();
    assert.ok(allEvents.events.length >= 2);
    assert.ok(allEvents.lastSeq >= 0);
    const tailEvents = await session.events({ afterSeq: allEvents.lastSeq });
    assert.equal(tailEvents.events.length, 0);
    const consolePath = `/v1/tenants/${tenantId('alpha')}/native/runtime-sessions/${session.id}`;
    const detail = await runtime.dispatchFetch(url('alpha', consolePath));
    assert.equal(detail.status, 200);
    const body = await detail.json() as {runs: {outputText?: string; status: string}[]};
    assert.equal(body.runs[0]?.status, 'completed');
    assert.equal(body.runs[0]?.outputText, `Tenant: ${tenantId('alpha')}`);
    const history = await runtime.dispatchFetch(url('alpha', `${consolePath}/events`));
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), allEvents);

    // 5. Reject unsafe callbackUrl (SSRF guard).
    await assert.rejects(
      () => session.startRun('hello', { callbackUrl: 'https://127.0.0.1/hook' }),
      (error: unknown) => error instanceof WeftApiError && error.status === 400 && error.code === 'INVALID_CALLBACK_URL',
    );

    // 6. Async run (202) with idempotencyKey + signed webhook callback.
    const started = await session.startRun('hello async runtime', {
      idempotencyKey: 'req-async-1',
      callbackUrl: 'https://hooks.customer.example/weft',
    });
    assert.equal(started.deduplicated, undefined);

    // Duplicate idempotencyKey returns the exact same run without spawning a second turn.
    const replay = await session.startRun('hello async runtime', {
      idempotencyKey: 'req-async-1',
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.run.id, started.run.id);

    // Poll until the background run finishes and delivers its HMAC-signed callback.
    let finalRun = started.run;
    for (let i = 0; i < 60; i++) {
      finalRun = await weft.runs.get(started.run.id);
      if (finalRun.status !== 'running' && callbacks.length > 0) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(finalRun.status, 'completed');
    assert.equal(finalRun.outputText, `Tenant: ${tenantId('alpha')}`);
    assert.equal(callbacks.length, 1);
    assert.match(callbacks[0]!.signature ?? '', /^sha256=[a-f0-9]{64}$/);
    assert.equal(callbacks[0]!.deliveryId, `cb_${started.run.id}`);
    const cbBody = callbacks[0]!.body as { event: string; runId: string; sessionId: string };
    assert.equal(cbBody.event, 'run.completed');
    assert.equal(cbBody.runId, started.run.id);
    assert.equal(cbBody.sessionId, session.id);

    // 7. Capability token scoped to this session can read it, cannot read another session.
    const otherSession = await weft.sessions.create({ title: 'other' });
    const minted = await weft.tokens.mint({
      scopes: ['sessions:read'],
      resource: { kind: 'session', id: session.id },
      endUserId: 'customer_42',
    });
    const capSdk = sdkFor(runtime, minted.token);
    const allowed = await capSdk.sessions.get(session.id);
    assert.equal(allowed.id, session.id);
    await assert.rejects(
      () => capSdk.sessions.get(otherSession.id),
      (error: unknown) => error instanceof WeftApiError && error.status === 403 && error.code === 'RESOURCE_DENIED',
    );

    // 8. Agents listing via SDK works.
    const agents = await weft.agents.list();
    assert.ok(Array.isArray(agents));
  } finally {
    await runtime.dispose();
  }
});
