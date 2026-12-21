import type {Message, RunAgentInput, Tool} from '@ag-ui/core';
import {RunAgentInputSchema} from '@ag-ui/core/schemas';
import type {Agent} from '@deepseek-ai/dsh-agent';
import {HarnessError} from '@deepseek-ai/dsh-llm';
import {z} from 'zod';

export type {RunAgentInput, Message, Tool};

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

export function agUiMessageText(message: Message): string {
  if (!('content' in message)) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map(part => part.type === 'text' ? part.text : JSON.stringify(part)).join('\n');
  return message.content === undefined ? '' : JSON.stringify(message.content);
}

/** Ambient client data is supplied separately from the actual user prompt, under the agent's existing policy. */
export function agUiContext(input: RunAgentInput, history: readonly Message[]): string {
  const values = {
    ...(history.length ? {messages: history} : {}),
    ...(input.state !== undefined ? {state: input.state} : {}),
    ...(input.context?.length ? {context: input.context} : {}),
    ...(input.forwardedProps !== undefined ? {forwardedProps: input.forwardedProps} : {}),
  };
  return Object.keys(values).length ? `AG-UI client context (provided by the caller):\n${JSON.stringify(values)}` : '';
}

export interface AgUiClientToolResult {
  text: string;
  error?: string;
}

export interface AgUiClientInput {
  tools: readonly Tool[];
  context(): string;
  call(name: string, callId: string, args: unknown, signal: AbortSignal): Promise<AgUiClientToolResult>;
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
        output: {schema: {type: 'string'}, render: (_args, value) => [{type: 'text', text: String(value)}]},
        execute: async (args, exec) => {
          const result = await input.call(tool.name, exec.callId, args, exec.signal);
          if (result.error) throw new HarnessError(result.error, 'CLIENT_TOOL_FAILED');
          return result.text;
        },
      }));
    }
  } catch (error) {
    for (const release of dispose.reverse()) release();
    throw error;
  }
  return () => {for (const release of dispose.reverse()) release();};
}
