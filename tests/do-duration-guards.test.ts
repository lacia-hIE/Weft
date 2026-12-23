import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Miniflare, Response, convertV4MiniflareOptions, type V4FetchHandler} from 'miniflare';
import type {BundleInfo} from '@deepseek-ai/dsh-plugin-manager/types';
import type {SettingsDescribeValue} from '@deepseek-ai/dsh-settings/types';
import {buildPackage} from '../apps/plugin-builder/server.mjs';
import {createRuntime, tenantId, url} from './helpers/miniflare.ts';
import {nativeClient} from './helpers/native.ts';
import type {Installation} from '../packages/package-install/src/contracts.ts';
import {entryNamespace} from '../packages/package-install/src/contracts.ts';
import type {MailGatewayFixture} from './fixtures/mail-gateway-worker.ts';

const plugin = JSON.parse(readFileSync('plugins/im/package.json', 'utf8')) as {name: string; version: string};

test('ConnectionGateway interval poll sleeps between alarms instead of looping continuously', {timeout: 60_000}, async () => {
  const pollTimes: number[] = [];
  const cursors: string[] = [];
  let pendingMsg: {id: number} | undefined = {id: 1};
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: resolve('dist/mail-gateway-worker.js'),
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: {MAIL: {className: 'MailGatewayFixture', useSQLite: true}},
    fetchMock: undefined,
    outboundService: async (request: Request) => {
      const target = new URL(request.url);
      assert.equal(target.hostname, 'poll.example.com');
      pollTimes.push(Date.now());
      const body = JSON.parse(await request.text()) as {cursor?: string};
      cursors.push(body.cursor ?? '');
      if (pendingMsg) {
        const msg = pendingMsg;
        pendingMsg = undefined;
        return new Response(JSON.stringify({ret: 0, cursor: `c-${msg.id}`, msgs: [msg]}), {headers: {'content-type': 'application/json'}});
      }
      return new Response(JSON.stringify({ret: 0, cursor: body.cursor || 'c-0', msgs: []}), {headers: {'content-type': 'application/json'}});
    },
  }));
  try {
    const namespace = await runtime.getDurableObjectNamespace('MAIL');
    const gateway = namespace.get(namespace.idFromName('interval-poll')) as unknown as MailGatewayFixture;
    const input = {
      key: 'tenant/env/im/weixin',
      scope: {tenantId: 'tenant', environmentId: 'env'},
      receipt: {name: '@weft/dsh-im', digest: 'd1', activationId: 'a1'},
      connectionId: 'weixin',
      version: 'bot:2500',
      spec: {
        kind: 'poll',
        request: {url: 'https://poll.example.com/getupdates', method: 'POST', body: '{"cursor":{{cursor}}}'},
        cursor: {path: 'cursor', initial: ''},
        deliverWhen: {path: 'msgs', nonEmpty: true},
        failWhen: [{path: 'ret', notIn: [0, null]}],
        timeoutMs: 5_000,
        intervalMs: 2_500,
      },
    };
    await gateway.open(input);
    // Initial wakeup drains msg 1 and stops after the empty follow-up poll.
    for (let i = 0; i < 100 && pollTimes.length < 2; i++) await delay(25);
    assert.equal(pollTimes.length, 2, 'initial pass drains burst then stops on empty response');
    assert.equal((await gateway.fixture()).received.length, 1);

    // Wait 1.2s — must remain idle (no continuous polling).
    await delay(1_200);
    assert.equal(pollTimes.length, 2, 'no extra polls occur while sleeping before the interval alarm');

    // Queue a second message and wait for the 2.5s alarm to wake the gateway.
    pendingMsg = {id: 2};
    for (let i = 0; i < 160 && (await gateway.fixture()).received.length < 2; i++) await delay(50);
    assert.equal((await gateway.fixture()).received.length, 2, 'interval alarm wakes gateway and delivers queued message');
    assert.ok(cursors.includes('c-1'), 'second pass resumes from the durable cursor');

    await gateway.close(input.key);
    const afterClose = pollTimes.length;
    await delay(3_000);
    assert.equal(pollTimes.length, afterClose, 'closing connection cancels scheduled alarms');
  } finally {
    await runtime.dispose();
  }
});

test('mountNativeModels suppresses ModelListingCache background timers even when modelsMaxAgeMs is configured', {timeout: 90_000}, async () => {
  let listingCalls = 0;
  const outbound: V4FetchHandler = async request => {
    assert.equal(request.url, 'https://api.deepseek.com/models');
    listingCalls++;
    const capabilities = {input_modalities: ['text'], output_modalities: ['text'], api_capabilities: {anthropic_messages: {}}};
    return Response.json({data: [{id: 'deepseek-flash', name: 'Listed Flash', ...capabilities}]});
  };
  const runtime = createRuntime(undefined, {
    browser: true,
    bindings: {MODEL_BACKEND: 'deepseek', DEEPSEEK_API_KEY: 'timer-guard-key', DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic'},
    outbound,
  });
  try {
    const api = nativeClient(() => runtime);
    const described = (await api.call<SettingsDescribeValue>('settings/describe', {})).namespaces.find(row => row.ns === 'llm-deepseek');
    if (described) {
      await api.call('settings/update', {ns: 'llm-deepseek', patch: {modelsMaxAgeMs: 1_000}, expectedRevision: described.revision});
    }
    const catalog = await api.call<{groups: {models: {id: string}[]}[]}>('models/catalog', {});
    assert.ok(catalog.groups.flatMap(g => g.models).some(m => m.id === 'deepseek-flash'));
    const callsAfterCatalog = listingCalls;
    assert.ok(callsAfterCatalog >= 1);
    // Wait >2x the configured 1s maxAge — no background refresh should fire while idle.
    await delay(2_500);
    assert.equal(listingCalls, callsAfterCatalog, 'no background model listing refresh timer runs while DO is idle');
  } finally {
    await runtime.dispose();
  }
});

test('WeChat pollIntervalSeconds configures alarm-driven low-frequency polling end-to-end', {timeout: 180_000}, async () => {
  const getUpdatesCalls: number[] = [];
  const replies: string[] = [];
  let statusChecks = 0;
  let queuedMessage: {id: number; text: string} | undefined = {id: 201, text: 'FIRST_INTERVAL_MSG'};
  const textModel: V4FetchHandler = async () => {
    const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({type, ...value})}\n\n`;
    return new Response(
      event('message_start', {message: {usage: {input_tokens: 5, output_tokens: 0}}})
      + event('content_block_start', {index: 0, content_block: {type: 'text', text: ''}})
      + event('content_block_delta', {index: 0, delta: {type: 'text_delta', text: 'INTERVAL_OK'}})
      + event('content_block_stop', {index: 0})
      + event('message_delta', {delta: {stop_reason: 'end_turn'}, usage: {output_tokens: 2}})
      + event('message_stop', {}),
      {headers: {'content-type': 'text/event-stream'}},
    );
  };
  const runtime = createRuntime(undefined, {
    packages: true,
    bindings: {MODEL_BACKEND: 'deepseek', DEEPSEEK_API_KEY: 'wx-interval-key', DEEPSEEK_BASE_URL: 'https://wx-model.test/anthropic'},
    packageBuilder: async request => Response.json(await buildPackage(JSON.parse(await request.text()))),
    outbound: async (request, mf) => {
      const target = new URL(request.url);
      if (target.hostname === 'wx-model.test') return textModel(request, mf);
      if (target.hostname === 'ilinkai.weixin.qq.com') {
        if (target.pathname === '/ilink/bot/get_bot_qrcode') {
          return Response.json({qrcode: 'qr-int', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/interval?qrcode=qr-int'});
        }
        if (target.pathname === '/ilink/bot/get_qrcode_status') {
          return Response.json(statusChecks++ === 0
            ? {status: 'wait'}
            : {status: 'confirmed', bot_token: 'wx-int-token', baseurl: 'ilinkai.weixin.qq.com', ilink_bot_id: 'bot-int@im.bot', ilink_user_id: 'owner@im.wechat'});
        }
        if (target.pathname === '/ilink/bot/getupdates') {
          getUpdatesCalls.push(Date.now());
          if (queuedMessage) {
            const msg = queuedMessage;
            queuedMessage = undefined;
            return Response.json({
              ret: 0,
              get_updates_buf: `buf-${msg.id}`,
              msgs: [{message_id: msg.id, from_user_id: 'owner@im.wechat', message_type: 1, context_token: `ctx-${msg.id}`, item_list: [{type: 1, text_item: {text: msg.text}}]}],
            });
          }
          return Response.json({ret: 0, get_updates_buf: 'buf-idle', msgs: []});
        }
        if (target.pathname === '/ilink/bot/getconfig') return Response.json({ret: 0, typing_ticket: 'tk-1'});
        if (target.pathname === '/ilink/bot/sendtyping') return Response.json({ret: 0});
        if (target.pathname === '/ilink/bot/sendmessage') {
          const body = await request.json() as {msg?: {item_list?: {text_item?: {text?: string}}[]}};
          replies.push(body.msg?.item_list?.[0]?.text_item?.text ?? '');
          return Response.json({ret: 0});
        }
      }
      return new Response('not found', {status: 404});
    },
  });
  const api = nativeClient(() => runtime), tenant = tenantId('alpha'), base = `/v1/tenants/${tenant}/environments/default`;
  const hook = (path: string, init?: RequestInit) => runtime.dispatchFetch(url('anonymous', `/v1/plugin-hooks/${tenant}/default/${encodeURIComponent(plugin.name)}${path}`), init as never);
  const waitFor = async <T>(read: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> => {
    for (const end = Date.now() + 60_000; Date.now() < end; await delay(100)) {
      const value = await read();
      if (value !== undefined) return value;
    }
    throw new Error(`${label} timed out`);
  };
  try {
    const offered = (await api.call<BundleInfo[]>('pluginManager/listBundles', {})).find(b => b.name === plugin.name)!;
    await api.call('pluginManager/installBundle', {spec: offered.installTarget!.spec, options: {requestId: crypto.randomUUID()}});
    const row = (await (await runtime.dispatchFetch(url('alpha', base + '/native/package-installations'))).json() as {installations: Installation[]}).installations[0]!;
    assert.equal((await runtime.dispatchFetch(url('alpha', base + '/native/package-installations'), {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({operation: 'approve', name: row.name, digest: row.digest, permissions: {...row.permissions, network: true, routes: true, connections: true}}),
    })).status, 200);

    const ns = entryNamespace(plugin.name, 'im-weixin');
    const form = (await api.call<SettingsDescribeValue>('settings/describe', {})).namespaces.find(r => r.ns === ns)!;
    assert.equal((form.value as {pollIntervalSeconds?: number}).pollIntervalSeconds, 180, 'default WeChat poll interval is 180 seconds');
    assert.equal((form.value as {adaptivePolling?: boolean}).adaptivePolling, true, 'adaptive WeChat polling is enabled by default');
    await api.call('settings/update', {ns, patch: {enabled: true, loginKey: 'int-key', pollIntervalSeconds: 3}, expectedRevision: form.revision});

    await waitFor(async () => (await hook('/weixin/status', {headers: {authorization: 'Bearer int-key'}})).status === 200 ? true : undefined, 'weixin route ready');
    assert.equal((await hook('/weixin/login', {method: 'POST', headers: {authorization: 'Bearer int-key'}})).status, 200);

    await waitFor(() => replies.length >= 1 ? true : undefined, 'first WeChat reply');
    await delay(250);
    const callsAfterFirst = getUpdatesCalls.length;
    assert.ok(callsAfterFirst <= 3, `expected bounded initial drain, got ${callsAfterFirst} polls`);

    // Stay quiet for 1.5s: with a 3s interval, no additional getupdates should fire yet.
    await delay(1_500);
    assert.equal(getUpdatesCalls.length, callsAfterFirst, 'gateway sleeps during the 3s WeChat poll interval');

    // Enqueue a second message and verify the scheduled alarm wakes and delivers it.
    queuedMessage = {id: 202, text: 'SECOND_INTERVAL_MSG'};
    await waitFor(() => replies.length >= 2 ? true : undefined, 'second WeChat reply after interval alarm');
  } finally {
    await runtime.dispose();
  }
});

test('ConnectionGateway adaptive poll backs off while idle and boosts on outbound or inbound activity', {timeout: 60_000}, async () => {
  const pollTimes: number[] = [];
  let pendingMsg: {id: number} | undefined;
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: resolve('dist/mail-gateway-worker.js'),
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: {MAIL: {className: 'MailGatewayFixture', useSQLite: true}},
    fetchMock: undefined,
    outboundService: async (request: Request) => {
      const target = new URL(request.url);
      assert.equal(target.hostname, 'poll.example.com');
      pollTimes.push(Date.now());
      const body = JSON.parse(await request.text()) as {cursor?: string};
      if (pendingMsg) {
        const msg = pendingMsg;
        pendingMsg = undefined;
        return new Response(JSON.stringify({ret: 0, cursor: `c-${msg.id}`, msgs: [msg]}), {headers: {'content-type': 'application/json'}});
      }
      return new Response(JSON.stringify({ret: 0, cursor: body.cursor || 'c-0', msgs: []}), {headers: {'content-type': 'application/json'}});
    },
  }));
  try {
    const namespace = await runtime.getDurableObjectNamespace('MAIL');
    const gateway = namespace.get(namespace.idFromName('adaptive-poll')) as unknown as MailGatewayFixture;
    const key = 'tenant/env/im/weixin-adaptive';
    await gateway.open({
      key,
      scope: {tenantId: 'tenant', environmentId: 'env'},
      receipt: {name: '@weft/dsh-im', digest: 'd1', activationId: 'a1'},
      connectionId: 'weixin',
      version: 'bot:adaptive',
      spec: {
        kind: 'poll',
        request: {url: 'https://poll.example.com/getupdates', method: 'POST', body: '{"cursor":{{cursor}}}'},
        cursor: {path: 'cursor', initial: ''},
        deliverWhen: {path: 'msgs', nonEmpty: true},
        failWhen: [{path: 'ret', notIn: [0, null]}],
        timeoutMs: 3_000,
        intervalMs: 6_000,
        adaptive: [
          {afterIdleMs: 0, intervalMs: 1_000, timeoutMs: 2_000},
          {afterIdleMs: 1_400, intervalMs: 6_000, timeoutMs: 2_000},
        ],
      },
    });
    // Active tier (1s) polls quickly after open, then once idle >= 1.4s backs off to the 6s idle tier.
    for (let i = 0; i < 120 && pollTimes.length < 2; i++) await delay(50);
    assert.ok(pollTimes.length >= 2, 'active tier fires a second poll around 1s');
    assert.ok(pollTimes[1]! - pollTimes[0]! < 2_500, `expected fast active interval, got ${pollTimes[1]! - pollTimes[0]!}ms`);

    // Wait past the 1.4s idle threshold and let any in-flight poll settle onto the 6s idle schedule.
    await delay(1_600);
    const idleBaseline = pollTimes.length;
    await delay(2_200);
    assert.equal(pollTimes.length, idleBaseline, 'gateway backs off to the 6s idle interval without polling');

    // Outbound bot activity (`active: true`) pulls the 6s alarm forward to the 1s active interval.
    pendingMsg = {id: 10};
    const boostedAt = Date.now();
    await gateway.update(key, {active: true});
    for (let i = 0; i < 100 && (await gateway.fixture()).received.length < 1; i++) await delay(50);
    assert.equal((await gateway.fixture()).received.length, 1, 'boosted alarm wakes quickly and delivers queued message');
    assert.ok(Date.now() - boostedAt < 3_000, 'active boost avoided waiting for the 6s idle timer');

    // Receiving a message also keeps the gateway on the active tier (~1s) for the next check.
    const afterInbound = pollTimes.length;
    for (let i = 0; i < 80 && pollTimes.length <= afterInbound; i++) await delay(50);
    assert.ok(pollTimes.length > afterInbound, 'inbound activity kept the next poll on the fast active interval');

    await gateway.close(key);
  } finally {
    await runtime.dispose();
  }
});
