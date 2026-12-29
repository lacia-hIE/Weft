import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Response as MiniflareResponse } from 'miniflare';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import {
  decryptDcrBridgePayload,
  encryptDcrBridgePayload,
  isDcrBridgeEncryptedEnvelope,
  signDcrBridgeRequest,
  verifyDcrBridgeSignature,
} from '../packages/runtime-protocol/src/dcr-bridge.ts';

async function createTestApiKey(
  runtime: ReturnType<typeof createRuntime>,
  scopes: string[],
): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'dcr-bridge-test-key', scopes }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { token: string }).token;
}

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for DCR Bridge callback');
}

test('Weft DCR Bridge: opt-in per-environment config, encrypted 202 ingress, signed async callbacks, and dual-key rotation', async () => {
  const callbacks: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const runtime = createRuntime(undefined, {
    outbound: async req => {
      if (req.url === 'https://dcr.example/hooks/bridges/br_weft_1') {
        const body = await req.text();
        callbacks.push({
          url: req.url,
          headers: Object.fromEntries(req.headers.entries()),
          body,
        });
        return MiniflareResponse.json({ eventId: 'ev_dcr_ack', sequence: callbacks.length, matchedCount: 1 }, { status: 202 });
      }
      return new MiniflareResponse('Not handled by fixture', { status: 404 });
    },
  });

  try {
    const tid = tenantId('alpha');
    const apiKey = await createTestApiKey(runtime, ['config:read', 'config:write', 'sessions:read']);
    const authHeaders = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
    const bridgeId = 'br_weft_1';
    const kidV1 = 'k_v1_test';
    const secretV1 = 'dcr_br_11112222333344445555666677778888';
    const ingressUrl = `http://anonymous.local/api/v1/bridges/dcr/${tid}/default`;

    // 1. Disabled by default: GET reports unconfigured, ingress fails closed with 404
    const get0 = await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(get0.status, 200);
    const body0 = (await get0.json()) as { configured: boolean; enabled: boolean; config: unknown; ingressPath: string };
    assert.equal(body0.configured, false);
    assert.equal(body0.enabled, false);
    assert.equal(body0.config, null);
    assert.equal(body0.ingressPath, `/api/v1/bridges/dcr/${tid}/default`);

    const closed0 = await runtime.dispatchFetch(ingressUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(closed0.status, 404);

    // 2. Opt-in configure via PUT (secrets are write-only and redacted on responses)
    const putRes = await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        enabled: true,
        bridgeId,
        dcrOrigin: 'https://dcr.example',
        currentKid: kidV1,
        secret: secretV1,
        encryptPayload: true,
        progressIntervalMs: 500,
      }),
    });
    assert.equal(putRes.status, 200, await putRes.clone().text());
    const putBody = (await putRes.json()) as { enabled: boolean; config: Record<string, unknown> };
    assert.equal(putBody.enabled, true);
    assert.equal(putBody.config.secretConfigured, true);
    assert.equal('currentSecret' in putBody.config, false);
    assert.equal('secret' in putBody.config, false);

    // Helper to send signed DCR push into Weft
    async function sendPush(opts: {
      kid: string;
      secret: string;
      deliveryId: string;
      payload: Record<string, unknown>;
      encrypt?: boolean;
      timestampSec?: number;
    }) {
      const ts = String(opts.timestampSec ?? Math.floor(Date.now() / 1000));
      const plaintext = JSON.stringify(opts.payload);
      const rawBody = opts.encrypt !== false
        ? JSON.stringify(await encryptDcrBridgePayload({
            bridgeId,
            timestamp: ts,
            deliveryId: opts.deliveryId,
            kid: opts.kid,
            secret: opts.secret,
            plaintext,
          }))
        : plaintext;
      const signed = await signDcrBridgeRequest({
        bridgeId,
        timestamp: ts,
        deliveryId: opts.deliveryId,
        kid: opts.kid,
        secret: opts.secret,
        rawBody,
      });
      return runtime.dispatchFetch(ingressUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signed.headers },
        body: rawBody,
      });
    }

    // 3. Reject stale timestamp (401) & plaintext when encryptPayload=true (400)
    const staleRes = await sendPush({
      kid: kidV1,
      secret: secretV1,
      deliveryId: 'd-stale',
      timestampSec: Math.floor(Date.now() / 1000) - 600,
      payload: { bridgeId, eventType: 'invocation.requested', data: { invocationId: 'inv_stale', input: { prompt: 'hi' } } },
    });
    assert.equal(staleRes.status, 401);

    const plainRes = await sendPush({
      kid: kidV1,
      secret: secretV1,
      deliveryId: 'd-plain',
      encrypt: false,
      payload: { bridgeId, eventType: 'invocation.requested', data: { invocationId: 'inv_plain', input: { prompt: 'hi' } } },
    });
    assert.equal(plainRes.status, 400);

    // 4. Toggle disabled via PATCH -> ingress immediately returns 404; re-enable -> works again
    const offRes = await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(offRes.status, 200);
    const blockedWhenOff = await sendPush({
      kid: kidV1,
      secret: secretV1,
      deliveryId: 'd-off',
      payload: { bridgeId, eventType: 'invocation.requested', data: { invocationId: 'inv_off', input: { prompt: 'hi' } } },
    });
    assert.equal(blockedWhenOff.status, 404);

    await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ enabled: true }),
    });

    // 5. Valid encrypted invocation.requested -> immediate 202 + encrypted async callbacks (accepted + completed)
    const okRes = await sendPush({
      kid: kidV1,
      secret: secretV1,
      deliveryId: 'd-inv-1',
      payload: {
        bridgeId,
        eventType: 'invocation.requested',
        correlationId: 'corr_1',
        data: {
          invocationId: 'inv_1',
          threadId: 'thread_abc',
          input: { prompt: 'Say hello from DCR Bridge' },
        },
      },
    });
    assert.equal(okRes.status, 202, await okRes.clone().text());
    const acceptedBody = (await okRes.json()) as { accepted: boolean; invocationId: string; sessionId: string; runId: string };
    assert.equal(acceptedBody.accepted, true);
    assert.equal(acceptedBody.invocationId, 'inv_1');

    // Duplicate Idempotency-Key returns deduplicated 202 without launching a second run
    const dupRes = await sendPush({
      kid: kidV1,
      secret: secretV1,
      deliveryId: 'd-inv-1',
      payload: {
        bridgeId,
        eventType: 'invocation.requested',
        correlationId: 'corr_1',
        data: {
          invocationId: 'inv_1',
          threadId: 'thread_abc',
          input: { prompt: 'Say hello from DCR Bridge' },
        },
      },
    });
    assert.equal(dupRes.status, 202);
    assert.equal(((await dupRes.json()) as { deduplicated?: boolean }).deduplicated, true);

    // Wait for encrypted invocation.completed callback to arrive at mocked DCR endpoint
    const decodedCallbacks = async () => {
      const out: Array<{ type: string; data: Record<string, unknown>; matchedKid: string }> = [];
      for (const cb of callbacks) {
        const sig = await verifyDcrBridgeSignature({
          timestamp: cb.headers['dcr-timestamp'] ?? null,
          deliveryId: cb.headers['idempotency-key'] ?? null,
          kid: cb.headers['dcr-key-id'] ?? null,
          signature: cb.headers['dcr-signature'] ?? null,
          rawBody: cb.body,
          keys: [{ kid: kidV1, secret: secretV1 }],
        });
        assert.equal(sig.ok, true);
        const envObj = JSON.parse(cb.body);
        assert.equal(isDcrBridgeEncryptedEnvelope(envObj), true);
        const dec = await decryptDcrBridgePayload({
          bridgeId,
          timestamp: cb.headers['dcr-timestamp']!,
          deliveryId: cb.headers['idempotency-key']!,
          envelope: envObj,
          keys: [{ kid: kidV1, secret: secretV1 }],
        });
        assert.equal(dec.ok, true);
        const parsed = JSON.parse(dec.plaintext) as { type: string; data: Record<string, unknown> };
        out.push({ ...parsed, matchedKid: sig.matchedKid });
      }
      return out;
    };

    await waitFor(() => callbacks.length >= 2);
    const completed = await waitFor(async () => {
      const list = await decodedCallbacks();
      return list.find(e => e.type === 'invocation.completed');
    });
    const finalEvent = await completed;
    assert.equal(finalEvent.data.invocationId, 'inv_1');
    const result = finalEvent.data.result as { text: string; sessionId: string };
    assert.equal(result.sessionId, acceptedBody.sessionId);
    assert.ok(result.text.length > 0);

    // 6. Dual-key rotation via PATCH: old key still verifies inbound, DELETE wipes config
    const kidV2 = 'k_v2_test';
    const secretV2 = 'dcr_br_99998888777766665555444433332222';
    const rotRes = await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        currentKid: kidV2,
        secret: secretV2,
        previousKid: kidV1,
        previousSecret: secretV1,
      }),
    });
    assert.equal(rotRes.status, 200);

    // Informational event signed with previous key still accepted cleanly during rotation
    const prevKeyOk = await sendPush({
      kid: kidV1,
      secret: secretV1,
      deliveryId: 'd-prev-kid-ping',
      payload: { bridgeId, eventType: 'bridge.ping', data: { ok: true } },
    });
    assert.equal(prevKeyOk.status, 202);

    // DELETE disables and removes config
    const delRes = await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(delRes.status, 200);
    const afterDel = await sendPush({
      kid: kidV2,
      secret: secretV2,
      deliveryId: 'd-after-del',
      payload: { bridgeId, eventType: 'bridge.ping', data: {} },
    });
    assert.equal(afterDel.status, 404);

    // 7. Native plugin settings UI integration: schema exposed in /api/v1/config/schemas and editable via namespace API
    const schemasRes = await runtime.dispatchFetch('http://anonymous.local/api/v1/config/schemas', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(schemasRes.status, 200);
    const schemasBody = (await schemasRes.json()) as { schemas: Array<{ namespace: string }> };
    assert.ok(schemasBody.schemas.some(s => s.namespace === 'dcr-bridge'));

    const uiPatch = await runtime.dispatchFetch('http://anonymous.local/api/v1/config/namespaces/dcr-bridge', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        patch: {
          enabled: true,
          bridgeId,
          dcrOrigin: 'https://dcr.example',
          currentKid: kidV2,
          currentSecret: secretV2,
          encryptPayload: true,
        },
      }),
    });
    assert.equal(uiPatch.status, 200, await uiPatch.clone().text());

    // Immediately reflected in /api/v1/integrations/dcr-bridge (with secret redacted) AND live on ingress!
    const getFromUi = await runtime.dispatchFetch('http://anonymous.local/api/v1/integrations/dcr-bridge', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const getFromUiBody = (await getFromUi.json()) as { enabled: boolean; config: { currentKid: string; secretConfigured: boolean } };
    assert.equal(getFromUiBody.enabled, true);
    assert.equal(getFromUiBody.config.currentKid, kidV2);
    assert.equal(getFromUiBody.config.secretConfigured, true);

    const uiEnabledPing = await sendPush({
      kid: kidV2,
      secret: secretV2,
      deliveryId: 'd-ui-enabled-ping',
      payload: { bridgeId, eventType: 'bridge.ping', data: { from: 'native-settings' } },
    });
    assert.equal(uiEnabledPing.status, 202);
  } finally {
    await runtime.dispose();
  }
});
