import type {AGUIEvent, ContentPart, Message, RunAgentInput, ToolMessage} from '@ag-ui/core';
import {EventSchema} from '@ag-ui/core/schemas';
import {AgUiRunEncoder, generateRunId, type AgUiEvent, type PendingInterrupt, type RuntimeEvent, type InterruptResolutionInput} from '../../../packages/runtime-protocol/src/index.ts';
import {agUiContext, agUiMessageText, contentHasAgUiMedia, type AgUiClientInput, type AgUiClientToolResult} from '../../../packages/runtime-protocol/src/standard-ag-ui.ts';

export interface AgUiExecution {
  id: string;
  input: RunAgentInput;
  text: string;
  parts?: readonly ContentPart[];
  encoder: AgUiRunEncoder;
  signal: AbortSignal;
  client: AgUiClientInput;
  emit(events: AgUiEvent[]): void;
  interrupt(interrupt: PendingInterrupt): void;
  resolved(id: string): void;
}

interface ExecutionHost {
  start(run: AgUiExecution): Promise<RuntimeEvent>;
  resolve(runId: string, interruptId: string, resolution: InterruptResolutionInput | undefined): boolean;
  cancel(runId: string): Promise<boolean>;
  waitUntil(work: Promise<unknown>): void;
}

interface Segment {
  input: RunAgentInput;
  controller: ReadableStreamDefaultController<Uint8Array>;
  heartbeat: ReturnType<typeof setInterval>;
  step?: string;
}

interface ClientCall {
  resolve(result: AgUiClientToolResult): void;
}

interface ActiveRun {
  id: string;
  host: ExecutionHost;
  initial: RunAgentInput;
  input: RunAgentInput;
  history: Message[];
  encoder: AgUiRunEncoder;
  client: AgUiClientInput;
  segment: Segment | undefined;
  previousRunId: string;
  pendingTools: Map<string, ClientCall>;
  announcedTools: Map<string, string>;
  earlyResults: Map<string, AgUiClientToolResult>;
  resolvedTools: Set<string>;
  interrupts: Map<string, PendingInterrupt>;
  buffer: Record<string, unknown>[];
  bufferedBytes: number;
  pausedStep: string | undefined;
  assistantId: string | undefined;
  pauseScheduled: boolean;
  cancelled: boolean;
  abort: AbortController;
  terminal: RuntimeEvent | undefined;
}

const encoder = new TextEncoder();
const headers = {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-weft-protocol': 'ag-ui/1.0'};
const maxBufferedBytes = 1_048_576;

function conflict(code: string, message: string, status = 409): Response {
  return Response.json({error: {code, message}}, {status, headers: {'cache-control': 'no-store'}});
}

function toolResult(message: ToolMessage): AgUiClientToolResult {
  const parts = Array.isArray(message.content) ? message.content : undefined;
  return {
    text: agUiMessageText(message),
    ...(parts ? {parts} : {}),
    ...(message.error ? {error: message.error} : {}),
  };
}

function interruptResolution(interrupt: PendingInterrupt, entry: NonNullable<RunAgentInput['resume']>[number]): InterruptResolutionInput | undefined {
  if (entry.status === 'cancelled') return interrupt.kind === 'approval' ? {decision: 'deny'} : undefined;
  if (interrupt.kind === 'question') return {answer: entry.payload ?? null};
  const payload = entry.payload as {decision?: unknown; scope?: unknown} | undefined;
  if (payload?.decision !== 'allow' && payload?.decision !== 'deny') throw new Error('Approval requires a decision of allow or deny');
  if (payload.scope !== undefined && payload.scope !== 'once' && payload.scope !== 'session') throw new Error('Invalid approval scope');
  return {decision: payload.decision, ...(payload.scope ? {scope: payload.scope} : {})};
}

/** One physical DSH/ACP execution can span several standard AG-UI runs while waiting for client input. */
export class StandardAgUiSession {
  private active: ActiveRun | undefined;
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_ag_ui_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, parent_run_id TEXT, physical_id TEXT NOT NULL, status TEXT NOT NULL) STRICT');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_ag_ui_messages (id TEXT PRIMARY KEY) STRICT');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_ag_ui_state (id INTEGER PRIMARY KEY CHECK(id=1), thread_id TEXT NOT NULL, document TEXT NOT NULL) STRICT');
  }

  connect(input: RunAgentInput, host: ExecutionHost, canApprove: boolean): Response {
    const saved = this.storage.sql.exec<{thread_id: string; document: string}>('SELECT thread_id,document FROM weft_ag_ui_state WHERE id=1').toArray()[0];
    if (saved && saved.thread_id !== input.threadId) return conflict('THREAD_MISMATCH', 'This session already belongs to another AG-UI thread');
    if (this.storage.sql.exec('SELECT run_id FROM weft_ag_ui_runs WHERE run_id=?', input.runId).toArray().length) return conflict('RUN_EXISTS', 'This runId has already been submitted');
    const state = input.state === undefined ? saved ? JSON.parse(saved.document) : {} : input.state;
    const current = this.active;
    if (current?.segment) return conflict('RUN_ACTIVE', 'A run is already streaming for this thread');
    if (current) return this.resume(current, input, state, canApprove);

    if (input.resume?.length) return conflict('INTERRUPT_EXPIRED', 'The interrupted execution is no longer available');
    const previous = this.storage.sql.exec<{status: string}>('SELECT status FROM weft_ag_ui_runs ORDER BY rowid DESC LIMIT 1').toArray()[0];
    const fresh = this.freshMessages(input);
    const prompt = fresh.findLast(message => message.role === 'user');
    // A caller can initialize a thread with history or ambient state alone. An expired tool
    // handoff must not silently execute the same tool again.
    if (previous?.status === 'paused' && !prompt) return conflict('CONTINUATION_EXPIRED', 'The previous execution expired before the client returned its result');
    const promptParts = prompt && Array.isArray(prompt.content) ? prompt.content : undefined;
    const hasMedia = contentHasAgUiMedia(promptParts);
    const text = prompt ? agUiMessageText(prompt) : 'Continue the conversation using the supplied context.';
    if ((!hasMedia && !text.trim()) || text.length > 32_768) return conflict('INVALID_INPUT', 'The user prompt must contain 1–32768 characters', 400);
    const history = fresh.filter(message => message !== prompt);
    const id = generateRunId();
    const active: ActiveRun = {
      id, host, initial: input, input, history, encoder: new AgUiRunEncoder(input.threadId, id),
      client: {tools: input.tools ?? [], context: () => agUiContext(active.input, active.history), call: (name, callId, args, signal) => this.clientTool(active, name, callId, args, signal)},
      segment: undefined, previousRunId: input.runId, pendingTools: new Map(), announcedTools: new Map(), earlyResults: new Map(), resolvedTools: new Set(), interrupts: new Map(),
      buffer: [], bufferedBytes: 0, pausedStep: undefined, assistantId: undefined, pauseScheduled: false, cancelled: false, abort: new AbortController(), terminal: undefined,
    };
    this.active = active;
    const response = this.openSegment(active, input, state);
    const operation = (async () => {
      try {
        if (active.cancelled) {if (this.active === active) this.active = undefined; return;}
        const terminal = await host.start({id, input, text, ...(promptParts ? {parts: promptParts} : {}), encoder: active.encoder, signal: active.abort.signal, client: active.client,
          emit: events => this.publish(active, events), interrupt: interruption => {active.interrupts.set(interruption.id, interruption); this.schedulePause(active);},
          resolved: interruptId => {active.interrupts.delete(interruptId);},
        });
        active.terminal = terminal;
        this.publish(active, active.encoder.finish(terminal));
      } catch (error) {
        active.terminal = {type: 'run.failed', runId: id, code: 'RUN_FAILED', message: error instanceof Error ? error.message : String(error), retryable: false};
        this.publish(active, active.encoder.finish(active.terminal));
      }
    })();
    host.waitUntil(operation);
    return response;
  }

  private freshMessages(input: RunAgentInput): Message[] {
    return input.messages.filter(message => !this.storage.sql.exec('SELECT id FROM weft_ag_ui_messages WHERE id=?', message.id).toArray().length);
  }

  private resume(active: ActiveRun, input: RunAgentInput, state: unknown, canApprove: boolean): Response {
    if (input.parentRunId && input.parentRunId !== active.previousRunId) return conflict('PARENT_RUN_MISMATCH', 'Resume the most recent AG-UI run');
    if (input.tools?.length && JSON.stringify(input.tools) !== JSON.stringify(active.initial.tools ?? [])) return conflict('TOOLS_CHANGED', 'Keep client tool definitions stable until the current execution finishes');
    const results = new Map<string, AgUiClientToolResult>();
    for (const message of input.messages) {
      if (message.role === 'tool' && active.announcedTools.has(message.toolCallId) && !active.resolvedTools.has(message.toolCallId)) {
        results.set(message.toolCallId, toolResult(message));
      }
    }
    const answers = new Map<string, InterruptResolutionInput | undefined>();
    try {
      for (const entry of input.resume ?? []) {
        const interrupt = active.interrupts.get(entry.interruptId);
        if (!interrupt) return conflict('UNKNOWN_INTERRUPT', `No pending interrupt ${entry.interruptId}`);
        if (interrupt.kind === 'approval' && !canApprove) return conflict('SCOPE_DENIED', 'Approval requires sessions:approve', 403);
        if (answers.has(entry.interruptId)) return conflict('INVALID_RESUME', 'An interrupt can be answered only once', 400);
        answers.set(entry.interruptId, interruptResolution(interrupt, entry));
      }
    } catch (error) {return conflict('INVALID_RESUME', error instanceof Error ? error.message : String(error), 400);}
    if (answers.size !== active.interrupts.size) return conflict('PENDING_INTERRUPTS', 'Supply a response for each pending interrupt');
    if (active.pendingTools.size && !results.size && !answers.size) return conflict('PENDING_TOOL_RESULTS', 'Return client tool results as ToolMessages');
    active.history.push(...this.freshMessages(input).filter(message => message.role !== 'tool' || !active.announcedTools.has(message.toolCallId)));
    const response = this.openSegment(active, input, state);
    for (const [callId, result] of results) {
      active.resolvedTools.add(callId);
      const pending = active.pendingTools.get(callId);
      if (pending) pending.resolve(result);
      else active.earlyResults.set(callId, result);
    }
    for (const [id, resolution] of answers) {
      if (active.host.resolve(active.id, id, resolution)) active.interrupts.delete(id);
    }
    if (active.pendingTools.size || active.interrupts.size) this.schedulePause(active);
    return response;
  }

  private openSegment(active: ActiveRun, input: RunAgentInput, state: unknown): Response {
    this.storage.transactionSync(() => {
      this.storage.sql.exec('INSERT INTO weft_ag_ui_runs VALUES (?,?,?,?,?)', input.runId, input.threadId, input.parentRunId ?? null, active.id, 'streaming');
      this.storage.sql.exec('INSERT INTO weft_ag_ui_state VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document', input.threadId, JSON.stringify(state));
      for (const message of input.messages) this.storage.sql.exec('INSERT OR IGNORE INTO weft_ag_ui_messages VALUES (?)', message.id);
    });
    active.previousRunId = input.runId;
    active.input = {...input, state};
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const heartbeat = setInterval(() => {if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(': ping\n\n'));}, 5000);
        const segment: Segment = {input, controller, heartbeat};
        active.segment = segment;
        this.send(segment, {type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId, ...(input.parentRunId ? {parentRunId: input.parentRunId} : {}), input, timestamp: Date.now()});
        this.send(segment, {type: 'STATE_SNAPSHOT', snapshot: state, timestamp: Date.now()});
        if (active.pausedStep) this.send(segment, {type: 'STEP_STARTED', stepName: active.pausedStep, timestamp: Date.now()});
        active.pausedStep = undefined;
        const buffered = active.buffer.splice(0);
        active.bufferedBytes = 0;
        try {for (const event of buffered) this.deliver(active, event);}
        catch (error) {this.failStream(active, error);}
      },
      cancel: () => {
        const segment = active.segment;
        if (segment?.input.runId !== input.runId) return;
        clearInterval(segment.heartbeat);
        active.segment = undefined;
        active.cancelled = true;
        active.abort.abort();
        this.storage.sql.exec("UPDATE weft_ag_ui_runs SET status='cancelled' WHERE run_id=?", input.runId);
        active.host.waitUntil(active.host.cancel(active.id));
      },
    }, {highWaterMark: 65_536, size: chunk => chunk.byteLength});
    return new Response(body, {headers: {...headers, 'x-weft-run-id': active.id}});
  }

  private send(segment: Segment, raw: Record<string, unknown>): void {
    const event = EventSchema.parse(raw) as AGUIEvent;
    if (event.type === 'STEP_STARTED') segment.step = event.stepName;
    if (event.type === 'STEP_FINISHED') {
      if (segment.step !== event.stepName) return;
      delete segment.step;
    }
    if ((segment.controller.desiredSize ?? 0) < -maxBufferedBytes) throw new Error('AG-UI stream consumer is too slow');
    segment.controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  }

  private close(active: ActiveRun, event: Record<string, unknown>, status: string): void {
    const segment = active.segment;
    if (!segment) return;
    if (segment.step) {
      if (status === 'paused') active.pausedStep = segment.step;
      this.send(segment, {type: 'STEP_FINISHED', stepName: segment.step, timestamp: Date.now()});
    }
    this.send(segment, event);
    clearInterval(segment.heartbeat);
    active.segment = undefined;
    segment.controller.close();
    this.storage.sql.exec('UPDATE weft_ag_ui_runs SET status=? WHERE run_id=?', status, segment.input.runId);
    if (status !== 'paused' && this.active === active) this.active = undefined;
  }

  private deliver(active: ActiveRun, event: Record<string, unknown>): void {
    const segment = active.segment;
    if (active.cancelled) {if (active.terminal && this.active === active) this.active = undefined; return;}
    if (!segment) {
      const bytes = encoder.encode(JSON.stringify(event)).byteLength;
      if (active.bufferedBytes + bytes > maxBufferedBytes) {
        active.buffer = [{type: 'RUN_ERROR', message: 'Pending AG-UI event buffer exceeded its limit', code: 'BUFFER_LIMIT', timestamp: Date.now()}];
        active.bufferedBytes = bytes;
        active.host.waitUntil(active.host.cancel(active.id));
        return;
      }
      active.buffer.push(event);
      active.bufferedBytes += bytes;
      return;
    }
    if (event.type === 'RUN_FINISHED') {
      this.close(active, {...event, threadId: segment.input.threadId, runId: segment.input.runId}, 'completed');
    } else if (event.type === 'RUN_ERROR') {
      this.close(active, {...event, threadId: segment.input.threadId, runId: segment.input.runId}, 'failed');
    } else this.send(segment, event);
  }

  private failStream(active: ActiveRun, error: unknown): void {
    const segment = active.segment;
    if (segment) {
      clearInterval(segment.heartbeat);
      active.segment = undefined;
      segment.controller.error(error);
      this.storage.sql.exec("UPDATE weft_ag_ui_runs SET status='failed' WHERE run_id=?", segment.input.runId);
    }
    active.cancelled = true;
    active.abort.abort();
    active.host.waitUntil(active.host.cancel(active.id));
    if (active.terminal && this.active === active) this.active = undefined;
  }

  private publish(active: ActiveRun, events: AgUiEvent[]): void {
    try {this.publishEvents(active, events);}
    catch (error) {this.failStream(active, error);}
  }

  private publishEvents(active: ActiveRun, events: AgUiEvent[]): void {
    for (const event of events) {
      if (event.type === 'STATE_SNAPSHOT' || event.type === 'STATE_DELTA') {
        this.deliver(active, {type: 'CUSTOM', name: 'weft.runtime.state', value: event.type === 'STATE_SNAPSHOT' ? event.snapshot : event.delta, timestamp: event.timestamp});
        continue;
      }
      if (event.type === 'RUN_STARTED') continue;
      if (event.type === 'STEP_STARTED') active.assistantId = undefined;
      if (event.type === 'TEXT_MESSAGE_START' && event.role === 'assistant') active.assistantId = event.messageId;
      if ('messageId' in event) this.storage.sql.exec('INSERT OR IGNORE INTO weft_ag_ui_messages VALUES (?)', event.messageId);
      if (event.type === 'TOOL_CALL_START') {
        if (!active.assistantId) {
          active.assistantId = `msg_${crypto.randomUUID()}`;
          this.storage.sql.exec('INSERT OR IGNORE INTO weft_ag_ui_messages VALUES (?)', active.assistantId);
          this.deliver(active, {type: 'TEXT_MESSAGE_START', messageId: active.assistantId, role: 'assistant', timestamp: event.timestamp});
          this.deliver(active, {type: 'TEXT_MESSAGE_END', messageId: active.assistantId, timestamp: event.timestamp});
        }
        if (active.client.tools.some(tool => tool.name === event.toolCallName)) active.announcedTools.set(event.toolCallId, event.toolCallName);
        this.deliver(active, {...event, parentMessageId: active.assistantId});
      } else if (event.type === 'TOOL_CALL_RESULT' && active.resolvedTools.has(event.toolCallId)) {
        // The client already supplied this ToolMessage on the next run.
        continue;
      } else if (event.type === 'RUN_FINISHED') {
        this.deliver(active, {...event, outcome: {type: event.outcome === 'cancelled' ? 'cancelled' : 'success'}});
      } else this.deliver(active, event);
    }
  }

  private clientTool(active: ActiveRun, name: string, callId: string, args: unknown, signal: AbortSignal): Promise<AgUiClientToolResult> {
    signal.throwIfAborted();
    if (!active.announcedTools.has(callId)) {
      this.publish(active, [
        {type: 'TOOL_CALL_START', toolCallId: callId, toolCallName: name, timestamp: Date.now()},
        {type: 'TOOL_CALL_ARGS', toolCallId: callId, delta: JSON.stringify(args), timestamp: Date.now()},
        {type: 'TOOL_CALL_END', toolCallId: callId, timestamp: Date.now()},
      ]);
    }
    const early = active.earlyResults.get(callId);
    if (early) {active.earlyResults.delete(callId); return Promise.resolve(early);}
    return new Promise((resolve, reject) => {
      const dispose = () => {clearTimeout(timer); signal.removeEventListener('abort', abort); active.pendingTools.delete(callId);};
      const abort = () => {dispose(); reject(new Error('Client tool call cancelled'));};
      const timer = setTimeout(() => {dispose(); reject(new Error('Client tool response timed out'));}, 300_000);
      signal.addEventListener('abort', abort, {once: true});
      active.pendingTools.set(callId, {resolve: result => {dispose(); resolve(result);}});
      this.schedulePause(active);
    });
  }

  private schedulePause(active: ActiveRun): void {
    if (active.pauseScheduled) return;
    active.pauseScheduled = true;
    queueMicrotask(() => {
      active.pauseScheduled = false;
      const segment = active.segment;
      if (!segment || (!active.pendingTools.size && !active.interrupts.size)) return;
      const pendingToolCallIds = [...active.pendingTools.keys()];
      const outcome = active.interrupts.size ? {type: 'interrupt', interrupts: [...active.interrupts.values()].map(interrupt => ({
        id: interrupt.id, reason: interrupt.kind === 'approval' ? 'approval' : 'user-input', message: interrupt.summary, expiresAt: interrupt.expiresAt,
        ...(interrupt.kind === 'approval' ? {responseSchema: {type: 'object', properties: {decision: {enum: ['allow', 'deny']}, scope: {enum: ['once', 'session']}}, required: ['decision']}} : {}),
        metadata: {weft: interrupt.payload},
      }))} : {type: 'success', pendingToolCallIds};
      try {this.close(active, {type: 'RUN_FINISHED', threadId: segment.input.threadId, runId: segment.input.runId, outcome, timestamp: Date.now()}, 'paused');}
      catch (error) {this.failStream(active, error);}
    });
  }
}
