import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Response, type V4FetchHandler } from 'miniflare';
import type { SessionProjectionsValue } from '@deepseek-ai/dsh-api-session-controller/types';
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { nativeClient } from './helpers/native.ts';

test('native model selection drives actual requests, persists intent and rejects unavailable routes without changing it', {timeout: 90_000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'weft-native-model-'));
  const routes: {model: string; thinking?: {type: string}; output_config?: {effort: string}}[] = [];
  const bindings = {MODEL_BACKEND: 'deepseek', DEEPSEEK_API_KEY: 'model-selection-fixture', DEEPSEEK_BASE_URL: 'https://model.test/anthropic'};
  const outbound: V4FetchHandler = async (request) => {
    routes.push(await request.json() as typeof routes[number]);
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`;
    return new Response(event('message_start', {message: {usage: {input_tokens: 10, output_tokens: 0}}}) + event('content_block_start', {index: 0, content_block: {type: 'text', text: ''}}) + event('content_block_delta', {index: 0, delta: {type: 'text_delta', text: 'selected route response'}}) + event('content_block_stop', {index: 0}) + event('message_delta', {delta: {stop_reason: 'end_turn'}, usage: {output_tokens: 3}}) + event('message_stop', {}), {headers: {'content-type': 'text/event-stream'}});
  };
  let runtime = createRuntime(directory, {browser: true, bindings, outbound});
  const api = nativeClient(() => runtime);
  const projections = () => api.call<SessionProjectionsValue>('session/projections', {request: {sessionId: 'choice'}});
  const send = async () => {
    await api.call('session/prompt', {request: {sessionId: 'choice', requestId: randomUUID(), mode: 'queue', content: [{type: 'text', text: 'use selected route'}]}});
    const response = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/sessions/choice/events`));
    assert.equal(response.status, 200); // serialized read waits for the real native turn
  };
  try {
    const catalog = await api.call<ModelCatalog>('models/catalog', {});
    assert.ok(catalog.groups[0]!.models.some(model => model.id === 'deepseek-v4-pro'));
    await api.call('session/create', {request: {sessionId: 'choice'}});
    const blank = await projections();
    assert.equal(blank?.kind, 'sequenced');
    if (blank?.kind !== 'sequenced') throw new Error('Missing native projections');
    assert.deepEqual(blank.values.modelSelection, {lastUsed: null, next: null});
    const selected = await api.call<{selected: {provider: string; model: string}}>('session/selectModel', {request: {sessionId: 'choice', provider: 'deepseek-official', model: 'deepseek-v4-pro'}});
    assert.equal(selected.selected.model, 'deepseek-v4-pro');
    assert.equal(routes.length, 0, 'selection never calls the inference endpoint');
    assert.equal((await api.raw('session/selectModel', {request: {sessionId: 'choice', provider: 'deepseek-official', model: 'not-configured'}})).result.error?.code, 'session/model-unavailable');
    assert.equal((await api.raw('session/selectModel', {request: {sessionId: 'choice', provider: 'outside', model: 'deepseek-v4-pro'}})).result.error?.code, 'session/model-unavailable');
    assert.equal((await api.raw('session/selectModel', {request: {sessionId: 'choice', provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'invented'}})).result.error?.code, 'session/model-unavailable');
    const pending = await projections();
    if (pending?.kind !== 'sequenced') throw new Error('Missing pending selection');
    assert.equal(pending.values.modelSelection?.next?.model, 'deepseek-v4-pro');
    await runtime.dispose(); runtime = createRuntime(directory, {browser: true, bindings, outbound});
    await send();
    assert.equal(routes.at(-1)!.model, 'deepseek-v4-pro');
    const used = await projections();
    if (used?.kind !== 'sequenced') throw new Error('Missing used selection');
    assert.equal(used.values.modelSelection?.lastUsed?.model, 'deepseek-v4-pro');
    await api.call('session/selectModel', {request: {sessionId: 'choice', provider: 'deepseek-official', model: 'deepseek-flash'}});
    await send();
    assert.equal(routes.at(-1)!.model, 'deepseek-flash');
    assert.deepEqual([routes.at(-1)!.thinking, routes.at(-1)!.output_config], [{type: 'enabled'}, {effort: 'high'}], 'the original adapter thinks at its default effort');
    await api.call('session/selectModel', {request: {sessionId: 'choice', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low'}});
    await send();
    assert.deepEqual([routes.at(-1)!.thinking, routes.at(-1)!.output_config], [{type: 'enabled'}, {effort: 'low'}], 'the Session thinking level reaches the request');
    await api.call('session/selectModel', {request: {sessionId: 'choice', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off'}});
    await send();
    assert.deepEqual([routes.at(-1)!.thinking, routes.at(-1)!.output_config], [{type: 'disabled'}, undefined]);
    const current = await projections();
    if (current?.kind !== 'sequenced') throw new Error('Missing final cursor');
    const page = await api.call('session/page', {request: {address: {kind: 'session', sessionId: 'choice'}, throughSeq: current.asOfSeq}});
    assert.match(JSON.stringify(page), /model-selection/);
    assert.match(JSON.stringify(page), /deepseek-v4-pro → deepseek-flash/);
  } finally { await runtime.dispose(); await rm(directory, {recursive: true, force: true}); }
});

test('selectModel validates only the target provider credentials on cold and live sessions', {timeout: 90_000}, async () => {
  const seen: {url: string; auth: string | null; model: string | undefined}[] = [];
  const runtime = createRuntime(undefined, {
    browser: true,
    // Keep default deepseek-official without an API key (reproducing self-hosted third-party-only setup).
    bindings: {MODEL_BACKEND: 'deepseek'},
    outbound: async (request) => {
      const parsed = await request.json() as {model?: string};
      seen.push({url: request.url, auth: request.headers.get('authorization'), model: parsed.model});
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: parsed.model ?? 'third-party-a', choices: [{index: 0, delta, finish_reason}]})}\n\n`;
      return new Response(
        chunk({role: 'assistant', content: 'third-party reply'}) + chunk({}, 'stop') + 'data: [DONE]\n\n',
        {headers: {'content-type': 'text/event-stream'}},
      );
    },
  });
  const api = nativeClient(() => runtime);
  try {
    await api.call('credentials/set', {ref: 'PROVIDER_A_KEY', value: 'key-a'});
    await api.call('credentials/set', {ref: 'PROVIDER_B_KEY', value: 'key-b'});
    await api.call('settings/update', {
      ns: 'llm-pi-ai',
      patch: {
        providers: {
          'provider-a': {displayName: 'Provider A', api: 'openai-completions', baseURL: 'https://provider-a.test/v1', apiKeyEnv: 'PROVIDER_A_KEY', models: [{id: 'model-a', name: 'Model A'}]},
          'provider-b': {displayName: 'Provider B', api: 'openai-completions', baseURL: 'https://provider-b.test/v1', apiKeyEnv: 'PROVIDER_B_KEY', models: [{id: 'model-b', name: 'Model B'}]},
          'provider-nokey': {displayName: 'Provider No Key', api: 'openai-completions', baseURL: 'https://provider-nokey.test/v1', apiKeyEnv: 'MISSING_PROVIDER_KEY', models: [{id: 'model-missing', name: 'Model Missing'}]},
        },
      },
      expectedRevision: 0,
    });

    // 1. Cold session: default deepseek-official has no key, switching to configured provider-a succeeds.
    await api.call('session/create', {request: {sessionId: 'third-party'}});
    const coldSelected = await api.call<{selected: {provider: string; model: string}}>('session/selectModel', {
      request: {sessionId: 'third-party', provider: 'provider-a', model: 'model-a'},
    });
    assert.deepEqual(coldSelected.selected, {provider: 'provider-a', model: 'model-a'});

    // 2. Missing target provider credentials returns session/provider-credentials-unavailable (not gateway/internal).
    const coldMissing = await api.raw('session/selectModel', {
      request: {sessionId: 'third-party', provider: 'provider-nokey', model: 'model-missing'},
    });
    assert.equal(coldMissing.result.ok, false);
    assert.equal(coldMissing.result.error?.code, 'models/provider-credentials-unavailable');

    // 3. Start the live Host with a turn on provider-a, then remove provider-a's key and switch to provider-b.
    await api.call('session/prompt', {
      request: {sessionId: 'third-party', requestId: randomUUID(), mode: 'queue', content: [{type: 'text', text: 'hello a'}]},
    });
    const turnA = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/sessions/third-party/events`));
    assert.equal(turnA.status, 200);
    assert.equal(seen.at(-1)?.url, 'https://provider-a.test/v1/chat/completions');
    assert.equal(seen.at(-1)?.auth, 'Bearer key-a');

    await api.call('credentials/unset', {ref: 'PROVIDER_A_KEY'});
    const liveMissing = await api.raw('session/selectModel', {
      request: {sessionId: 'third-party', provider: 'provider-nokey', model: 'model-missing'},
    });
    assert.equal(liveMissing.result.ok, false);
    assert.equal(liveMissing.result.error?.code, 'models/provider-credentials-unavailable');

    const liveSelected = await api.call<{selected: {provider: string; model: string}}>('session/selectModel', {
      request: {sessionId: 'third-party', provider: 'provider-b', model: 'model-b'},
    });
    assert.deepEqual(liveSelected.selected, {provider: 'provider-b', model: 'model-b'});

    await api.call('session/prompt', {
      request: {sessionId: 'third-party', requestId: randomUUID(), mode: 'queue', content: [{type: 'text', text: 'hello b'}]},
    });
    const turnB = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/sessions/third-party/events`));
    assert.equal(turnB.status, 200);
    assert.equal(seen.at(-1)?.url, 'https://provider-b.test/v1/chat/completions');
    assert.equal(seen.at(-1)?.auth, 'Bearer key-b');
  } finally {
    await runtime.dispose();
  }
});
