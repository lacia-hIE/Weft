import type { AgUiEvent, AgUiRunEncoder } from '../../runtime-protocol/src/ag-ui.ts';
import type { RuntimeEvent, RuntimeUsage } from '../../runtime-protocol/src/contracts.ts';
import {
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_METHOD_NOT_FOUND,
  type AcpContentBlock,
  type AcpFsReadTextFileParams,
  type AcpFsWriteTextFileParams,
  type AcpHostCallbacks,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpMcpServerSpec,
  type AcpRequestPermissionParams,
  type AcpSessionLoadParams,
  type AcpSessionNewParams,
  type AcpSessionNewResult,
  type AcpSessionPromptParams,
  type AcpSessionPromptResult,
  type AcpSessionUpdate,
  type AcpSessionUpdateParams,
  type AcpTerminalCreateParams,
  type AcpTerminalKillParams,
  type AcpTerminalOutputParams,
  type AcpTerminalReleaseParams,
  type AcpTerminalWaitForExitParams,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './contracts.ts';
import type { AcpLineTransport, AcpTransportCloseInfo } from './transport.ts';

export class AcpProtocolError extends Error {
  constructor(
    message: string,
    readonly code: number = JSON_RPC_INTERNAL_ERROR,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpProtocolError';
  }
}

interface PendingRpc {
  resolve(result: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function extractUpdateText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(extractUpdateText).join('');
  }
  const record = asRecord(content);
  if (!record) return '';
  if (typeof record.text === 'string') return record.text;
  if (record.content !== undefined) return extractUpdateText(record.content);
  return '';
}

export interface AcpClientOptions {
  transport: AcpLineTransport;
  host: AcpHostCallbacks;
  onSessionUpdate?: (params: AcpSessionUpdateParams) => void;
  requestTimeoutMs?: number;
}

/**
 * Full bidirectional JSON-RPC 2.0 client for the Agent Client Protocol (ACP).
 * Handles Client -> Agent RPCs (`initialize`, `session/new`, `session/prompt`, `session/cancel`)
 * as well as Agent -> Client notifications (`session/update`) and host callbacks
 * (`fs/*`, `terminal/*`, `session/request_permission`).
 */
export class AcpClient {
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRpc>();
  private readonly unsubLine: () => void;
  private readonly unsubClose: () => void;
  private closed = false;
  private readonly inflightHostController = new AbortController();

  constructor(private readonly options: AcpClientOptions) {
    this.unsubLine = options.transport.onLine(line => {
      void this.handleLine(line);
    });
    this.unsubClose = options.transport.onClose(info => {
      this.handleTransportClosed(info);
    });
  }

  private handleTransportClosed(info: AcpTransportCloseInfo): void {
    if (this.closed) return;
    this.closed = true;
    this.inflightHostController.abort(new Error('ACP agent process exited'));
    const detail = info.error
      ? info.error
      : info.exitCode !== undefined && info.exitCode !== null && info.exitCode !== 0
        ? `ACP agent exited with code ${info.exitCode}${info.stderr ? `: ${info.stderr.slice(-400)}` : ''}`
        : `ACP agent transport closed unexpectedly${info.stderr ? `: ${info.stderr.slice(-400)}` : ''}`;
    const err = new AcpProtocolError(detail, JSON_RPC_INTERNAL_ERROR);
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  }

  private async sendMessage(message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): Promise<void> {
    await this.options.transport.send(JSON.stringify(message));
  }

  private async handleLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore stray non-JSON stdout noise from external CLIs so logging lines don't crash the run.
      return;
    }
    const record = asRecord(parsed);
    if (!record || record.jsonrpc !== '2.0') return;

    const hasId = typeof record.id === 'string' || typeof record.id === 'number';
    const hasMethod = typeof record.method === 'string';

    // Response to one of our outbound requests
    if (hasId && !hasMethod) {
      const id = record.id as JsonRpcId;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      entry.cleanup();
      if (record.error !== undefined) {
        const errObj = asRecord(record.error) as JsonRpcErrorObject | undefined;
        entry.reject(
          new AcpProtocolError(
            typeof errObj?.message === 'string' ? errObj.message : 'ACP JSON-RPC error',
            typeof errObj?.code === 'number' ? errObj.code : JSON_RPC_INTERNAL_ERROR,
            errObj?.data,
          ),
        );
      } else {
        entry.resolve(record.result);
      }
      return;
    }

    // Inbound notification (Agent -> Client)
    if (!hasId && hasMethod) {
      if (record.method === 'session/update') {
        const params = asRecord(record.params);
        if (params && typeof params.sessionId === 'string' && asRecord(params.update)) {
          this.options.onSessionUpdate?.({
            sessionId: params.sessionId,
            update: params.update as AcpSessionUpdate,
          });
        }
      }
      return;
    }

    // Inbound request (Agent -> Client host callback)
    if (hasId && hasMethod) {
      const id = record.id as JsonRpcId;
      const method = record.method as string;
      const params = asRecord(record.params) ?? {};
      await this.dispatchHostRequest(id, method, params);
    }
  }

  private async dispatchHostRequest(
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      let result: unknown;
      switch (method) {
        case 'fs/read_text_file': {
          if (typeof params.path !== 'string') {
            throw new AcpProtocolError('fs/read_text_file requires string path', JSON_RPC_INVALID_PARAMS);
          }
          result = await this.options.host.readTextFile(params as unknown as AcpFsReadTextFileParams);
          break;
        }
        case 'fs/write_text_file': {
          if (typeof params.path !== 'string' || typeof params.content !== 'string') {
            throw new AcpProtocolError('fs/write_text_file requires string path and content', JSON_RPC_INVALID_PARAMS);
          }
          await this.options.host.writeTextFile(params as unknown as AcpFsWriteTextFileParams);
          result = null;
          break;
        }
        case 'terminal/create': {
          if (typeof params.command !== 'string') {
            throw new AcpProtocolError('terminal/create requires string command', JSON_RPC_INVALID_PARAMS);
          }
          result = await this.options.host.terminalCreate(params as unknown as AcpTerminalCreateParams);
          break;
        }
        case 'terminal/output': {
          if (typeof params.terminalId !== 'string') {
            throw new AcpProtocolError('terminal/output requires string terminalId', JSON_RPC_INVALID_PARAMS);
          }
          result = await this.options.host.terminalOutput(params as unknown as AcpTerminalOutputParams);
          break;
        }
        case 'terminal/wait_for_exit': {
          if (typeof params.terminalId !== 'string') {
            throw new AcpProtocolError('terminal/wait_for_exit requires string terminalId', JSON_RPC_INVALID_PARAMS);
          }
          result = await this.options.host.terminalWaitForExit(params as unknown as AcpTerminalWaitForExitParams);
          break;
        }
        case 'terminal/kill': {
          if (typeof params.terminalId !== 'string') {
            throw new AcpProtocolError('terminal/kill requires string terminalId', JSON_RPC_INVALID_PARAMS);
          }
          await this.options.host.terminalKill(params as unknown as AcpTerminalKillParams);
          result = null;
          break;
        }
        case 'terminal/release': {
          if (typeof params.terminalId !== 'string') {
            throw new AcpProtocolError('terminal/release requires string terminalId', JSON_RPC_INVALID_PARAMS);
          }
          await this.options.host.terminalRelease(params as unknown as AcpTerminalReleaseParams);
          result = null;
          break;
        }
        case 'session/request_permission': {
          if (!asRecord(params.toolCall)) {
            throw new AcpProtocolError('session/request_permission requires toolCall object', JSON_RPC_INVALID_PARAMS);
          }
          result = await this.options.host.requestPermission(
            params as unknown as AcpRequestPermissionParams,
            this.inflightHostController.signal,
          );
          break;
        }
        default: {
          throw new AcpProtocolError(`Unsupported ACP host method: ${method}`, JSON_RPC_METHOD_NOT_FOUND);
        }
      }
      if (!this.closed) {
        await this.sendMessage({ jsonrpc: '2.0', id, result });
      }
    } catch (error) {
      if (this.closed) return;
      const code = error instanceof AcpProtocolError ? error.code : JSON_RPC_INTERNAL_ERROR;
      const message = error instanceof Error ? error.message : String(error);
      await this.sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code, message },
      }).catch(() => {});
    }
  }

  request<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AcpProtocolError('ACP client is closed'));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('ACP request aborted'),
      );
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.options.requestTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(
          options?.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error(`ACP request "${method}" aborted`),
        );
      };

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
      };

      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          entry.cleanup();
          reject(new AcpProtocolError(`ACP request "${method}" timed out after ${timeoutMs}ms`, JSON_RPC_INTERNAL_ERROR));
        }, timeoutMs);
      }

      options?.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        cleanup,
      });

      const payload: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params ? { params } : {}),
      };

      void this.sendMessage(payload).catch(error => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    await this.sendMessage({
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {}),
    });
  }

  initialize(params?: Partial<AcpInitializeParams>, signal?: AbortSignal): Promise<AcpInitializeResult> {
    const full: AcpInitializeParams = {
      protocolVersion: params?.protocolVersion ?? 1,
      clientCapabilities: params?.clientCapabilities ?? {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
      clientInfo: params?.clientInfo ?? { name: 'weft-runtime', version: '1.0.0' },
    };
    return this.request<AcpInitializeResult>(
      'initialize',
      full as unknown as Record<string, unknown>,
      { ...(signal ? { signal } : {}), timeoutMs: 30_000 },
    );
  }

  newSession(params: AcpSessionNewParams, signal?: AbortSignal): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>(
      'session/new',
      params as unknown as Record<string, unknown>,
      { ...(signal ? { signal } : {}), timeoutMs: 30_000 },
    );
  }

  loadSession(params: AcpSessionLoadParams, signal?: AbortSignal): Promise<unknown> {
    return this.request(
      'session/load',
      params as unknown as Record<string, unknown>,
      { ...(signal ? { signal } : {}), timeoutMs: 30_000 },
    );
  }

  prompt(
    params: AcpSessionPromptParams,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AcpSessionPromptResult> {
    return this.request<AcpSessionPromptResult>(
      'session/prompt',
      params as unknown as Record<string, unknown>,
      options,
    );
  }

  cancel(sessionId: string): Promise<void> {
    return this.notify('session/cancel', { sessionId });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.inflightHostController.abort(new Error('ACP client closed'));
    this.unsubLine();
    this.unsubClose();
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(new AcpProtocolError('ACP client closed'));
    }
    await this.options.host.cleanup?.().catch(() => {});
    await this.options.transport.close().catch(() => {});
  }
}

// ─── Unified ACP -> AG-UI v1 / weft-v1 Turn Runner ───────────────────────────

export interface RunAcpTurnOptions {
  runId: string;
  transport: AcpLineTransport;
  host: AcpHostCallbacks;
  cwd: string;
  prompt: string | AcpContentBlock[];
  mcpServers?: AcpMcpServerSpec[];
  systemPrompt?: string;
  /** Optional previous ACP sessionId to restore via `session/load` when supported by the agent. */
  resumeSessionId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  agUi?: AgUiRunEncoder;
  onAgUiEvents?: (events: AgUiEvent[]) => void;
  onWeftEvent?: (event: RuntimeEvent) => void;
  /** Called for durable canonical events (tool.started, tool.completed, message.completed) regardless of wire protocol. */
  onRecordEvent?: (event: RuntimeEvent) => void;
}

export interface RunAcpTurnResult {
  acpSessionId: string;
  resumed: boolean;
  agentInfo?: { name: string; title?: string; version?: string };
  stopReason: string;
  outputText: string;
  usage?: RuntimeUsage;
}

/**
 * Executes a single full ACP turn (`start` -> `initialize` -> `session/load` or `session/new` ->
 * `session/prompt` -> cleanup) and streams every `session/update` through either
 * `AgUiRunEncoder` (AG-UI v1) or `weft-v1` `RuntimeEvent`s.
 */
export async function runAcpTurn(options: RunAcpTurnOptions): Promise<RunAcpTurnResult> {
  let seq = 0;
  let outputText = '';
  let acceptingTurnUpdates = false;
  const startedToolCalls = new Set<string>();
  const finishedToolCalls = new Set<string>();
  const toolNames = new Map<string, string>();
  let acpSessionId: string | undefined;
  let resumed = false;

  const emitWeft = (event: RuntimeEvent) => {
    options.onWeftEvent?.(event);
  };
  const emitAgUi = (events: AgUiEvent[]) => {
    if (events.length > 0) options.onAgUiEvents?.(events);
  };
  const recordEvent = (event: RuntimeEvent) => {
    options.onRecordEvent?.(event);
  };

  const handleUpdate = (update: AcpSessionUpdate) => {
    // Ignore historical replay notifications emitted during `session/load`.
    if (!acceptingTurnUpdates) return;
    const kind = update.sessionUpdate;
    const timestamp = Date.now();

    if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
      const delta = extractUpdateText(update.content);
      if (!delta) return;
      if (options.agUi) {
        emitAgUi(options.agUi.onAssistantFrame({ type: 'reasoning-delta', delta, time: timestamp }));
      } else {
        emitWeft({
          type: 'message.delta',
          runId: options.runId,
          role: 'assistant',
          channel: 'reasoning',
          delta,
        });
      }
      return;
    }

    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const delta = extractUpdateText(update.content);
      if (!delta) return;
      outputText += delta;
      if (options.agUi) {
        emitAgUi(options.agUi.onAssistantFrame({ type: 'text-delta', delta, time: timestamp }));
      } else {
        emitWeft({
          type: 'message.delta',
          runId: options.runId,
          role: 'assistant',
          channel: 'text',
          delta,
        });
      }
      return;
    }

    if (kind === 'tool_call') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `acp_tc_${++seq}`;
      const name = typeof update.title === 'string' && update.title
        ? update.title
        : typeof update.kind === 'string' && update.kind
          ? update.kind
          : 'tool';
      toolNames.set(toolCallId, name);
      if (!startedToolCalls.has(toolCallId)) {
        startedToolCalls.add(toolCallId);
        const eventSeq = ++seq;
        const startedEvent: RuntimeEvent = {
          type: 'tool.started',
          seq: eventSeq,
          runId: options.runId,
          toolCallId,
          name,
          input: update.rawInput ?? {},
        };
        recordEvent(startedEvent);
        if (options.agUi) {
          emitAgUi(
            options.agUi.onSessionEvent({
              seq: eventSeq,
              type: 'tool/call',
              data: { callId: toolCallId, name, input: update.rawInput ?? {} },
            } as unknown as Parameters<AgUiRunEncoder['onSessionEvent']>[0]),
          );
        } else {
          emitWeft(startedEvent);
        }
      }
      return;
    }

    if (kind === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `acp_tc_${++seq}`;
      const name = (typeof update.title === 'string' && update.title)
        || toolNames.get(toolCallId)
        || (typeof update.kind === 'string' ? update.kind : 'tool');
      toolNames.set(toolCallId, name);

      if (!startedToolCalls.has(toolCallId)) {
        startedToolCalls.add(toolCallId);
        const eventSeq = ++seq;
        const startedEvent: RuntimeEvent = {
          type: 'tool.started',
          seq: eventSeq,
          runId: options.runId,
          toolCallId,
          name,
          input: update.rawInput ?? {},
        };
        recordEvent(startedEvent);
        if (options.agUi) {
          emitAgUi(
            options.agUi.onSessionEvent({
              seq: eventSeq,
              type: 'tool/call',
              data: { callId: toolCallId, name, input: update.rawInput ?? {} },
            } as unknown as Parameters<AgUiRunEncoder['onSessionEvent']>[0]),
          );
        } else {
          emitWeft(startedEvent);
        }
      }

      if ((update.status === 'completed' || update.status === 'failed') && !finishedToolCalls.has(toolCallId)) {
        finishedToolCalls.add(toolCallId);
        const eventSeq = ++seq;
        const ok = update.status === 'completed';
        const output = update.rawOutput !== undefined
          ? update.rawOutput
          : extractUpdateText(update.content) || update.content || '';
        const completedEvent: RuntimeEvent = {
          type: 'tool.completed',
          seq: eventSeq,
          runId: options.runId,
          toolCallId,
          name,
          ok,
          output,
        };
        recordEvent(completedEvent);
        if (options.agUi) {
          emitAgUi(
            options.agUi.onSessionEvent({
              seq: eventSeq,
              type: 'tool/result',
              data: {
                callId: toolCallId,
                message: {
                  toolCallId,
                  content: typeof output === 'string' ? output : JSON.stringify(output),
                },
                result: output,
              },
            } as unknown as Parameters<AgUiRunEncoder['onSessionEvent']>[0]),
          );
        } else {
          emitWeft(completedEvent);
        }
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(update.entries)) {
      if (options.agUi) {
        emitAgUi(options.agUi.onCustomEvent('weft.plan', { entries: update.entries }));
      }
      return;
    }

    if (options.agUi) {
      emitAgUi(options.agUi.onCustomEvent(`weft.acp.${kind}`, update));
    }
  };

  const client = new AcpClient({
    transport: options.transport,
    host: options.host,
    onSessionUpdate: ({ update }) => handleUpdate(update),
  });

  const onAbort = () => {
    if (acpSessionId) {
      void client.cancel(acpSessionId).catch(() => {});
    }
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await options.transport.start(options.signal);
    const init = await client.initialize(undefined, options.signal);
    const mcpServers = options.mcpServers ?? [];

    if (options.resumeSessionId && init.agentCapabilities?.loadSession) {
      try {
        await client.loadSession(
          { sessionId: options.resumeSessionId, cwd: options.cwd, mcpServers },
          options.signal,
        );
        acpSessionId = options.resumeSessionId;
        resumed = true;
      } catch {
        // Agent could not reload the previous session (e.g. after container restart); fall back cleanly to session/new.
      }
    }

    if (!acpSessionId) {
      const created = await client.newSession(
        {
          cwd: options.cwd,
          mcpServers,
          ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
        },
        options.signal,
      );
      acpSessionId = created.sessionId;
    }

    const promptBlocks: AcpContentBlock[] = typeof options.prompt === 'string'
      ? [{ type: 'text', text: options.prompt }]
      : options.prompt;

    acceptingTurnUpdates = true;
    const promptResult = await client.prompt(
      { sessionId: acpSessionId, prompt: promptBlocks },
      {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );

    if (outputText) {
      const messageEvent: RuntimeEvent = {
        type: 'message.completed',
        seq: ++seq,
        runId: options.runId,
        role: 'assistant',
        text: outputText,
      };
      recordEvent(messageEvent);
      if (!options.agUi) emitWeft(messageEvent);
    }

    const usage: RuntimeUsage | undefined = promptResult.usage
      ? {
          ...(promptResult.usage.inputTokens !== undefined ? { inputTokens: promptResult.usage.inputTokens } : {}),
          ...(promptResult.usage.outputTokens !== undefined ? { outputTokens: promptResult.usage.outputTokens } : {}),
          ...(promptResult.usage.totalTokens !== undefined ? { totalTokens: promptResult.usage.totalTokens } : {}),
        }
      : undefined;

    return {
      acpSessionId,
      resumed,
      ...(init.agentInfo ? { agentInfo: init.agentInfo } : {}),
      stopReason: promptResult.stopReason ?? 'end_turn',
      outputText,
      ...(usage ? { usage } : {}),
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await client.close();
  }
}
