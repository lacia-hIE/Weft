import { z } from 'zod';
import { id as resourceIdSchema } from '../../control-plane/src/contracts.ts';
import {
  acpEngineConfigSchema,
  runtimeEngineConfigSchema,
  type AcpEngineConfig,
  type RuntimeEngineConfig,
} from '../../engine-acp/src/contracts.ts';

export { acpEngineConfigSchema, runtimeEngineConfigSchema, type AcpEngineConfig, type RuntimeEngineConfig };

export const runtimeMetadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(256))
  .refine(record => Object.keys(record).length <= 16, 'At most 16 metadata entries are allowed');

export const sessionVisibilitySchema = z.enum(['headless', 'workbench']);
export type SessionVisibility = z.infer<typeof sessionVisibilitySchema>;

export const createSessionSchema = z.object({
  id: resourceIdSchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
  agent: z.object({
    id: resourceIdSchema,
    revision: z.number().int().positive().optional(),
  }).strict().optional(),
  sandboxId: resourceIdSchema.optional(),
  cwd: z.string().trim().min(1).max(2048).optional(),
  visibility: sessionVisibilitySchema.default('headless'),
  persona: z.string().max(4000).optional(),
  engine: runtimeEngineConfigSchema.optional(),
  metadata: runtimeMetadataSchema.optional(),
}).strict();
export type CreateSessionInput = z.infer<typeof createSessionSchema>;

export const createRunSchema = z.object({
  input: z.string().min(1).max(32_768),
  idempotencyKey: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).optional(),
  sandboxId: resourceIdSchema.optional(),
  agent: z.object({
    id: resourceIdSchema,
    revision: z.number().int().positive().optional(),
  }).strict().optional(),
  model: z.object({
    provider: z.string().trim().min(1).max(128),
    model: z.string().trim().min(1).max(128),
    reasoningEffort: z.string().trim().min(1).max(64).optional(),
  }).strict().optional(),
  persona: z.string().max(4000).optional(),
  stream: z.boolean().default(false),
  protocol: z.enum(['weft-v1', 'ag-ui']).default('weft-v1'),
  callbackUrl: z.string().url().max(2048).optional(),
}).strict();
export type CreateRunInput = z.infer<typeof createRunSchema>;

export const approveRunSchema = z.object({
  approvalId: z.string().min(1).max(256),
  decision: z.enum(['allow', 'deny']),
  scope: z.enum(['once', 'session']).default('once'),
}).strict();
export type ApproveRunInput = z.infer<typeof approveRunSchema>;

export const replyRunSchema = z.object({
  questionId: z.string().min(1).max(256),
  answer: z.union([z.string().max(8000), z.array(z.string().max(1000)).max(32)]),
}).strict();
export type ReplyRunInput = z.infer<typeof replyRunSchema>;

export interface RuntimeSessionRecord {
  id: string;
  environmentId: string;
  endUserId?: string;
  title?: string;
  agent?: { id: string; revision?: number };
  sandboxId?: string;
  cwd?: string;
  visibility?: SessionVisibility;
  persona?: string;
  engine?: RuntimeEngineConfig;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, string>;
}

export type RuntimeRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface RuntimeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface RuntimeRunRecord {
  id: string;
  sessionId: string;
  environmentId: string;
  endUserId?: string;
  idempotencyKey?: string;
  status: RuntimeRunStatus;
  input: string;
  sandboxId?: string;
  model?: { provider: string; model: string };
  usage?: RuntimeUsage;
  outputText?: string;
  error?: { code: string; message: string };
  callbackUrl?: string;
  createdAt: string;
  completedAt?: string;
}

export type RuntimeEvent =
  | {
      type: 'run.started';
      seq?: number;
      runId: string;
      sessionId: string;
      timestamp: string;
      model?: { provider: string; model: string };
    }
  | {
      type: 'message.delta';
      seq?: number;
      runId: string;
      role: 'assistant';
      channel: 'text' | 'reasoning';
      delta: string;
    }
  | {
      type: 'message.completed';
      seq: number;
      runId?: string;
      role: 'assistant' | 'user';
      text: string;
    }
  | {
      type: 'tool.started';
      seq: number;
      runId?: string;
      toolCallId: string;
      name: string;
      input: unknown;
    }
  | {
      type: 'tool.completed';
      seq: number;
      runId?: string;
      toolCallId: string;
      name?: string;
      ok: boolean;
      output: unknown;
    }
  | {
      type: 'approval.required';
      seq?: number;
      runId: string;
      approvalId: string;
      action: string;
      summary: string;
      details?: unknown;
    }
  | {
      type: 'question.asked';
      seq?: number;
      runId: string;
      questionId: string;
      prompt: string;
      options?: string[];
    }
  | {
      type: 'run.completed';
      seq?: number;
      runId: string;
      model?: { provider: string; model: string };
      usage?: RuntimeUsage;
      outputText?: string;
      stopReason: string;
    }
  | {
      type: 'run.failed';
      seq?: number;
      runId: string;
      code: string;
      message: string;
      retryable: boolean;
    }
  | {
      type: 'run.cancelled';
      seq?: number;
      runId: string;
    };

export function generateSessionId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return 'ses_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function generateRunId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return 'run_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
