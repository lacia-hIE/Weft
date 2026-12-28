import type {ContentPart, Message, RunAgentInput, Tool} from '@ag-ui/core';
import {RunAgentInputSchema} from '@ag-ui/core/schemas';
import type {Agent} from '@deepseek-ai/dsh-agent';
import type {AdmittedPromptContentPart, AttachmentStore} from '@deepseek-ai/dsh-attachment';
import {HarnessError, type ContentBlock} from '@deepseek-ai/dsh-llm';
import {z} from 'zod';
import {
  admitAgUiContentParts,
  agUiContext,
  agUiMessageText,
  contentHasAgUiMedia,
} from './ag-ui-media.ts';

export type {ContentPart, RunAgentInput, Message, Tool};
export {
  AG_UI_MAX_MEDIA_PARTS,
  AG_UI_MAX_MESSAGE_MEDIA_BYTES,
  AG_UI_MAX_PART_BYTES,
  AgUiMediaError,
  admitAgUiContentParts,
  agUiContext,
  agUiMessageText,
  contentHasAgUiMedia,
  sanitizeAgUiMessageForContext,
  summarizeMediaPart,
  validatePublicMediaUrl,
  type AdmitAgUiMediaOptions,
  type AgUiMediaErrorCode,
} from './ag-ui-media.ts';

export const standardAgUiInputSchema = RunAgentInputSchema.superRefine((input, ctx) => {
  if (!input.threadId || input.threadId.length > 256 || !input.runId || input.runId.length > 256) {
    ctx.addIssue({code: 'custom', message: 'threadId and runId must contain 1–256 characters'});
  }
  if ((input.tools?.length ?? 0) > 100) ctx.addIssue({code: 'custom', message: 'At most 100 client tools are supported'});
  const names = new Set<string>();
  for (const tool of input.tools ?? []) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name)) ctx.addIssue({code: 'custom', message: `Invalid or duplicate client tool name: ${tool.name}`});
    names.add(tool.name);
    if (tool.parameters !== undefined && !z.record(z.string(), z.unknown()).safeParse(tool.parameters).success) {
      ctx.addIssue({code: 'custom', message: `Tool ${tool.name} parameters must be a JSON Schema object`});
    }
  }
  const messages = new Set<string>();
  for (const message of input.messages) {
    if (!message.id || message.id.length > 256 || messages.has(message.id)) ctx.addIssue({code: 'custom', message: 'Message ids must be unique and contain 1–256 characters'});
    messages.add(message.id);
  }
}).transform(value => value as RunAgentInput);

export interface AgUiClientToolResult {
  text: string;
  parts?: readonly ContentPart[];
  error?: string;
}

export interface AgUiClientInput {
  tools: readonly Tool[];
  context(): string;
  call(name: string, callId: string, args: unknown, signal: AbortSignal): Promise<AgUiClientToolResult>;
}

function renderClientToolBlocks(value: unknown): ContentBlock[] {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as {blocks?: unknown; text?: unknown};
    if (Array.isArray(record.blocks) && record.blocks.length > 0) {
      return (record.blocks as AdmittedPromptContentPart[]).map(block => ({...block})) as ContentBlock[];
    }
    if (typeof record.text === 'string') {
      return [{type: 'text', text: record.text}];
    }
  }
  return [{type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value)}];
}

/** Register per-run frontend tools in the Agent's own Cordis scope. */
export function mountAgUiClientInput(agent: Agent, input: AgUiClientInput): () => void {
  const ctx = agent.ctx;
  const existing = new Set(ctx.tools.getAll(agent).map(tool => tool.name));
  for (const tool of input.tools) {
    if (existing.has(tool.name)) throw new HarnessError(`Client tool conflicts with backend tool ${tool.name}`, 'CLIENT_TOOL_CONFLICT');
  }
  const dispose: (() => void)[] = [];
  try {
    dispose.push(ctx.systemPrompt.context({name: 'weft:ag-ui-client', order: 9000, interpolate: false, required: true, text: input.context}));
    for (const tool of input.tools) {
      dispose.push(ctx.tools.register({
        name: tool.name,
        description: tool.description,
        parameters: (tool.parameters ?? {type: 'object', properties: {}}) as Record<string, unknown>,
        output: {
          schema: {type: 'object', additionalProperties: true},
          render: (_args, value) => renderClientToolBlocks(value),
        },
        execute: async (args, exec) => {
          const result = await input.call(tool.name, exec.callId, args, exec.signal);
          if (result.error) throw new HarnessError(result.error, 'CLIENT_TOOL_FAILED');
          if (result.parts && contentHasAgUiMedia(result.parts)) {
            const attachments = ctx.get('attachments' as never) as AttachmentStore | undefined;
            const blocks = await admitAgUiContentParts(attachments, result.parts, {signal: exec.signal});
            return {blocks};
          }
          return {text: result.text};
        },
      }));
    }
  } catch (error) {
    for (const release of dispose.reverse()) release();
    throw error;
  }
  return () => {for (const release of dispose.reverse()) release();};
}
