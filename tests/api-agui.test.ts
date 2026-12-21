import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {AGUIEvent, RunAgentInput} from '@ag-ui/core';
import {EventSchema} from '@ag-ui/core/schemas';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { Weft, WeftApiError, type AgUiEvent } from '../packages/sdk/src/index.ts';
import { AgUiRunEncoder } from '../packages/runtime-protocol/src/ag-ui.ts';
import { InterruptRegistry, type PendingInterrupt } from '../packages/runtime-protocol/src/interrupts.ts';

async function createTestApiKey(
  runtime: ReturnType<typeof createRuntime>,
  scopes: string[],
): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'agui-test-key', scopes }),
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

test('AG-UI v1 streaming emits RUN_STARTED, STATE_SNAPSHOT/DELTA, REASONING_*, TOOL_CALL_*, TEXT_MESSAGE_* and RUN_FINISHED via unmodified DSH', async () => {
  const runtime = createRuntime();
  try {
    const apiKey = await createTestApiKey(runtime, [
      'sessions:read',
      'sessions:write',
      'sessions:run',
      'sessions:approve',
    ]);
    const weft = sdkFor(runtime, apiKey);
    const session = await weft.sessions.create({ title: 'AG-UI test' });

    // Trigger ScriptedAdapter's reasoning + tool-call + text response path!
    const events: AgUiEvent[] = [];
    for await (const ev of session.runAgUi('WEFT_REASONING_SIGNATURE_FIXTURE')) {
      events.push(ev);
    }

    const types = events.map(e => e.type);
    assert.equal(types[0], 'RUN_STARTED');
    assert.equal(types[1], 'STATE_SNAPSHOT');
    assert.ok(types.includes('STEP_STARTED'), `expected STEP_STARTED in ${JSON.stringify(types)}`);
    assert.ok(types.includes('STEP_FINISHED'), `expected STEP_FINISHED in ${JSON.stringify(types)}`);
    assert.ok(types.includes('REASONING_START'), `expected REASONING_START in ${JSON.stringify(types)}`);
    assert.ok(types.includes('REASONING_MESSAGE_CONTENT'), `expected REASONING_MESSAGE_CONTENT in ${JSON.stringify(types)}`);
    assert.ok(types.includes('REASONING_END'), `expected REASONING_END in ${JSON.stringify(types)}`);
    assert.ok(types.includes('TOOL_CALL_START'), `expected TOOL_CALL_START in ${JSON.stringify(types)}`);
    assert.ok(types.includes('TOOL_CALL_END'), `expected TOOL_CALL_END in ${JSON.stringify(types)}`);
    assert.ok(types.includes('TOOL_CALL_RESULT'), `expected TOOL_CALL_RESULT in ${JSON.stringify(types)}`);
    assert.ok(types.includes('TEXT_MESSAGE_START'), `expected TEXT_MESSAGE_START in ${JSON.stringify(types)}`);
    assert.ok(types.includes('TEXT_MESSAGE_CONTENT'), `expected TEXT_MESSAGE_CONTENT in ${JSON.stringify(types)}`);
    assert.ok(types.includes('TEXT_MESSAGE_END'), `expected TEXT_MESSAGE_END in ${JSON.stringify(types)}`);
    assert.ok(types.includes('STATE_DELTA'), `expected STATE_DELTA in ${JSON.stringify(types)}`);

    const finished = events.at(-1);
    assert.ok(finished && finished.type === 'RUN_FINISHED', `expected RUN_FINISHED at end, got ${JSON.stringify(finished)}`);
    assert.equal(finished.outcome, 'success');
    const result = finished.result as { outputText?: string };
    assert.equal(result.outputText, `Tenant: ${tenantId('alpha')}`);

    // Verify assembled text content matches outputText.
    const textContent = events
      .filter((e): e is Extract<AgUiEvent, { type: 'TEXT_MESSAGE_CONTENT' }> => e.type === 'TEXT_MESSAGE_CONTENT')
      .map(e => e.delta)
      .join('');
    assert.equal(textContent, `Tenant: ${tenantId('alpha')}`);

    // Resuming a non-existent interrupt on a finished run returns 409 NO_PENDING_INTERRUPT.
    const runId = (events[0] as Extract<AgUiEvent, { type: 'RUN_STARTED' }>).runId;
    assert.deepEqual(await weft.runs.pendingInterrupts(runId), []);
    await assert.rejects(
      () => weft.runs.resume(runId, { interruptId: 'missing-int', decision: 'allow' }),
      (error: unknown) => error instanceof WeftApiError && error.status === 409 && error.code === 'NO_PENDING_INTERRUPT',
    );
  } finally {
    await runtime.dispose();
  }
});

test('InterruptRegistry and AgUiRunEncoder coordinate approvals, questions, JSON Patch state deltas and cancellation', async () => {
  const interrupts = new InterruptRegistry();
  const raised: PendingInterrupt[] = [];
  const agUi = new AgUiRunEncoder('ses_unit', 'run_unit');
  const agUiLog: AgUiEvent[] = [...agUi.start()];

  // 1. Approval interrupt -> allow once
  const approvalPromise = interrupts.wait(
    {
      id: 'int_approval_1',
      runId: 'run_unit',
      kind: 'approval',
      event: 'approval/request',
      summary: 'Delete temporary directory',
      payload: { command: 'rm -rf /workspace/tmp' },
    },
    undefined,
    item => {
      raised.push(item);
      agUiLog.push(...agUi.onInterruptRaised(item));
    },
  );

  assert.equal(raised.length, 1);
  assert.equal(interrupts.list('run_unit').length, 1);
  assert.ok(agUiLog.some(e => e.type === 'CUSTOM' && e.name === 'weft.interrupt.required'));
  assert.ok(agUiLog.some(e => e.type === 'STATE_DELTA' && e.delta.some(op => op.path === '/status' && op.value === 'interrupted')));

  const resolved1 = interrupts.resolve('int_approval_1', { decision: 'allow', scope: 'once' }, 'run_unit');
  assert.equal(resolved1.ok, true);
  if (resolved1.ok) agUiLog.push(...agUi.onInterruptResolved('int_approval_1', resolved1.resolvedValue));
  assert.equal(await approvalPromise, 'allowed-once');
  assert.equal(interrupts.list('run_unit').length, 0);

  // 2. Question interrupt -> structured answer
  const questionPromise = interrupts.wait(
    {
      id: 'int_q_1',
      runId: 'run_unit',
      kind: 'question',
      event: 'user-questions/request',
      summary: 'Which environment should I deploy to?',
      payload: { questions: [{ question: 'Which environment should I deploy to?' }] },
    },
    undefined,
    item => {
      raised.push(item);
      agUiLog.push(...agUi.onInterruptRaised(item));
    },
  );

  const badRes = interrupts.resolve('int_q_1', { decision: 'allow' }, 'run_unit');
  assert.equal(badRes.ok, false);
  const resolved2 = interrupts.resolve('int_q_1', { answer: 'staging' }, 'run_unit');
  assert.equal(resolved2.ok, true);
  if (resolved2.ok) agUiLog.push(...agUi.onInterruptResolved('int_q_1', resolved2.resolvedValue));
  assert.equal(await questionPromise, 'staging');
  assert.ok(agUiLog.some(e => e.type === 'CUSTOM' && e.name === 'weft.interrupt.resolved'));

  // 3. Run cancellation rejects pending interrupts cleanly
  const abortPromise = interrupts.wait({
    id: 'int_cancel_1',
    runId: 'run_unit',
    kind: 'approval',
    event: 'approval/request',
    summary: 'Pending before cancel',
    payload: {},
  });
  interrupts.cancelRun('run_unit');
  await assert.rejects(() => abortPromise, /cancelled/i);
});

test('SDK sessions default to headless, support custom cwd and stream AG-UI v1', async () => {
  const runtime = createRuntime();
  try {
    const apiKey = await createTestApiKey(runtime, [
      'sessions:read',
      'sessions:write',
      'sessions:run',
    ]);
    const weft = sdkFor(runtime, apiKey);

    // Reject path traversal and the removed creation parameter.
    await assert.rejects(
      () => weft.sessions.create({ cwd: '../../etc' }),
      (error: unknown) => error instanceof WeftApiError && error.status === 400 && error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => weft.sessions.create({visibility: 'workbench'} as never),
      (error: unknown) => error instanceof WeftApiError && error.status === 400 && error.code === 'INVALID_REQUEST',
    );

    const session = await weft.sessions.create({
      title: 'SDK Session with custom cwd',
      cwd: '/workspace/my-project',
    });
    assert.equal(session.record.visibility, 'headless');
    assert.equal(session.record.cwd, '/workspace/my-project');

    const headless = await weft.sessions.create({title: 'Default API Session'});
    assert.equal(headless.record.visibility, 'headless');
    assert.deepEqual(await weft.sessions.list({visibility: 'workbench'}), []);
    assert.deepEqual(new Set((await weft.sessions.list({visibility: 'headless'})).map(row => row.id)), new Set([headless.id, session.id]));
    assert.equal((await weft.sessions.list()).length, 2);
    await assert.rejects(
      () => weft.sessions.list({visibility: 'unknown' as never}),
      (error: unknown) => error instanceof WeftApiError && error.status === 400,
    );
    const headlessPath = `/v1/tenants/${tenantId('alpha')}/native/runtime-sessions`;
    const headlessList = await runtime.dispatchFetch(url('alpha', headlessPath));
    assert.equal(headlessList.status, 200);
    assert.deepEqual(new Set((await headlessList.json() as {sessions: {id: string}[]}).sessions.map(row => row.id)), new Set([headless.id, session.id]));
    const detail = await runtime.dispatchFetch(url('alpha', `${headlessPath}/${headless.id}`));
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json() as {runs: unknown[]}).runs, []);
    assert.equal((await runtime.dispatchFetch(url('alpha', `${headlessPath}/missing-session`))).status, 404);
    assert.equal((await runtime.dispatchFetch(url('beta', `${headlessPath}/${headless.id}`))).status, 403);
    assert.equal((await runtime.dispatchFetch(url('alpha', `${headlessPath}/${headless.id}`), {method: 'POST'})).status, 405);

    // SDK sessions join the native catalogue when the owner requests it.
    const listRes = await runtime.dispatchFetch(
      url('alpha', `/v1/tenants/${tenantId('alpha')}/native/api/session/list`),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: crypto.randomUUID(),
          method: 'session/list',
          payload: { args: { _request: {} } },
        }),
      },
    );
    assert.equal(listRes.status, 200, await listRes.clone().text());
    const listBody = (await listRes.json()) as {
      result?: {
        ok?: boolean;
        value?: {
          items?: Array<{
            sessionId: string;
            cwd?: string;
            projections?: { values?: { title?: string; workingDirectory?: string } };
          }>;
        };
      };
    };
    assert.equal(listBody.result?.ok, true, JSON.stringify(listBody));
    assert.ok(!listBody.result?.value?.items?.some(item => item.sessionId === headless.id));
    assert.ok(!listBody.result?.value?.items?.some(item => item.sessionId === session.id));

    const adoption = await runtime.dispatchFetch(url('alpha', headlessPath), {method: 'POST', headers: {origin: 'http://alpha.local'}});
    assert.equal(adoption.status, 200, await adoption.clone().text());
    assert.deepEqual(new Set((await adoption.json() as {nativeIds: string[]}).nativeIds), new Set([headless.id, session.id]));
    const nativeList = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/native/api/session/list`), {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({type: 'client-request', rpcId: crypto.randomUUID(), method: 'session/list', payload: {args: {_request: {}}}}),
    });
    const nativeBody = await nativeList.json() as typeof listBody;
    assert.equal(nativeBody.result?.ok, true, JSON.stringify(nativeBody));
    assert.ok(nativeBody.result?.value?.items?.some(item => item.sessionId === headless.id));
    assert.equal(nativeBody.result?.value?.items?.find(item => item.sessionId === session.id)?.cwd, '/workspace/my-project');
    assert.equal((await weft.sessions.get(headless.id)).record.visibility, 'headless');

    // The SDK still runs the adopted session over AG-UI v1.
    const events: AgUiEvent[] = [];
    for await (const ev of headless.runAgUi('WEFT_REASONING_SIGNATURE_FIXTURE')) {
      events.push(ev);
    }
    const types = events.map(e => e.type);
    assert.equal(types[0], 'RUN_STARTED');
    assert.ok(types.includes('TEXT_MESSAGE_CONTENT'), `expected TEXT_MESSAGE_CONTENT in ${JSON.stringify(types)}`);
    const finished = events.at(-1);
    assert.ok(finished && finished.type === 'RUN_FINISHED' && finished.outcome === 'success');
    const result = finished.result as { outputText?: string };
    assert.equal(result.outputText, `Tenant: ${tenantId('alpha')}`);

    const runId = (events[0] as Extract<AgUiEvent, { type: 'RUN_STARTED' }>).runId;
    const run = await weft.runs.get(runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.outputText, `Tenant: ${tenantId('alpha')}`);
  } finally {
    await runtime.dispose();
  }
});

const clientLookup = {name: 'client_lookup', description: 'Look up a value on the client', parameters: {type: 'object', properties: {query: {type: 'string'}}, required: ['query']}};

function standardEvents(body: string): AGUIEvent[] {
  return body.split('\n').filter(line => line.startsWith('data: ')).map(line => EventSchema.parse(JSON.parse(line.slice(6))) as AGUIEvent);
}

function pendingClientCall(events: AGUIEvent[], threadId: string, runId: string): string {
  const start = events[0];
  assert.ok(start?.type === 'RUN_STARTED' && start.threadId === threadId && start.runId === runId, JSON.stringify(events));
  const tool = events.find(event => event.type === 'TOOL_CALL_START' && event.toolCallName === clientLookup.name);
  assert.ok(tool?.type === 'TOOL_CALL_START' && tool.parentMessageId, JSON.stringify(events));
  const args = events.flatMap(event => event.type === 'TOOL_CALL_ARGS' && event.toolCallId === tool.toolCallId ? [event.delta] : []).join('');
  assert.deepEqual(JSON.parse(args), {query: 'demo'});
  assert.ok(events.some(event => event.type === 'TOOL_CALL_END' && event.toolCallId === tool.toolCallId));
  assert.ok(!events.some(event => event.type === 'TOOL_CALL_RESULT' && event.toolCallId === tool.toolCallId));
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'RUN_FINISHED' && terminal.outcome?.type === 'success', JSON.stringify(events));
  assert.deepEqual(terminal.outcome.pendingToolCallIds, [tool.toolCallId]);
  return tool.toolCallId;
}

function assertStandardCompletion(events: AGUIEvent[], runId: string, text: string): void {
  const finished = events.at(-1);
  assert.ok(finished?.type === 'RUN_FINISHED' && finished.runId === runId && finished.outcome?.type === 'success', JSON.stringify(events));
  assert.equal(events.flatMap(event => event.type === 'TEXT_MESSAGE_CONTENT' ? [event.delta] : []).join(''), text);
}

test('standard AG-UI HTTP accepts RunAgentInput, returns client tools and resumes an existing DSH execution', async () => {
  const runtime = createRuntime();
  try {
    const apiKey = await createTestApiKey(runtime, ['sessions:read', 'sessions:write', 'sessions:run']);
    const endpoint = url('anonymous', '/api/v1/ag-ui');
    const post = (input: RunAgentInput) => runtime.dispatchFetch(endpoint, {method: 'POST', headers: {authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream'}, body: JSON.stringify(input)});
    const input: RunAgentInput = {
      threadId: 'customer/thread-1', runId: 'client-run-1', state: {page: 'orders'},
      messages: [{id: 'user-1', role: 'user', content: 'WEFT_AGUI_CLIENT_TOOL_FIXTURE'}],
      tools: [clientLookup], context: [{description: 'page', value: 'orders'}], forwardedProps: {customer: 'demo'},
    };
    const first = await post(input);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get('access-control-allow-origin'), '*');
    const sessionId = first.headers.get('x-weft-session-id');
    assert.ok(sessionId);
    const events = standardEvents(await first.text());
    const snapshot = events.find(event => event.type === 'STATE_SNAPSHOT');
    assert.ok(snapshot?.type === 'STATE_SNAPSHOT');
    assert.deepEqual(snapshot.snapshot, input.state);
    const callId = pendingClientCall(events, input.threadId, input.runId);
    const continuation: RunAgentInput = {
      ...input, runId: 'client-run-2', parentRunId: input.runId, state: {page: 'result'},
      messages: [...input.messages, {id: 'assistant-1', role: 'assistant', toolCalls: [{id: callId, type: 'function', function: {name: clientLookup.name, arguments: '{"query":"demo"}'}}]}, {id: 'tool-1', role: 'tool', toolCallId: callId, content: 'client value'}],
    };
    const second = await post(continuation);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(second.headers.get('x-weft-session-id'), sessionId);
    assert.equal(second.headers.get('x-weft-run-id'), first.headers.get('x-weft-run-id'));
    const resumed = standardEvents(await second.text());
    assertStandardCompletion(resumed, continuation.runId, 'Tenant: client value');
    assert.ok(!resumed.some(event => event.type === 'TOOL_CALL_RESULT' && event.toolCallId === callId));
    assert.equal((await post(continuation)).status, 409);
    const next = await post({...input, runId: 'client-run-3', parentRunId: continuation.runId, tools: [], messages: [...continuation.messages, {id: 'user-2', role: 'user', content: 'Continue without client tools'}]});
    assert.equal(next.status, 200, await next.clone().text());
    assertStandardCompletion(standardEvents(await next.text()), 'client-run-3', `Tenant: ${tenantId('alpha')}`);
  } finally {await runtime.dispose();}
});

test('standard AG-UI WebSocket resumes client tools on an adopted SDK session', async () => {
  const runtime = createRuntime();
  try {
    const apiKey = await createTestApiKey(runtime, ['sessions:read', 'sessions:write', 'sessions:run', 'tokens:mint']);
    const weft = sdkFor(runtime, apiKey);
    const session = await weft.sessions.create({title: 'AG-UI socket session'});
    const capability = await weft.tokens.mint({scopes: ['sessions:run'], resource: {kind: 'session', id: session.id}});
    const adoption = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/native/runtime-sessions`), {method: 'POST', headers: {origin: 'http://alpha.local'}});
    assert.equal(adoption.status, 200, await adoption.clone().text());
    const response = await runtime.dispatchFetch(url('anonymous', '/api/v1/ag-ui/ws'), {headers: {upgrade: 'websocket', 'sec-websocket-protocol': `ag-ui, ${capability.token}`}});
    assert.equal(response.status, 101, response.status === 101 ? '' : await response.text());
    assert.equal(response.headers.get('sec-websocket-protocol'), 'ag-ui');
    const socket = response.webSocket!;
    socket.accept();
    const run = (input: RunAgentInput) => new Promise<AGUIEvent[]>((resolve, reject) => {
      const events: AGUIEvent[] = [];
      const timer = setTimeout(() => {socket.removeEventListener('message', onMessage); reject(new Error('AG-UI socket timed out'));}, 30_000);
      const onMessage = (frame: {data: unknown}) => {
        try {
          const event = EventSchema.parse(JSON.parse(String(frame.data))) as AGUIEvent;
          events.push(event);
          if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') {
            clearTimeout(timer); socket.removeEventListener('message', onMessage); resolve(events);
          }
        } catch (error) {clearTimeout(timer); socket.removeEventListener('message', onMessage); reject(error);}
      };
      socket.addEventListener('message', onMessage);
      socket.send(JSON.stringify(input));
    });
    const input: RunAgentInput = {threadId: session.id, runId: 'socket-run-1', state: {}, messages: [{id: 'socket-user', role: 'user', content: 'WEFT_AGUI_CLIENT_TOOL_FIXTURE'}], tools: [clientLookup], context: [], forwardedProps: {}};
    try {
      const first = await run(input);
      const callId = pendingClientCall(first, input.threadId, input.runId);
      const second = await run({...input, runId: 'socket-run-2', parentRunId: input.runId, messages: [...input.messages, {id: 'socket-tool', role: 'tool', toolCallId: callId, content: 'socket value'}]});
      assertStandardCompletion(second, 'socket-run-2', 'Tenant: socket value');
    } finally {socket.close();}
  } finally {await runtime.dispose();}
});

test('standard AG-UI routes existing ACP sessions and rejects unsupported client tool declarations', async () => {
  const runtime = createRuntime();
  try {
    const apiKey = await createTestApiKey(runtime, ['sessions:read', 'sessions:write', 'sessions:run']);
    const session = await sdkFor(runtime, apiKey).sessions.create({title: 'ACP AG-UI', engine: {type: 'acp', command: ['claude-agent-acp'], permissionPolicy: 'ask'}});
    const input: RunAgentInput = {threadId: session.id, runId: 'acp-run-1', messages: [{id: 'user-1', role: 'user', content: 'Hello ACP'}], state: {}, tools: [], context: [], forwardedProps: {}};
    const post = (value: RunAgentInput) => runtime.dispatchFetch(url('anonymous', '/api/v1/ag-ui'), {method: 'POST', headers: {authorization: `Bearer ${apiKey}`, 'content-type': 'application/json'}, body: JSON.stringify(value)});
    const unsupported = await post({...input, tools: [clientLookup]});
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json() as {error: {code: string}}).error.code, 'CLIENT_TOOLS_UNSUPPORTED');
    const response = await post(input);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get('x-weft-session-id'), session.id);
    const events = standardEvents(await response.text());
    const started = events[0];
    assert.ok(started?.type === 'RUN_STARTED' && started.runId === input.runId && started.threadId === session.id);
    const terminal = events.at(-1);
    // The containerless fixture cannot launch ACP, but the standard stream must expose its runtime failure.
    assert.ok(terminal?.type === 'RUN_ERROR' && terminal.code === 'ENGINE_UNAVAILABLE', JSON.stringify(events));
  } finally {await runtime.dispose();}
});
