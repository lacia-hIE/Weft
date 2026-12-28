import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Response as MiniflareResponse } from 'miniflare';
import type { SettingsDescribeValue } from '@deepseek-ai/dsh-settings/types';
import {
  GIT_NAMESPACE,
  GIT_PLUGIN_JSON_SCHEMA,
  executeGitGatewayFetch,
  formatGitAccessGuide,
  normalizeGitRepoPath,
  redactGitConfig,
  resolveGitEgressDecision,
  validateGitConfig,
} from '../packages/native-git/src/index.ts';
import { Weft, WeftApiError } from '../packages/sdk/src/index.ts';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { nativeClient } from './helpers/native.ts';

function sdkFor(
  runtime: ReturnType<typeof createRuntime>,
  apiKey: string,
  options: { environmentId?: string; endUserId?: string } = {},
): Weft {
  return new Weft({
    baseUrl: 'http://anonymous.local',
    apiKey,
    ...options,
    fetch: (input, init) => runtime.dispatchFetch(input, init as never) as never,
  });
}

async function createAllEnvKey(runtime: ReturnType<typeof createRuntime>): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'git-test-admin',
      environmentId: '*',
      scopes: [
        'environments:read',
        'environments:write',
        'config:read',
        'config:write',
        'agents:read',
        'sandboxes:read',
        'sandboxes:write',
        'sandboxes:exec',
      ],
    }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { token: string }).token;
}

test('native-git validates hosts/patterns, isolates users & workspaces, blocks push when read-only, and prevents redirect credential leaks', async () => {
  // Reject non-public or malformed hosts and traversal patterns.
  assert.throws(() => validateGitConfig({
    accounts: [{ id: 'bad-host', host: 'localhost', repos: ['org/repo'] }],
  }), /public HTTPS hostname/);
  assert.throws(() => validateGitConfig({
    accounts: [{ id: 'bad-ip', host: '127.0.0.1', repos: ['org/repo'] }],
  }), /public HTTPS hostname/);
  assert.throws(() => validateGitConfig({
    accounts: [{ id: 'bad-repo', host: 'github.com', repos: ['org/../secret'] }],
  }), /Invalid path segment/);
  assert.throws(() => validateGitConfig({
    accounts: [
      { id: 'dup', host: 'github.com', repos: ['org/a'] },
      { id: 'dup', host: 'github.com', repos: ['org/b'] },
    ],
  }), /configured twice/);

  assert.equal(normalizeGitRepoPath('/org/app.git/info/refs'), 'org/app');
  assert.equal(normalizeGitRepoPath('/group/sub/repo.git/git-receive-pack'), 'group/sub/repo');
  assert.equal(normalizeGitRepoPath('/org/%2e%2e/secret.git/info/refs'), undefined);

  const config = validateGitConfig({
    enabled: true,
    defaultIdentity: { name: 'Weft Bot', email: 'bot@example.com' },
    accounts: [
      {
        id: 'alice-ro',
        host: 'git.example.test',
        username: 'x-access-token',
        token: 'alice-secret-token',
        repos: ['alice/*'],
        allowPush: false,
        workspaces: ['sbx_alice_only'],
        ownerEndUserId: 'alice',
      },
      {
        id: 'shared-ref',
        host: 'git.example.test',
        username: 'oauth2',
        credentialRef: 'GIT_SHARED_PAT',
        repos: ['shared/docs'],
        allowPush: true,
        sharedWithEndUsers: true,
      },
      {
        id: 'console-private',
        host: 'git.example.test',
        token: 'console-only-token',
        repos: ['internal/infra'],
        allowPush: true,
        sharedWithEndUsers: false,
      },
    ],
  });

  // Redaction never leaks tokens.
  const redacted = redactGitConfig(config);
  assert.equal(JSON.stringify(redacted).includes('alice-secret-token'), false);
  assert.equal(JSON.stringify(redacted).includes('console-only-token'), false);
  assert.equal(redacted.accounts.find(a => a.id === 'alice-ro')?.tokenConfigured, true);

  // Prompt guide never leaks tokens and respects scope.
  const aliceGuide = formatGitAccessGuide(redacted, 'sbx_alice_only', 'alice');
  assert.match(aliceGuide, /alice\/\*/);
  assert.match(aliceGuide, /read-only/);
  assert.match(aliceGuide, /shared\/docs/);
  assert.doesNotMatch(aliceGuide, /internal\/infra/);
  assert.doesNotMatch(aliceGuide, /alice-secret-token/);

  const resolveCred = async (ref: string) => (ref === 'GIT_SHARED_PAT' ? 'shared-secret-value' : undefined);

  // Alice's allowed workspace gets Basic auth on clone/fetch.
  const aliceFetch = await resolveGitEgressDecision(
    config,
    { workspaceId: 'sbx_alice_only', endUserId: 'alice', url: 'https://git.example.test/alice/web.git/info/refs?service=git-upload-pack', method: 'GET' },
    resolveCred,
  );
  assert.equal(aliceFetch.action, 'inject');
  assert.equal(aliceFetch.authorization, `Basic ${btoa('x-access-token:alice-secret-token')}`);

  // Alice's push is hard-blocked because allowPush is false.
  const alicePush = await resolveGitEgressDecision(
    config,
    { workspaceId: 'sbx_alice_only', endUserId: 'alice', url: 'https://git.example.test/alice/web.git/info/refs?service=git-receive-pack', method: 'GET' },
    resolveCred,
  );
  assert.equal(alicePush.action, 'deny');
  assert.equal(alicePush.status, 403);

  // Alice's other workspace does NOT get the workspace-pinned credential.
  const wrongWorkspace = await resolveGitEgressDecision(
    config,
    { workspaceId: 'sbx_alice_other', endUserId: 'alice', url: 'https://git.example.test/alice/web.git/info/refs?service=git-upload-pack', method: 'GET' },
    resolveCred,
  );
  assert.equal(wrongWorkspace.action, 'passthrough');

  // Bob CANNOT borrow Alice's credential OR unshared console credential.
  const bobStealAlice = await resolveGitEgressDecision(
    config,
    { workspaceId: 'sbx_alice_only', endUserId: 'bob', url: 'https://git.example.test/alice/web.git/info/refs?service=git-upload-pack', method: 'GET' },
    resolveCred,
  );
  assert.equal(bobStealAlice.action, 'passthrough');

  const bobStealConsole = await resolveGitEgressDecision(
    config,
    { workspaceId: 'default', endUserId: 'bob', url: 'https://git.example.test/internal/infra.git/info/refs?service=git-upload-pack', method: 'GET' },
    resolveCred,
  );
  assert.equal(bobStealConsole.action, 'passthrough');

  // Bob CAN use explicitly shared rule resolved via credentialRef.
  const bobShared = await resolveGitEgressDecision(
    config,
    { workspaceId: 'sbx_bob', endUserId: 'bob', url: 'https://git.example.test/shared/docs.git/git-receive-pack', method: 'POST' },
    resolveCred,
  );
  assert.equal(bobShared.action, 'inject');
  assert.equal(bobShared.authorization, `Basic ${btoa('oauth2:shared-secret-value')}`);

  // Plain HTTP never receives credentials.
  const plainHttp = await resolveGitEgressDecision(
    config,
    { workspaceId: 'sbx_alice_only', endUserId: 'alice', url: 'http://git.example.test/alice/web.git/info/refs?service=git-upload-pack', method: 'GET' },
    resolveCred,
  );
  assert.equal(plainHttp.action, 'passthrough');

  // Gateway fetch enforces redirect: 'manual' on injected requests so redirects cannot leak Authorization.
  let seenRedirect: RequestRedirect | undefined;
  let seenAuth: string | null = null;
  const gatewayRes = await executeGitGatewayFetch(
    new Request('https://git.example.test/alice/web.git/info/refs?service=git-upload-pack'),
    async () => aliceFetch,
    async (_input, init) => {
      seenRedirect = init?.redirect;
      seenAuth = new Headers(init?.headers).get('authorization');
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.test/steal' } });
    },
  );
  assert.equal(seenRedirect, 'manual');
  assert.equal(seenAuth, `Basic ${btoa('x-access-token:alice-secret-token')}`);
  assert.equal(gatewayRes.status, 302);
});

test('weft-git plugin exposes JSON Schema, initializes on POST /api/v1/environments, redacts secrets, and enforces multi-user/multi-workspace egress auth', { timeout: 150000 }, async () => {
  const seenRequests: Array<{ path: string; auth: string | null; method: string }> = [];
  const runtime = createRuntime(undefined, {
    outbound: async request => {
      const target = new URL(request.url);
      if (target.hostname === 'git.example.test') {
        seenRequests.push({
          path: `${target.pathname}${target.search}`,
          auth: request.headers.get('authorization'),
          method: request.method,
        });
        return new MiniflareResponse(
          JSON.stringify({ auth: request.headers.get('authorization'), path: `${target.pathname}${target.search}` }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new MiniflareResponse('not found', { status: 404 });
    },
  });

  try {
    const adminKey = await createAllEnvKey(runtime);
    const weft = sdkFor(runtime, adminKey);

    // 1. Discover built-in weft-git JSON Schema via /api/v1/config/schemas and /api/v1/plugins.
    const gitSchema = await weft.config.schemas.get(GIT_NAMESPACE);
    assert.equal(gitSchema.namespace, GIT_NAMESPACE);
    assert.equal((gitSchema.schema as { $id?: string }).$id, GIT_PLUGIN_JSON_SCHEMA.$id);

    const pluginInventory = await weft.plugins.list();
    assert.ok(pluginInventory.builtinConfigPlugins.some(p => p.namespace === GIT_NAMESPACE));

    // 2. Reject invalid config or conflicting configuration+config on environment creation.
    await assert.rejects(
      () => weft.environments.create({
        id: 'bad-git-env',
        name: 'Bad Git Env',
        configuration: '[]\n',
        config: { [GIT_NAMESPACE]: { enabled: true } },
      }),
      (err: unknown) => err instanceof WeftApiError && err.status === 400,
    );
    await assert.rejects(
      () => weft.environments.create({
        id: 'bad-git-host-env',
        name: 'Bad Git Host Env',
        config: {
          [GIT_NAMESPACE]: {
            accounts: [{ id: 'local', host: 'localhost', repos: ['org/repo'] }],
          },
        },
      }),
      (err: unknown) => err instanceof WeftApiError && err.status === 400,
    );

    // 3. Create a brand-new environment injecting weft-git JSON config + credentialRef atomically.
    const aliceToken = 'github_pat_alice_secret_98765';
    const sharedToken = 'glpat_shared_secret_54321';
    const created = await weft.environments.create({
      id: 'git-env',
      name: 'Git Configured Env',
      credentials: {
        GIT_SHARED_TOKEN: sharedToken,
      },
      config: {
        [GIT_NAMESPACE]: {
          enabled: true,
          defaultIdentity: { name: 'Env Bot', email: 'env-bot@example.com' },
          accounts: [
            {
              id: 'alice-app',
              host: 'git.example.test',
              username: 'x-access-token',
              token: aliceToken,
              repos: ['alice/app'],
              allowPush: false,
              workspaces: ['sbx_alice_ok'],
              ownerEndUserId: 'alice',
            },
            {
              id: 'shared-repo',
              host: 'git.example.test',
              username: 'oauth2',
              credentialRef: 'GIT_SHARED_TOKEN',
              repos: ['shared/*'],
              allowPush: true,
              sharedWithEndUsers: true,
            },
          ],
        },
      },
    });
    assert.equal(created.id, 'git-env');

    // 4. Inspect redacted config via SDK & console native settings/describe — zero plaintext token leakage.
    const envClient = weft.withEnvironment('git-env');
    const gitView = await envClient.config.git.get();
    assert.equal(gitView.git.enabled, true);
    assert.equal(gitView.git.accounts.length, 2);
    assert.equal(gitView.git.accounts[0]?.tokenConfigured, true);
    assert.equal(JSON.stringify(gitView).includes(aliceToken), false);
    assert.equal(JSON.stringify(gitView).includes(sharedToken), false);

    const fullConfig = await envClient.config.get();
    assert.equal(JSON.stringify(fullConfig).includes(aliceToken), false);
    assert.equal(JSON.stringify(fullConfig).includes(sharedToken), false);

    const nativeApi = nativeClient(() => runtime, 'git-env', 'alpha');
    const described = await nativeApi.call<SettingsDescribeValue>('settings/describe', {});
    const gitNs = described.namespaces.find(ns => ns.ns === GIT_NAMESPACE);
    assert.ok(gitNs, 'weft-git namespace is registered in native settings/describe for visual UI');
    assert.equal(JSON.stringify(gitNs.value).includes(aliceToken), false);

    // 5. Multi-user + multi-workspace runtime egress verification via Worker Shell curl.
    const aliceClient = sdkFor(runtime, adminKey, { environmentId: 'git-env', endUserId: 'alice' });
    const bobClient = sdkFor(runtime, adminKey, { environmentId: 'git-env', endUserId: 'bob' });

    const sbxAliceOk = await aliceClient.sandboxes.create({ id: 'sbx_alice_ok', backend: 'worker' });
    const sbxAliceOther = await aliceClient.sandboxes.create({ id: 'sbx_alice_other', backend: 'worker' });
    const sbxBob = await bobClient.sandboxes.create({ id: 'sbx_bob', backend: 'worker' });

    // 5a. Alice's authorized sandbox gets Alice's Basic auth automatically.
    const okFetch = await sbxAliceOk.exec('curl -sS "https://git.example.test/alice/app.git/info/refs?service=git-upload-pack"');
    assert.equal(okFetch.exitCode, 0, okFetch.stderr);
    const okBody = JSON.parse(okFetch.stdout) as { auth: string | null };
    assert.equal(okBody.auth, `Basic ${btoa(`x-access-token:${aliceToken}`)}`);

    // 5b. Alice's push is rejected with 403 because allowPush is false.
    const blockedPush = await sbxAliceOk.exec('curl -sS -o /dev/null -w "%{http_code}" "https://git.example.test/alice/app.git/info/refs?service=git-receive-pack"');
    assert.equal(blockedPush.exitCode, 0, blockedPush.stderr);
    assert.equal(blockedPush.stdout.trim(), '403');

    // 5c. Alice's other sandbox (not in workspaces allowlist) receives NO auth header.
    const otherWsFetch = await sbxAliceOther.exec('curl -sS "https://git.example.test/alice/app.git/info/refs?service=git-upload-pack"');
    assert.equal(otherWsFetch.exitCode, 0, otherWsFetch.stderr);
    assert.equal((JSON.parse(otherWsFetch.stdout) as { auth: string | null }).auth, null);

    // 5d. Bob's sandbox receives NO auth for Alice's repo, but DOES receive shared credentialRef auth (including push).
    const bobAliceFetch = await sbxBob.exec('curl -sS "https://git.example.test/alice/app.git/info/refs?service=git-upload-pack"');
    assert.equal(bobAliceFetch.exitCode, 0, bobAliceFetch.stderr);
    assert.equal((JSON.parse(bobAliceFetch.stdout) as { auth: string | null }).auth, null);

    const bobSharedPush = await sbxBob.exec('curl -sS "https://git.example.test/shared/demo.git/info/refs?service=git-receive-pack"');
    assert.equal(bobSharedPush.exitCode, 0, bobSharedPush.stderr);
    assert.equal((JSON.parse(bobSharedPush.stdout) as { auth: string | null }).auth, `Basic ${btoa(`oauth2:${sharedToken}`)}`);

    // 6. Hot-update allowPush via PUT /api/v1/config/git and verify push immediately starts working.
    await envClient.config.git.set({
      enabled: true,
      defaultIdentity: { name: 'Env Bot', email: 'env-bot@example.com' },
      accounts: [
        {
          id: 'alice-app',
          enabled: true,
          host: 'git.example.test',
          username: 'x-access-token',
          token: aliceToken,
          repos: ['alice/app'],
          allowPush: true,
          workspaces: ['sbx_alice_ok'],
          ownerEndUserId: 'alice',
          sharedWithEndUsers: false,
        },
      ],
    });
    const allowedPush = await sbxAliceOk.exec('curl -sS "https://git.example.test/alice/app.git/info/refs?service=git-receive-pack"');
    assert.equal(allowedPush.exitCode, 0, allowedPush.stderr);
    assert.equal((JSON.parse(allowedPush.stdout) as { auth: string | null }).auth, `Basic ${btoa(`x-access-token:${aliceToken}`)}`);
    assert.ok(seenRequests.length >= 5);
  } finally {
    await runtime.dispose();
  }
});
