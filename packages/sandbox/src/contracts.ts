import { z } from 'zod';
import { MAX_FILE_BYTES } from '../../workspace/src/protocol.ts';

export const SANDBOX_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

export const sandboxIdSchema = z
  .string()
  .regex(SANDBOX_ID_PATTERN)
  .refine(value => value !== 'default', 'Sandbox id cannot be "default"');

export const sandboxBackendSchema = z.enum(['auto', 'worker', 'container']);
export type SandboxBackend = z.infer<typeof sandboxBackendSchema>;

export const sandboxContainerInstanceSchema = z.enum(['basic', 'standard-1', 'standard-2']);
export type SandboxContainerInstance = z.infer<typeof sandboxContainerInstanceSchema>;

export const MAX_SANDBOXES_PER_ENVIRONMENT = 128;
export const MIN_SANDBOX_TTL_SECONDS = 30;
export const MAX_SANDBOX_TTL_SECONDS = 30 * 24 * 60 * 60;

export const sandboxMetadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(256))
  .refine(record => Object.keys(record).length <= 16, 'At most 16 metadata entries are allowed');

export const createSandboxSchema = z.object({
  id: sandboxIdSchema.optional(),
  backend: sandboxBackendSchema.default('auto'),
  containerInstance: sandboxContainerInstanceSchema.default('basic'),
  ttlSeconds: z.number().int().min(MIN_SANDBOX_TTL_SECONDS).max(MAX_SANDBOX_TTL_SECONDS).optional(),
  snapshotId: z.string().regex(SANDBOX_ID_PATTERN).optional(),
  fromSandboxId: sandboxIdSchema.optional(),
  metadata: sandboxMetadataSchema.optional(),
}).strict().refine(
  data => !(data.snapshotId && data.fromSandboxId),
  'Specify at most one of snapshotId or fromSandboxId',
);
export type CreateSandboxInput = z.infer<typeof createSandboxSchema>;

export const execSandboxSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).optional(),
  command: z.string().min(1).max(32_768),
  cwd: z.string().min(1).max(2048).default('/workspace'),
  env: z.record(z.string().min(1).max(128), z.string().max(8192)).optional(),
  stdin: z.string().max(MAX_FILE_BYTES).optional(),
  timeoutMs: z.number().int().min(1).max(600_000).default(60_000),
  backend: z.enum(['worker', 'container']).optional(),
  sandboxMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write'),
  root: z.string().min(1).max(2048).default('/workspace'),
  stream: z.boolean().default(false),
}).strict();
export type ExecSandboxInput = z.infer<typeof execSandboxSchema>;

export const evalSandboxSchema = z.object({
  code: z.string().min(1).max(262_144),
  input: z.json().optional(),
  cwd: z.string().min(1).max(2048).default('/workspace'),
  root: z.string().min(1).max(2048).default('/workspace'),
  writable: z.boolean().default(false),
  timeoutMs: z.number().int().min(1).max(600_000).default(30_000),
}).strict();
export type EvalSandboxInput = z.infer<typeof evalSandboxSchema>;

export const createSnapshotSchema = z.object({
  id: z.string().regex(SANDBOX_ID_PATTERN).optional(),
  metadata: sandboxMetadataSchema.optional(),
}).strict();
export type CreateSnapshotInput = z.infer<typeof createSnapshotSchema>;

export interface SandboxRecord {
  id: string;
  environmentId: string;
  endUserId?: string;
  backend: SandboxBackend;
  containerInstance: SandboxContainerInstance;
  status: 'ready' | 'deleted';
  createdAt: string;
  expiresAt?: string;
  sourceSnapshotId?: string;
  sourceSandboxId?: string;
  metadata?: Record<string, string>;
}

export interface SandboxSnapshotRecord {
  id: string;
  environmentId: string;
  sourceSandboxId: string;
  endUserId?: string;
  entryCount: number;
  totalBytes: number;
  createdAt: string;
  metadata?: Record<string, string>;
}

export function generateSandboxId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return 'sbx_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function generateSnapshotId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return 'snp_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
