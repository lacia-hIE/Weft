import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { Weft, type AgUiEvent, type RuntimeEvent } from '../packages/sdk/src/index.ts';
import { AgUiRunEncoder } from '../packages/runtime-protocol/src/ag-ui.ts';
import { InterruptRegistry } from '../packages/runtime-protocol/src/interrupts.ts';
import {
  createMemoryAcpTransportPair,
  createWorkspaceAcpHost,
  runAcpTurn,
  type JsonRpcMessage,
} from '../packages/engine-acp/src/index.ts';

function ndjsonResponse(frames: Array<Record<string, unknown>>): Response {
  const payload = frames.map(frame => JSON.stringify(frame) + '\n').join('');
  return new Response(payload, {
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

async function createTestApiKey(
  runtime: ReturnType<typeof createRuntime>,
  scopes: string[],
): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'acp-test-key', scopes }),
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

test('ACP JSON-RPC 2.0 full lifecycle translates updates to AG-UI v1 and bridges fs/*, terminal/*, and session/request_permission', async () => {
  const { client: transport, agent } = createMemoryAcpTransportPair();
  const interrupts = new InterruptRegistry();
  const encoder = new AgUiRunEncoder('ses_acp_1', 'run_acp_1');
  const agUiEvents: AgUiEvent[] = [...encoder.start()];

  const files = new Map<string, string>([
    ['/workspace/hello.txt', 'line1\nline2\nline3\n'],
  ]);
  const killedTerminals: string[] = [];

  const host = createWorkspaceAcpHost({
    runId: 'run_acp_1',
    cwd: '/workspace',
    interrupts,
    permissionPolicy: 'ask',
    onInterruptRaised: interrupt => {
      agUiEvents.push(...encoder.onInterruptRaised(interrupt));
      // Simulate external POST /api/v1/runs/:id/resume approving the request
      queueMicrotask(() => {
        const resolved = interrupts.resolve(interrupt.id, { decision: 'allow', scope: 'once' }, 'run_acp_1');
        assert.equal(resolved.ok, true);
        if (resolved.ok) {
          agUiEvents.push(...encoder.onInterruptResolved(interrupt.id, resolved.resolvedValue));
        }
      });
    },
    workspace: {
      readText: async path => {
        const value = files.get(path);
        if (value === undefined) throw new Error(`File not found: ${path}`);
        return value;
      },
      writeText: async (path, content) => {
        files.set(path, content);
      },
      exec: async req => {
        assert.equal(req.cwd, '/workspace');
        return ndjsonResponse([
          { type: 'stdout', data: `ran:${req.command}\n` },
          { type: 'exit', code: 0 },
        ]);
      },
      killExec: async id => {
        killedTerminals.push(id);
      },
    },
  });

  // Simulated ACP agent inside the container communicating over stdin/stdout NDJSON
  const agentRpcPending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  let agentNextId = 100;
  const agentCallHost = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = agentNextId++;
      agentRpcPending.set(id, { resolve, reject });
      agent.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });

  let receivedMcpServers: unknown;
  let receivedSystemPrompt: unknown;

  agent.onLine(line => {
    const msg = JSON.parse(line) as JsonRpcMessage;
    // Response to an Agent -> Host callback
    if ('id' in msg && !('method' in msg)) {
      const entry = agentRpcPending.get(Number(msg.id));
      if (!entry) return;
      agentRpcPending.delete(Number(msg.id));
      if ('error' in msg) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else entry.resolve(msg.result);
      return;
    }

    if (!('method' in msg) || !('id' in msg)) return;

    if (msg.method === 'initialize') {
      agent.send(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'mock-claude-acp', version: '0.1.0' },
          agentCapabilities: { loadSession: true },
        },
      }));
      return;
    }

    if (msg.method === 'session/new') {
      receivedMcpServers = msg.params?.mcpServers;
      receivedSystemPrompt = msg.params?.systemPrompt;
      agent.send(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { sessionId: 'acp_ses_42' },
      }));
      return;
    }

    if (msg.method === 'session/prompt') {
      void (async () => {
        const sessionId = String(msg.params?.sessionId);
        // 1. Stream reasoning chunk
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting files...' } },
          },
        }));

        // 2. Emit plan
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'plan',
              entries: [{ content: 'Read and update hello.txt', priority: 'high', status: 'in_progress' }],
            },
          },
        }));

        // 3. Emit tool_call + invoke bidirectional fs/read_text_file (with line/limit + traversal rejection)
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_fs_1',
              title: 'read_file',
              kind: 'read',
              status: 'in_progress',
              rawInput: { path: 'hello.txt', line: 2, limit: 1 },
            },
          },
        }));

        const readResult = (await agentCallHost('fs/read_text_file', { path: 'hello.txt', line: 2, limit: 1 })) as { content: string };
        assert.equal(readResult.content, 'line2');

        await assert.rejects(
          () => agentCallHost('fs/read_text_file', { path: '../../etc/passwd' }),
          /escapes \/workspace/,
        );

        // 4. Ask user permission via session/request_permission
        const perm = (await agentCallHost('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: 'tc_fs_1', title: 'Write greeting.txt', kind: 'edit' },
          options: [
            { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
          ],
        })) as { outcome: { outcome: string; optionId?: string } };
        assert.deepEqual(perm, { outcome: { outcome: 'selected', optionId: 'allow-1' } });

        // 5. Write file via fs/write_text_file
        await agentCallHost('fs/write_text_file', { path: 'greeting.txt', content: 'Hello from ACP!' });

        // 6. Execute command via terminal/*
        const { terminalId } = (await agentCallHost('terminal/create', {
          command: 'echo',
          args: ['hi there'],
        })) as { terminalId: string };
        const exitStatus = (await agentCallHost('terminal/wait_for_exit', { terminalId })) as { exitCode: number };
        assert.equal(exitStatus.exitCode, 0);
        const termOut = (await agentCallHost('terminal/output', { terminalId })) as { output: string; truncated: boolean };
        assert.ok(termOut.output.includes("ran:echo 'hi there'"), `unexpected terminal output: ${termOut.output}`);
        await agentCallHost('terminal/release', { terminalId });

        // 7. Complete tool_call + stream final text message
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc_fs_1',
              status: 'completed',
              rawOutput: { wrote: 'greeting.txt' },
            },
          },
        }));

        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done! ' } },
          },
        }));
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Created greeting.txt.' } },
          },
        }));

        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
          },
        }));
      })();
    }
  });

  const recordedEvents: RuntimeEvent[] = [];
  const result = await runAcpTurn({
    runId: 'run_acp_1',
    transport,
    host,
    cwd: '/workspace',
    prompt: 'Update greeting',
    mcpServers: [{ type: 'http', name: 'docs', url: 'https://mcp.example.com' }],
    systemPrompt: 'Be concise.',
    agUi: encoder,
    onAgUiEvents: events => agUiEvents.push(...events),
    onRecordEvent: event => recordedEvents.push(event),
  });

  agUiEvents.push(...encoder.finish({
    type: 'run.completed',
    runId: 'run_acp_1',
    outputText: result.outputText,
    ...(result.usage ? { usage: result.usage } : {}),
    stopReason: result.stopReason,
  }));

  assert.equal(result.acpSessionId, 'acp_ses_42');
  assert.equal(result.resumed, false);
  assert.equal(result.agentInfo?.name, 'mock-claude-acp');
  assert.equal(result.outputText, 'Done! Created greeting.txt.');
  assert.equal(result.usage?.totalTokens, 165);
  assert.equal(files.get('/workspace/greeting.txt'), 'Hello from ACP!');
  assert.deepEqual(receivedMcpServers, [{ type: 'http', name: 'docs', url: 'https://mcp.example.com' }]);
  assert.equal(receivedSystemPrompt, 'Be concise.');
  assert.equal(killedTerminals.length, 0);
  // Canonical event recording captures tool lifecycle + final assistant message even when wire protocol is AG-UI
  assert.deepEqual(
    recordedEvents.map(e => e.type),
    ['tool.started', 'tool.completed', 'message.completed'],
  );

  const types = agUiEvents.map(e => e.type);
  assert.equal(types[0], 'RUN_STARTED');
  assert.equal(types[1], 'STATE_SNAPSHOT');
  assert.ok(types.includes('REASONING_START'));
  assert.ok(types.includes('REASONING_MESSAGE_CONTENT'));
  assert.ok(types.includes('REASONING_END'));
  assert.ok(types.includes('TOOL_CALL_START'));
  assert.ok(types.includes('TOOL_CALL_END'));
  assert.ok(types.includes('TOOL_CALL_RESULT'));
  assert.ok(types.includes('TEXT_MESSAGE_START'));
  assert.ok(types.includes('TEXT_MESSAGE_CONTENT'));
  assert.ok(types.includes('TEXT_MESSAGE_END'));
  assert.ok(
    agUiEvents.some(e => e.type === 'CUSTOM' && e.name === 'weft.plan'),
    'expected weft.plan custom event',
  );
  assert.ok(
    agUiEvents.some(e => e.type === 'CUSTOM' && e.name === 'weft.interrupt.required'),
    'expected weft.interrupt.required custom event',
  );
  assert.ok(
    agUiEvents.some(e => e.type === 'CUSTOM' && e.name === 'weft.interrupt.resolved'),
    'expected weft.interrupt.resolved custom event',
  );
  const finished = agUiEvents.at(-1);
  assert.ok(finished && finished.type === 'RUN_FINISHED' && finished.outcome === 'success');
});

test('ACP weft-v1 translation, deny permission policy, and AbortSignal cancellation send session/cancel', async () => {
  const { client: transport, agent } = createMemoryAcpTransportPair();
  const interrupts = new InterruptRegistry();
  const weftEvents: RuntimeEvent[] = [];
  const abortController = new AbortController();
  let sawCancelNotification = false;

  const host = createWorkspaceAcpHost({
    runId: 'run_acp_2',
    interrupts,
    permissionPolicy: 'deny',
    workspace: {
      readText: async () => '',
      writeText: async () => {},
      exec: async () => ndjsonResponse([{ type: 'exit', code: 0 }]),
      killExec: async () => {},
    },
  });

  agent.onLine(line => {
    const msg = JSON.parse(line) as JsonRpcMessage;
    if ('method' in msg && !('id' in msg) && msg.method === 'session/cancel') {
      sawCancelNotification = true;
      return;
    }
    if (!('method' in msg) || !('id' in msg)) return;
    if (msg.method === 'initialize') {
      agent.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === 'session/new') {
      agent.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_ses_cancel' } }));
    } else if (msg.method === 'session/prompt') {
      agent.send(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp_ses_cancel',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } },
        },
      }));
      // Trigger permission denial check directly on host while prompt is active, then abort
      queueMicrotask(() => abortController.abort(new Error('user aborted')));
    }
  });

  const denied = await host.requestPermission({
    toolCall: { toolCallId: 'tc_1', title: 'Dangerous op' },
    options: [
      { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
    ],
  });
  assert.deepEqual(denied, { outcome: { outcome: 'selected', optionId: 'deny-1' } });

  await assert.rejects(
    () => runAcpTurn({
      runId: 'run_acp_2',
      transport,
      host,
      cwd: '/workspace',
      prompt: 'Long running task',
      signal: abortController.signal,
      onWeftEvent: ev => weftEvents.push(ev),
    }),
    /user aborted/,
  );

  // Let microtask flush the outbound session/cancel line
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sawCancelNotification, true);
  assert.ok(weftEvents.some(e => e.type === 'message.delta' && e.delta === 'Working...'));
});

test('ACP multi-turn session/load ignores historical replay updates and falls back to session/new on error', async () => {
  const interrupts = new InterruptRegistry();
  const noopWorkspace = {
    readText: async () => '',
    writeText: async () => {},
    exec: async () => ndjsonResponse([{ type: 'exit', code: 0 }]),
    killExec: async () => {},
  };

  // Case 1: Agent supports loadSession and replays old messages during session/load
  {
    const { client: transport, agent } = createMemoryAcpTransportPair();
    const methods: string[] = [];
    agent.onLine(line => {
      const msg = JSON.parse(line) as JsonRpcMessage;
      if (!('method' in msg) || !('id' in msg)) return;
      methods.push(msg.method);
      if (msg.method === 'initialize') {
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        }));
      } else if (msg.method === 'session/load') {
        // Replay a historical turn during session/load (must NOT pollute new turn output!)
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: String(msg.params?.sessionId),
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY ' } },
          },
        }));
        agent.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      } else if (msg.method === 'session/prompt') {
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: String(msg.params?.sessionId),
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fresh reply' } },
          },
        }));
        agent.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    });

    const host = createWorkspaceAcpHost({ runId: 'run_resume_1', interrupts, workspace: noopWorkspace });
    const res = await runAcpTurn({
      runId: 'run_resume_1',
      transport,
      host,
      cwd: '/workspace',
      prompt: 'Follow-up question',
      resumeSessionId: 'acp_prev_99',
    });

    assert.deepEqual(methods, ['initialize', 'session/load', 'session/prompt']);
    assert.equal(res.acpSessionId, 'acp_prev_99');
    assert.equal(res.resumed, true);
    assert.equal(res.outputText, 'Fresh reply');
  }

  // Case 2: session/load fails (e.g. after container restart) -> transparently falls back to session/new
  {
    const { client: transport, agent } = createMemoryAcpTransportPair();
    const methods: string[] = [];
    agent.onLine(line => {
      const msg = JSON.parse(line) as JsonRpcMessage;
      if (!('method' in msg) || !('id' in msg)) return;
      methods.push(msg.method);
      if (msg.method === 'initialize') {
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        }));
      } else if (msg.method === 'session/load') {
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32001, message: 'Session not found on disk' },
        }));
      } else if (msg.method === 'session/new') {
        agent.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_fresh_100' } }));
      } else if (msg.method === 'session/prompt') {
        agent.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp_fresh_100',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered!' } },
          },
        }));
        agent.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    });

    const host = createWorkspaceAcpHost({ runId: 'run_resume_2', interrupts, workspace: noopWorkspace });
    const res = await runAcpTurn({
      runId: 'run_resume_2',
      transport,
      host,
      cwd: '/workspace',
      prompt: 'Retry after container sleep',
      resumeSessionId: 'acp_stale_77',
    });

    assert.deepEqual(methods, ['initialize', 'session/load', 'session/new', 'session/prompt']);
    assert.equal(res.acpSessionId, 'acp_fresh_100');
    assert.equal(res.resumed, false);
    assert.equal(res.outputText, 'Recovered!');
  }
});

test('Public Runtime API persists ACP engine config on sessions and reports ENGINE_UNAVAILABLE cleanly in containerless runtime', async () => {
  const runtime = createRuntime();
  try {
    const apiKey = await createTestApiKey(runtime, ['sessions:read', 'sessions:write', 'sessions:run']);
    const weft = sdkFor(runtime, apiKey);

    const session = await weft.sessions.create({
      title: 'ACP Coding Agent',
      engine: {
        type: 'acp',
        command: ['claude-agent-acp'],
        cwd: '/workspace',
        permissionPolicy: 'ask',
        env: { NODE_ENV: 'production' },
        envSecretRefs: { ANTHROPIC_API_KEY: 'anthropic' },
      },
    });

    assert.equal(session.record.engine?.type, 'acp');
    if (session.record.engine?.type === 'acp') {
      assert.deepEqual(session.record.engine.command, ['claude-agent-acp']);
      assert.equal(session.record.engine.permissionPolicy, 'ask');
    }

    const loaded = await session.get();
    assert.equal(loaded.session.engine?.type, 'acp');

    // In containerless Miniflare, running an ACP session fails cleanly with ENGINE_UNAVAILABLE over AG-UI
    const events: AgUiEvent[] = [];
    for await (const ev of session.runAgUi('Hello ACP')) {
      events.push(ev);
    }

    assert.equal(events[0]?.type, 'RUN_STARTED');
    const errorEvent = events.find((e): e is Extract<AgUiEvent, { type: 'RUN_ERROR' }> => e.type === 'RUN_ERROR');
    assert.ok(errorEvent, `expected RUN_ERROR in ${JSON.stringify(events)}`);
    assert.equal(errorEvent.code, 'ENGINE_UNAVAILABLE');

    const runId = (events[0] as Extract<AgUiEvent, { type: 'RUN_STARTED' }>).runId;
    const run = await weft.runs.get(runId);
    assert.equal(run.status, 'failed');
    assert.equal(run.error?.code, 'ENGINE_UNAVAILABLE');

    // Persisted ACP events are queryable via GET /api/v1/sessions/:id/events with cursor pagination
    const history = await session.events();
    assert.equal(history.events.length, 2);
    assert.equal(history.events[0]?.type, 'message.completed');
    if (history.events[0]?.type === 'message.completed') {
      assert.equal(history.events[0].role, 'user');
      assert.equal(history.events[0].text, 'Hello ACP');
    }
    assert.equal(history.events[1]?.type, 'run.failed');
    if (history.events[1]?.type === 'run.failed') {
      assert.equal(history.events[1].code, 'ENGINE_UNAVAILABLE');
    }
    const tail = await session.events({ afterSeq: history.lastSeq });
    assert.equal(tail.events.length, 0);
  } finally {
    await runtime.dispose();
  }
});
