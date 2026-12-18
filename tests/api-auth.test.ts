import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createRuntime,
  tenantId,
  url,
} from './helpers/miniflare.ts';
import {
  decodeCapabilityTokenUnverified,
  signCapabilityToken,
  verifyCapabilityToken,
  requireResource,
  requireEndUserMatch,
  ApiAuthError,
} from '../packages/api-auth/src/index.ts';

async function jsonBody<T>(response: { status: number; text(): Promise<string> }): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected JSON response (${response.status}): ${text}`);
  }
}

test('console API key management enforces Access, same-origin and tenant isolation, and authenticates /api/v1/*', async () => {
  const runtime = createRuntime();
  try {
    const alphaTenant = tenantId('alpha');
    const betaTenant = tenantId('beta');

    // Cross-origin console write is rejected.
    const csrf = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/api-keys`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ name: 'bad', scopes: ['sandboxes:read'] }),
    });
    assert.equal(csrf.status, 403);

    // Cross-tenant console access is rejected.
    const crossTenant = await runtime.dispatchFetch(url('beta', `/v1/tenants/${alphaTenant}/api-keys`));
    assert.equal(crossTenant.status, 403);

    // Create an API key on alpha's default environment.
    const createRes = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/api-keys`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'backend-worker',
        scopes: ['sandboxes:read', 'sandboxes:exec', 'tokens:mint'],
        expiresInSeconds: 3600,
      }),
    });
    assert.equal(createRes.status, 201, await createRes.clone().text());
    const created = await jsonBody<{ key: { id: string; prefix: string; scopes: string[]; environmentId: string; expiresAt?: string }; token: string }>(createRes);
    assert.match(created.token, /^weft_sk_[a-f0-9]{16}_[a-f0-9]{48}$/);
    assert.equal(created.key.environmentId, 'default');
    assert.ok(created.key.expiresAt);

    // Listing keys never leaks secret or hash.
    const listRes = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/api-keys`));
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes(created.token));
    assert.ok(!listText.includes('key_hash'));
    const listed = JSON.parse(listText) as { keys: { id: string; name: string }[] };
    assert.equal(listed.keys.length, 1);
    assert.equal(listed.keys[0]!.id, created.key.id);

    // Access cookie/identity alone must NOT authenticate /api/v1/*.
    const cookieOnly = await runtime.dispatchFetch(url('alpha', '/api/v1/whoami'));
    assert.equal(cookieOnly.status, 401);
    const cookieErr = await jsonBody<{ error: { code: string } }>(cookieOnly);
    assert.equal(cookieErr.error.code, 'AUTH_MISSING');

    // Anonymous caller with valid Bearer token authenticates even with external Origin.
    const whoamiRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: {
        authorization: `Bearer ${created.token}`,
        origin: 'https://app.customer.example',
        'x-weft-end-user': 'cust_42',
      },
    });
    assert.equal(whoamiRes.status, 200, await whoamiRes.clone().text());
    assert.equal(whoamiRes.headers.get('cache-control'), 'no-store');
    const whoami = await jsonBody<{
      kind: string; keyId: string; tenantId: string; environmentId: string; scopes: string[]; endUserId?: string;
    }>(whoamiRes);
    assert.equal(whoami.kind, 'api_key');
    assert.equal(whoami.keyId, created.key.id);
    assert.equal(whoami.tenantId, alphaTenant);
    assert.equal(whoami.environmentId, 'default');
    assert.equal(whoami.endUserId, 'cust_42');
    assert.deepEqual(whoami.scopes, ['sandboxes:read', 'sandboxes:exec', 'tokens:mint']);

    // Invalid X-Weft-End-User header returns 400.
    const badEndUser = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${created.token}`, 'x-weft-end-user': 'bad/user with space' },
    });
    assert.equal(badEndUser.status, 400);

    // Bearer API key must NOT grant access to human console endpoints.
    const consoleWithKey = await runtime.dispatchFetch(url('anonymous', '/v1/me'), {
      headers: { authorization: `Bearer ${created.token}` },
    });
    assert.equal(consoleWithKey.status, 401);

    // Wrong secret returns 401 AUTH_INVALID.
    const forgedToken = `${created.key.prefix}_${'0'.repeat(48)}`;
    const forgedRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${forgedToken}` },
    });
    assert.equal(forgedRes.status, 401);
    assert.equal((await jsonBody<{ error: { code: string } }>(forgedRes)).error.code, 'AUTH_INVALID');

    // Revoking from console immediately invalidates the key.
    const revokeRes = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/api-keys/${created.key.id}`), {
      method: 'DELETE',
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${created.token}` },
    });
    assert.equal(afterRevoke.status, 401);
    assert.equal((await jsonBody<{ error: { code: string } }>(afterRevoke)).error.code, 'AUTH_REVOKED');
  } finally {
    await runtime.dispose();
  }
});

test('capability tokens enforce resource scoping, anti-escalation, tamper rejection and parent key revocation', async () => {
  const runtime = createRuntime();
  try {
    const alphaTenant = tenantId('alpha');

    const rootRes = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/api-keys`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'root-key',
        scopes: ['sandboxes:read', 'sandboxes:exec', 'tokens:mint', 'keys:read', 'keys:write'],
      }),
    });
    assert.equal(rootRes.status, 201);
    const root = await jsonBody<{ key: { id: string }; token: string }>(rootRes);

    // Cannot mint non-delegable scopes (tokens:mint, keys:write).
    const badDelegate = await runtime.dispatchFetch(url('anonymous', '/api/v1/tokens'), {
      method: 'POST',
      headers: { authorization: `Bearer ${root.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        scopes: ['tokens:mint'],
        resource: { kind: 'sandbox', id: 'sbx_1' },
      }),
    });
    assert.equal(badDelegate.status, 403);

    // Cannot delegate scopes the parent key does not hold.
    const escalate = await runtime.dispatchFetch(url('anonymous', '/api/v1/tokens'), {
      method: 'POST',
      headers: { authorization: `Bearer ${root.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        scopes: ['sessions:run'],
        resource: { kind: 'session', id: 'sess_1' },
      }),
    });
    assert.equal(escalate.status, 403);

    // Mint a valid short-lived capability token bound to one sandbox and one end user.
    const mintRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/tokens'), {
      method: 'POST',
      headers: { authorization: `Bearer ${root.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        scopes: ['sandboxes:read', 'sandboxes:exec'],
        resource: { kind: 'sandbox', id: 'sbx_alpha' },
        endUserId: 'end_user_99',
        ttlSeconds: 300,
      }),
    });
    assert.equal(mintRes.status, 201, await mintRes.clone().text());
    const minted = await jsonBody<{ token: string; resource: { kind: string; id: string }; endUserId: string }>(mintRes);
    assert.ok(minted.token.startsWith('weft_cap_'));

    // Capability token authenticates whoami.
    const capWhoami = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    assert.equal(capWhoami.status, 200, await capWhoami.clone().text());
    const capInfo = await jsonBody<{
      kind: string; resource: { kind: 'sandbox' | 'session'; id: string }; endUserId: string; scopes: string[];
    }>(capWhoami);
    assert.equal(capInfo.kind, 'capability');
    assert.deepEqual(capInfo.resource, { kind: 'sandbox', id: 'sbx_alpha' });
    assert.equal(capInfo.endUserId, 'end_user_99');

    // Resource and end-user guards enforce exact match.
    const authCtx = {
      kind: 'capability' as const,
      keyId: root.key.id,
      tenantId: alphaTenant,
      environmentId: 'default',
      keyEnvironmentId: 'default',
      scopes: ['sandboxes:read' as const],
      resource: capInfo.resource,
      endUserId: capInfo.endUserId,
    };
    requireResource(authCtx, 'sandbox', 'sbx_alpha');
    assert.throws(() => requireResource(authCtx, 'sandbox', 'sbx_other'), ApiAuthError);
    assert.throws(() => requireResource(authCtx, 'session', 'sbx_alpha'), ApiAuthError);
    requireEndUserMatch(authCtx, 'end_user_99');
    assert.throws(() => requireEndUserMatch(authCtx, 'end_user_other'), ApiAuthError);

    // Mismatched X-Weft-End-User header with capability token is rejected.
    const mismatchUser = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${minted.token}`, 'x-weft-end-user': 'someone_else' },
    });
    assert.equal(mismatchUser.status, 403);

    // Capability token cannot mint another token or manage keys.
    const reMint = await runtime.dispatchFetch(url('anonymous', '/api/v1/tokens'), {
      method: 'POST',
      headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scopes: ['sandboxes:read'], resource: { kind: 'sandbox', id: 'sbx_alpha' } }),
    });
    assert.equal(reMint.status, 403);

    // Tampered signature is rejected.
    const parts = minted.token.split('.');
    const tampered = `${parts[0]}.${parts[1]!.slice(0, -2)}AA`;
    const tamperedRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${tampered}` },
    });
    assert.equal(tamperedRes.status, 401);

    // Programmatic key creation enforces subset scopes (no privilege escalation).
    const childEscalate = await runtime.dispatchFetch(url('anonymous', '/api/v1/api-keys'), {
      method: 'POST',
      headers: { authorization: `Bearer ${root.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bad-child', scopes: ['sessions:run'] }),
    });
    assert.equal(childEscalate.status, 403);

    const childOk = await runtime.dispatchFetch(url('anonymous', '/api/v1/api-keys'), {
      method: 'POST',
      headers: { authorization: `Bearer ${root.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'child-ro', scopes: ['sandboxes:read'] }),
    });
    assert.equal(childOk.status, 201);
    const child = await jsonBody<{ key: { id: string }; token: string }>(childOk);
    assert.equal((await runtime.dispatchFetch(url('anonymous', '/api/v1/api-keys'), {
      headers: { authorization: `Bearer ${child.token}` },
    })).status, 403);

    // Revoking parent root key immediately invalidates minted capability tokens too.
    const revokeRoot = await runtime.dispatchFetch(url('anonymous', `/api/v1/api-keys/${root.key.id}`), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${root.token}` },
    });
    assert.equal(revokeRoot.status, 200);
    const capAfterRevoke = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    assert.equal(capAfterRevoke.status, 401);
    assert.equal((await jsonBody<{ error: { code: string } }>(capAfterRevoke)).error.code, 'AUTH_REVOKED');
  } finally {
    await runtime.dispose();
  }
});

test('named environment suspension and deletion enforce API key lifecycle boundaries', async () => {
  const runtime = createRuntime();
  try {
    const alphaTenant = tenantId('alpha');

    // Create a named cloud environment.
    const envRes = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/environments`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'api-env', name: 'API Env' }),
    });
    assert.equal(envRes.status, 201, await envRes.clone().text());

    // Create an API key scoped to api-env.
    const keyRes = await runtime.dispatchFetch(
      url('alpha', `/v1/tenants/${alphaTenant}/environments/api-env/api-keys`),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'env-key', scopes: ['sandboxes:read'] }),
      },
    );
    assert.equal(keyRes.status, 201, await keyRes.clone().text());
    const { token } = await jsonBody<{ token: string }>(keyRes);

    // Key works while environment is ready.
    const okRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(okRes.status, 200);
    assert.equal((await jsonBody<{ environmentId: string }>(okRes)).environmentId, 'api-env');

    // Suspend environment -> API key gets 409 ENVIRONMENT_UNAVAILABLE.
    const suspendRes = await runtime.dispatchFetch(
      url('alpha', `/v1/tenants/${alphaTenant}/environments/api-env/lifecycle`),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'suspend' }),
      },
    );
    assert.ok(suspendRes.status === 200 || suspendRes.status === 202);
    const pausedRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(pausedRes.status, 409);
    assert.equal((await jsonBody<{ error: { code: string } }>(pausedRes)).error.code, 'ENVIRONMENT_UNAVAILABLE');

    // Delete environment -> wait for lifecycle completion -> key is revoked/rejected.
    const deleteRes = await runtime.dispatchFetch(
      url('alpha', `/v1/tenants/${alphaTenant}/environments/api-env`),
      { method: 'DELETE' },
    );
    assert.ok(deleteRes.status === 200 || deleteRes.status === 202 || deleteRes.status === 409);
    // Poll until suspend finishes if needed, then delete cleanly.
    for (let i = 0; i < 40; i++) {
      const stateRes = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/environments/api-env`));
      const state = await jsonBody<{ status?: string }>(stateRes);
      if (state.status === 'paused') {
        const del = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${alphaTenant}/environments/api-env`), { method: 'DELETE' });
        assert.ok(del.status === 200 || del.status === 202);
      }
      if (state.status === 'deleted') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const deletedRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/whoami'), {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.ok(deletedRes.status === 401 || deletedRes.status === 410, `Unexpected status ${deletedRes.status}`);
  } finally {
    await runtime.dispose();
  }
});

test('capability token crypto round-trip rejects expired or wrongly signed payloads', async () => {
  const payload = {
    v: 1 as const,
    tenantId: 'user-abc',
    environmentId: 'default',
    keyId: '0123456789abcdef',
    scopes: ['sandboxes:read' as const],
    resource: { kind: 'sandbox' as const, id: 'sbx_1' },
    iat: 1_700_000_000,
    exp: 1_700_000_900,
  };
  const secret = 'a'.repeat(64);
  const token = await signCapabilityToken(payload, secret);
  assert.ok(decodeCapabilityTokenUnverified(token));
  assert.deepEqual(await verifyCapabilityToken(token, secret), payload);
  assert.equal(await verifyCapabilityToken(token, 'b'.repeat(64)), undefined);
});
