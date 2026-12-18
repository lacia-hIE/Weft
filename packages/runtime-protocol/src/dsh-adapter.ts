import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { RuntimeEvent, RuntimeUsage } from './contracts.ts';

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && 'type' in block && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Translate one persisted DSH SessionEvent into zero or more stable RuntimeEvent v1 entries. */
export function translateSessionEvent(event: SessionEvent, runId?: string): RuntimeEvent[] {
  const data = asRecord((event as { data?: unknown }).data);
  const seq = event.seq;

  if (event.type === 'user/message') {
    const message = asRecord(data?.message);
    const text = extractTextFromContent(message?.content);
    if (!text) return [];
    return [{
      type: 'message.completed',
      seq,
      ...(runId ? { runId } : {}),
      role: 'user',
      text,
    }];
  }

  if (event.type === 'assistant/message') {
    const message = asRecord(data?.message);
    const text = extractTextFromContent(message?.content);
    if (!text) return [];
    return [{
      type: 'message.completed',
      seq,
      ...(runId ? { runId } : {}),
      role: 'assistant',
      text,
    }];
  }

  if (event.type === 'tool/call') {
    const callId = typeof data?.callId === 'string' ? data.callId : String(seq);
    const name = typeof data?.name === 'string' ? data.name : 'unknown';
    return [{
      type: 'tool.started',
      seq,
      ...(runId ? { runId } : {}),
      toolCallId: callId,
      name,
      input: data?.arguments ?? data?.input ?? {},
    }];
  }

  if (event.type === 'tool/result') {
    const message = asRecord(data?.message);
    const callId = typeof message?.toolCallId === 'string'
      ? message.toolCallId
      : typeof data?.callId === 'string'
        ? data.callId
        : String(seq);
    const name = typeof message?.toolName === 'string'
      ? message.toolName
      : typeof data?.name === 'string'
        ? data.name
        : undefined;
    const isError = message?.isError === true || data?.isError === true;
    const output = message?.content !== undefined ? extractTextFromContent(message.content) || message.content : data?.result;
    return [{
      type: 'tool.completed',
      seq,
      ...(runId ? { runId } : {}),
      toolCallId: callId,
      ...(name ? { name } : {}),
      ok: !isError,
      output,
    }];
  }

  return [];
}

/** Translate a live DSH AssistantStreamFrame into a stable message.delta event when applicable. */
export function translateAssistantFrame(frame: unknown, runId: string): RuntimeEvent | undefined {
  const outer = asRecord(frame);
  if (!outer) return undefined;
  const record = outer.type === 'chunk' ? asRecord(outer.chunk) : outer;
  if (!record) return undefined;
  const kind = record.type ?? record.kind;
  if (kind === 'text-delta' || kind === 'text_delta' || kind === 'text') {
    const delta = typeof record.delta === 'string'
      ? record.delta
      : typeof record.text === 'string'
        ? record.text
        : undefined;
    if (delta) {
      return { type: 'message.delta', runId, role: 'assistant', channel: 'text', delta };
    }
  }
  if (kind === 'reasoning-delta' || kind === 'thinking-delta' || kind === 'thinking_delta' || kind === 'reasoning') {
    const delta = typeof record.delta === 'string'
      ? record.delta
      : typeof record.text === 'string'
        ? record.text
        : undefined;
    if (delta) {
      return { type: 'message.delta', runId, role: 'assistant', channel: 'reasoning', delta };
    }
  }
  return undefined;
}

/** Extract final assistant text and aggregated token usage from a turn's persisted events. */
export function summarizeTurnEvents(events: readonly SessionEvent[]): {
  outputText?: string;
  usage?: RuntimeUsage;
  stopReason: string;
} {
  let outputText: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;
  let stopReason = 'completed';

  for (const event of events) {
    const data = asRecord((event as { data?: unknown }).data);
    if (event.type === 'assistant/message') {
      const message = asRecord(data?.message);
      const text = extractTextFromContent(message?.content);
      if (text) outputText = text;
      const usage = asRecord(data?.usage) ?? asRecord(message?.usage);
      if (usage) {
        const inTok = typeof usage.inputTokens === 'number'
          ? usage.inputTokens
          : typeof usage.input_tokens === 'number'
            ? usage.input_tokens
            : 0;
        const outTok = typeof usage.outputTokens === 'number'
          ? usage.outputTokens
          : typeof usage.output_tokens === 'number'
            ? usage.output_tokens
            : 0;
        if (inTok || outTok) {
          inputTokens += inTok;
          outputTokens += outTok;
          sawUsage = true;
        }
      }
    } else if (event.type === 'turn/end') {
      const reason = asRecord(data?.reason);
      if (typeof reason?.kind === 'string') stopReason = reason.kind;
    }
  }

  return {
    ...(outputText !== undefined ? { outputText } : {}),
    ...(sawUsage ? { usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } } : {}),
    stopReason,
  };
}
