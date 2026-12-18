import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { RuntimeEvent, RuntimeUsage } from './contracts.ts';
import type { PendingInterrupt } from './interrupts.ts';

export type EventProtocol = 'weft-v1' | 'ag-ui';

export interface JsonPatchOp {
  op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
  path: string;
  value?: unknown;
  from?: string;
}

/**
 * AG-UI v1 compatible streaming event union.
 * Reference: https://docs.ag-ui.com/concepts/events
 */
export type AgUiEvent =
  | { type: 'RUN_STARTED'; threadId: string; runId: string; timestamp: number }
  | {
      type: 'RUN_FINISHED';
      threadId: string;
      runId: string;
      timestamp: number;
      outcome?: 'success' | 'interrupt' | 'cancelled';
      interrupt?: { id: string; reason: string; payload: unknown };
      result?: unknown;
    }
  | { type: 'RUN_ERROR'; message: string; code?: string; timestamp: number }
  | { type: 'STEP_STARTED'; stepName: string; timestamp: number }
  | { type: 'STEP_FINISHED'; stepName: string; timestamp: number }
  | { type: 'REASONING_START'; messageId: string; timestamp: number }
  | { type: 'REASONING_MESSAGE_START'; messageId: string; role: 'reasoning'; timestamp: number }
  | { type: 'REASONING_MESSAGE_CONTENT'; messageId: string; delta: string; timestamp: number }
  | { type: 'REASONING_MESSAGE_END'; messageId: string; timestamp: number }
  | { type: 'REASONING_END'; messageId: string; timestamp: number }
  | { type: 'TEXT_MESSAGE_START'; messageId: string; role: 'assistant' | 'user'; timestamp: number }
  | { type: 'TEXT_MESSAGE_CONTENT'; messageId: string; delta: string; timestamp: number }
  | { type: 'TEXT_MESSAGE_END'; messageId: string; timestamp: number }
  | { type: 'TOOL_CALL_START'; toolCallId: string; toolCallName: string; parentMessageId?: string; timestamp: number }
  | { type: 'TOOL_CALL_ARGS'; toolCallId: string; delta: string; timestamp: number }
  | { type: 'TOOL_CALL_END'; toolCallId: string; timestamp: number }
  | { type: 'TOOL_CALL_RESULT'; messageId: string; toolCallId: string; content: string; role: 'tool'; timestamp: number }
  | { type: 'STATE_SNAPSHOT'; snapshot: Record<string, unknown>; timestamp: number }
  | { type: 'STATE_DELTA'; delta: JsonPatchOp[]; timestamp: number }
  | { type: 'CUSTOM'; name: string; value: unknown; timestamp: number };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const value = (block as { text?: unknown }).text;
      if (typeof value === 'string') text += value;
    }
  }
  return text;
}

/**
 * Stateful translator converting live DSH Cordis events and frames into a
 * strictly well-formed AG-UI v1 event stream (ensuring START/CONTENT/END pairing).
 */
export class AgUiRunEncoder {
  private stepCount = 0;
  private activeStep: string | undefined;
  private activeTextMessageId: string | undefined;
  private streamedTextForCurrentMessage = false;
  private activeReasoningId: string | undefined;
  private readonly openToolCalls = new Set<string>();
  private readonly completedToolStarts = new Set<string>();
  private readonly state: {
    status: string;
    step: number;
    pendingInterrupts: PendingInterrupt[];
    usage?: RuntimeUsage;
  } = {
    status: 'running',
    step: 0,
    pendingInterrupts: [],
  };

  constructor(
    readonly threadId: string,
    readonly runId: string,
  ) {}

  start(): AgUiEvent[] {
    const timestamp = Date.now();
    return [
      { type: 'RUN_STARTED', threadId: this.threadId, runId: this.runId, timestamp },
      { type: 'STATE_SNAPSHOT', snapshot: structuredClone(this.state), timestamp },
    ];
  }

  private closeOpenReasoning(out: AgUiEvent[], timestamp: number): void {
    if (!this.activeReasoningId) return;
    const messageId = this.activeReasoningId;
    this.activeReasoningId = undefined;
    out.push(
      { type: 'REASONING_MESSAGE_END', messageId, timestamp },
      { type: 'REASONING_END', messageId, timestamp },
    );
  }

  private closeOpenText(out: AgUiEvent[], timestamp: number): void {
    if (!this.activeTextMessageId) return;
    const messageId = this.activeTextMessageId;
    this.activeTextMessageId = undefined;
    out.push({ type: 'TEXT_MESSAGE_END', messageId, timestamp });
  }

  private closeOpenStep(out: AgUiEvent[], timestamp: number): void {
    if (!this.activeStep) return;
    const stepName = this.activeStep;
    this.activeStep = undefined;
    out.push({ type: 'STEP_FINISHED', stepName, timestamp });
  }

  onAssistantFrame(frame: unknown): AgUiEvent[] {
    const outer = asRecord(frame);
    if (!outer) return [];
    const record = outer.type === 'chunk' ? asRecord(outer.chunk) : outer;
    if (!record) return [];
    const kind = record.type ?? record.kind;
    const timestamp = typeof outer.time === 'number' ? outer.time : Date.now();
    const out: AgUiEvent[] = [];

    if (kind === 'reasoning-delta' || kind === 'thinking-delta' || kind === 'thinking_delta' || kind === 'reasoning') {
      const delta = typeof record.delta === 'string' ? record.delta : typeof record.text === 'string' ? record.text : '';
      if (!delta) return [];
      if (!this.activeReasoningId) {
        this.activeReasoningId = `rsn_${this.runId}_${this.stepCount}_${crypto.randomUUID().slice(0, 6)}`;
        out.push(
          { type: 'REASONING_START', messageId: this.activeReasoningId, timestamp },
          { type: 'REASONING_MESSAGE_START', messageId: this.activeReasoningId, role: 'reasoning', timestamp },
        );
      }
      out.push({ type: 'REASONING_MESSAGE_CONTENT', messageId: this.activeReasoningId, delta, timestamp });
      return out;
    }

    if (kind === 'text-delta' || kind === 'text_delta' || kind === 'text') {
      const delta = typeof record.delta === 'string' ? record.delta : typeof record.text === 'string' ? record.text : '';
      if (!delta) return [];
      this.closeOpenReasoning(out, timestamp);
      if (!this.activeTextMessageId) {
        this.activeTextMessageId = `msg_${this.runId}_${this.stepCount}_${crypto.randomUUID().slice(0, 6)}`;
        this.streamedTextForCurrentMessage = true;
        out.push({ type: 'TEXT_MESSAGE_START', messageId: this.activeTextMessageId, role: 'assistant', timestamp });
      }
      out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: this.activeTextMessageId, delta, timestamp });
      return out;
    }

    if (kind === 'tool-call-delta' || kind === 'tool_call_delta') {
      const toolCallId = typeof record.id === 'string' ? record.id : typeof record.callId === 'string' ? record.callId : undefined;
      if (!toolCallId) return [];
      this.closeOpenReasoning(out, timestamp);
      this.closeOpenText(out, timestamp);
      if (!this.openToolCalls.has(toolCallId)) {
        const toolCallName = typeof record.name === 'string' ? record.name : 'tool';
        this.openToolCalls.add(toolCallId);
        this.completedToolStarts.add(toolCallId);
        out.push({ type: 'TOOL_CALL_START', toolCallId, toolCallName, timestamp });
      }
      const argsDelta = typeof record.argumentsDelta === 'string'
        ? record.argumentsDelta
        : typeof record.delta === 'string'
          ? record.delta
          : '';
      if (argsDelta) {
        out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta: argsDelta, timestamp });
      }
      return out;
    }

    return [];
  }

  onSessionEvent(event: SessionEvent): AgUiEvent[] {
    const data = asRecord((event as { data?: unknown }).data);
    const timestamp = Date.now();
    const out: AgUiEvent[] = [];

    if (event.type === 'step/start') {
      this.closeOpenReasoning(out, timestamp);
      this.closeOpenText(out, timestamp);
      this.closeOpenStep(out, timestamp);
      this.stepCount += 1;
      this.activeStep = `step_${this.stepCount}`;
      this.state.step = this.stepCount;
      this.streamedTextForCurrentMessage = false;
      out.push(
        { type: 'STEP_STARTED', stepName: this.activeStep, timestamp },
        { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/step', value: this.stepCount }], timestamp },
      );
      return out;
    }

    if (event.type === 'assistant/message') {
      this.closeOpenReasoning(out, timestamp);
      const message = asRecord(data?.message);
      const text = extractText(message?.content);
      if (this.activeTextMessageId) {
        this.closeOpenText(out, timestamp);
      } else if (text && !this.streamedTextForCurrentMessage) {
        const messageId = `msg_${this.runId}_${event.seq}`;
        out.push(
          { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant', timestamp },
          { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text, timestamp },
          { type: 'TEXT_MESSAGE_END', messageId, timestamp },
        );
      }
      this.streamedTextForCurrentMessage = false;
      return out;
    }

    if (event.type === 'tool/call') {
      this.closeOpenReasoning(out, timestamp);
      this.closeOpenText(out, timestamp);
      const toolCallId = typeof data?.callId === 'string' ? data.callId : String(event.seq);
      const toolCallName = typeof data?.name === 'string' ? data.name : 'unknown';
      if (!this.completedToolStarts.has(toolCallId)) {
        this.completedToolStarts.add(toolCallId);
        out.push({ type: 'TOOL_CALL_START', toolCallId, toolCallName, timestamp });
        const args = data?.arguments ?? data?.input;
        if (args !== undefined) {
          const serialized = typeof args === 'string' ? args : JSON.stringify(args);
          if (serialized) out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta: serialized, timestamp });
        }
      }
      this.openToolCalls.delete(toolCallId);
      out.push({ type: 'TOOL_CALL_END', toolCallId, timestamp });
      return out;
    }

    if (event.type === 'tool/result') {
      const message = asRecord(data?.message);
      const toolCallId = typeof message?.toolCallId === 'string'
        ? message.toolCallId
        : typeof data?.callId === 'string'
          ? data.callId
          : String(event.seq);
      if (this.openToolCalls.has(toolCallId)) {
        this.openToolCalls.delete(toolCallId);
        out.push({ type: 'TOOL_CALL_END', toolCallId, timestamp });
      }
      const rawContent = message?.content !== undefined ? extractText(message.content) || JSON.stringify(message.content) : JSON.stringify(data?.result ?? '');
      out.push({
        type: 'TOOL_CALL_RESULT',
        messageId: `tool_res_${this.runId}_${event.seq}`,
        toolCallId,
        content: rawContent,
        role: 'tool',
        timestamp,
      });
      return out;
    }

    return [];
  }

  onInterruptRaised(interrupt: PendingInterrupt): AgUiEvent[] {
    const timestamp = Date.now();
    this.state.status = 'interrupted';
    this.state.pendingInterrupts = [...this.state.pendingInterrupts, interrupt];
    return [
      {
        type: 'CUSTOM',
        name: 'weft.interrupt.required',
        value: interrupt,
        timestamp,
      },
      {
        type: 'STATE_DELTA',
        delta: [
          { op: 'replace', path: '/status', value: 'interrupted' },
          { op: 'replace', path: '/pendingInterrupts', value: structuredClone(this.state.pendingInterrupts) },
        ],
        timestamp,
      },
    ];
  }

  onInterruptResolved(interruptId: string, resolution: unknown): AgUiEvent[] {
    const timestamp = Date.now();
    this.state.pendingInterrupts = this.state.pendingInterrupts.filter(item => item.id !== interruptId);
    if (this.state.pendingInterrupts.length === 0) this.state.status = 'running';
    return [
      {
        type: 'CUSTOM',
        name: 'weft.interrupt.resolved',
        value: { interruptId, resolution },
        timestamp,
      },
      {
        type: 'STATE_DELTA',
        delta: [
          { op: 'replace', path: '/status', value: this.state.status },
          { op: 'replace', path: '/pendingInterrupts', value: structuredClone(this.state.pendingInterrupts) },
        ],
        timestamp,
      },
    ];
  }

  onCustomEvent(name: string, value: unknown): AgUiEvent[] {
    return [{ type: 'CUSTOM', name, value, timestamp: Date.now() }];
  }

  finish(terminal: RuntimeEvent): AgUiEvent[] {
    const timestamp = Date.now();
    const out: AgUiEvent[] = [];
    this.closeOpenReasoning(out, timestamp);
    this.closeOpenText(out, timestamp);
    for (const toolCallId of this.openToolCalls) {
      out.push({ type: 'TOOL_CALL_END', toolCallId, timestamp });
    }
    this.openToolCalls.clear();
    this.closeOpenStep(out, timestamp);

    if (terminal.type === 'run.failed') {
      this.state.status = 'failed';
      out.push(
        { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/status', value: 'failed' }], timestamp },
        { type: 'RUN_ERROR', message: terminal.message, code: terminal.code, timestamp },
      );
      return out;
    }

    if (terminal.type === 'run.cancelled') {
      this.state.status = 'cancelled';
      out.push(
        { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/status', value: 'cancelled' }], timestamp },
        { type: 'RUN_FINISHED', threadId: this.threadId, runId: this.runId, outcome: 'cancelled', timestamp },
      );
      return out;
    }

    this.state.status = 'completed';
    const delta: JsonPatchOp[] = [{ op: 'replace', path: '/status', value: 'completed' }];
    if (terminal.type === 'run.completed' && terminal.usage) {
      this.state.usage = terminal.usage;
      delta.push({ op: 'add', path: '/usage', value: terminal.usage });
    }
    out.push(
      { type: 'STATE_DELTA', delta, timestamp },
      {
        type: 'RUN_FINISHED',
        threadId: this.threadId,
        runId: this.runId,
        outcome: 'success',
        ...(terminal.type === 'run.completed'
          ? {
              result: {
                ...(terminal.outputText !== undefined ? { outputText: terminal.outputText } : {}),
                ...(terminal.usage ? { usage: terminal.usage } : {}),
                ...(terminal.model ? { model: terminal.model } : {}),
                stopReason: terminal.stopReason,
              },
            }
          : {}),
        timestamp,
      },
    );
    return out;
  }
}
