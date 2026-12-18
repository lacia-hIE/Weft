import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { Weft, WeftApiError } from '../packages/sdk/src/index.ts';

function sdkFor(
  runtime: ReturnType<typeof createRuntime>,
  apiKey: string,
  environmentId?: string,
): Weft {
  return new Weft({
    baseUrl: 'http://anonymous.local',
    apiKey,
    ...(environmentId ? { environmentId } : {}),
    fetch: (input, init) => runtime.dispatchFetch(input, init as never) as never,
  });
}

test('unified API keys with "*" scope create/manage environments, target them via X-Weft-Environment and isolate pinned keys', async () => {
  const runtime = createRuntime();
  try {
    const alphaTenant = tenantId('alpha');

    // Create a unified all-environments API key from console (/v1/tenants/:tenantId/api-keys).
    const createAllKey = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/api-keys`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'platform-admin',
        environmentId: '*',
        scopes: [
          'environments:read',
          'environments:write',
          'environments:lifecycle',
          'sandboxes:read',
          'sandboxes:write',
          'sandboxes:exec',
          'keys:read',
          'keys:write',
        ],
      }),
    });
    assert.equal(createAllKey.status, 201, await createAllKey.clone().text());
    const allKey = (await createAllKey.json()) as { key: { id: string; environmentId: string }; token: string };
    assert.equal(allKey.key.environmentId, '*');

    const weft = sdkFor(runtime, allKey.token);

    // whoami reports keyEnvironmentId = '*' and default effective environmentId.
    const whoami = await weft.whoami();
    assert.equal(whoami.keyEnvironmentId, '*');
    assert.equal(whoami.environmentId, 'default');

    // Programmatically create a brand-new environment via /api/v1/environments.
    const createdEnv = await weft.environments.create({ id: 'api-created-env', name: 'API Created Env' });
    assert.equal(createdEnv.id, 'api-created-env');
    assert.equal(createdEnv.name, 'API Created Env');

    // List and rename environment via API.
    const envList = await weft.environments.list();
    assert.ok(envList.some(item => item.id === 'api-created-env'));
    const renamed = await weft.environments.rename('api-created-env', 'Renamed Via API');
    assert.equal(renamed.name, 'Renamed Via API');

    // Use withEnvironment(env.id) to run a Sandbox directly inside the newly created environment.
    const scoped = weft.withEnvironment('api-created-env');
    const scopedWhoami = await scoped.whoami();
    assert.equal(scopedWhoami.keyEnvironmentId, '*');
    assert.equal(scopedWhoami.environmentId, 'api-created-env');

    const sandbox = await scoped.sandboxes.create({ id: 'sbx_in_new_env', backend: 'worker' });
    await sandbox.files.write('/workspace/hello.txt', 'from-new-env');
    const exec = await sandbox.exec('cat /workspace/hello.txt');
    assert.equal(exec.exitCode, 0);
    assert.equal(exec.stdout.trim(), 'from-new-env');

    // Use the "*" key to mint an environment-pinned key for api-created-env.
    const pinnedCreated = await weft.apiKeys.create({
      name: 'env-only-worker',
      environmentId: 'api-created-env',
      scopes: ['environments:read', 'environments:write', 'sandboxes:read'],
    });
    assert.equal(pinnedCreated.key.environmentId, 'api-created-env');

    const pinnedWeft = sdkFor(runtime, pinnedCreated.token);
    // Pinned key can read its own environment and sandbox.
    const pinnedEnv = await pinnedWeft.environments.get('api-created-env');
    assert.equal(pinnedEnv.id, 'api-created-env');
    const pinnedSandboxes = await pinnedWeft.sandboxes.list();
    assert.deepEqual(pinnedSandboxes.map(s => s.id), ['sbx_in_new_env']);

    // Pinned key CANNOT create new environments or access another environment via X-Weft-Environment.
    await assert.rejects(
      () => pinnedWeft.environments.create({ id: 'forbidden-env', name: 'Forbidden' }),
      (error: unknown) => error instanceof WeftApiError && error.status === 403 && error.code === 'ENVIRONMENT_DENIED',
    );
    await assert.rejects(
      () => pinnedWeft.withEnvironment('default').sandboxes.list(),
      (error: unknown) => error instanceof WeftApiError && error.status === 403 && error.code === 'ENVIRONMENT_DENIED',
    );

    // Suspend the new environment via API -> "*" key can still inspect/resume it!
    await weft.environments.suspend('api-created-env');
    // Wait until suspend settles, then resume via API.
    for (let i = 0; i < 40; i++) {
      const current = await weft.environments.get('api-created-env');
      if (current.status === 'paused') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // While paused, sandbox calls against api-created-env return 409, while lifecycle resume succeeds.
    await assert.rejects(
      () => scoped.sandboxes.list(),
      (error: unknown) => error instanceof WeftApiError && error.status === 409 && error.code === 'ENVIRONMENT_UNAVAILABLE',
    );
    await weft.environments.resume('api-created-env');
    for (let i = 0; i < 40; i++) {
      const current = await weft.environments.get('api-created-env');
      if (!current.status || current.status === 'ready') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const resumedList = await scoped.sandboxes.list();
    assert.deepEqual(resumedList.map(s => s.id), ['sbx_in_new_env']);

    // Deleting api-created-env revokes its pinned key while keeping the "*" key active!
    await weft.environments.delete('api-created-env');
    for (let i = 0; i < 40; i++) {
      const list = await weft.environments.list();
      if (!list.some(item => item.id === 'api-created-env')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await assert.rejects(
      () => pinnedWeft.whoami(),
      (error: unknown) => error instanceof WeftApiError && (error.status === 401 || error.status === 410),
    );
    const stillAlive = await weft.whoami();
    assert.equal(stillAlive.keyEnvironmentId, '*');
  } finally {
    await runtime.dispose();
  }
});
