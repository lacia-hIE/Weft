import { z } from 'zod';
import type { Env } from './index.ts';
import { controlFor, controlScope } from '../../../packages/control-plane/src/object.ts';
import {
  requireEndUserMatch,
  requireResource,
  requireScope,
  type ApiAuthContext,
} from '../../../packages/api-auth/src/index.ts';
import {
  createSandboxSchema,
  createSnapshotSchema,
  evalSandboxSchema,
  execSandboxSchema,
  generateSandboxId,
  generateSnapshotId,
  sandboxIdSchema,
  type SandboxRecord,
  type SandboxSnapshotRecord,
} from '../../../packages/sandbox/src/index.ts';
import {
  MAX_BINARY_FILE_BYTES,
  MAX_FILE_BYTES,
  ROOT,
  workspaceAddress,
  workspacePath,
  type FileInfo,
  type WorkspaceOperation,
  type WorkspaceScope,
} from '../../../packages/workspace/src/protocol.ts';
import { PROCESS_PATH } from '../../../packages/workspace/src/process-protocol.ts';
import type { JavaScriptStatus } from '../../../packages/workspace/src/javascript.ts';
import { readJson } from './http.ts';

const API_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const MAX_AGGREGATED_EXEC_BYTES = 1024 * 1024;
const EVAL_OWNER_PREFIX = 'api-sandbox-';

const writeFileBodySchema = z.union([
  z.object({
    path: z.string().min(1).max(2048),
    type: z.literal('directory'),
  }).strict(),
  z.object({
    path: z.string().min(1).max(2048),
    type: z.literal('file').optional(),
    content: z.string().max(MAX_FILE_BYTES),
    expectedVersion: z.string().min(1).max(100).nullable().optional(),
  }).strict(),
]);

const patchFileBodySchema = z.union([
  z.object({
    path: z.string().min(1).max(2048),
    oldString: z.string().min(1).max(MAX_FILE_BYTES),
    newString: z.string().max(MAX_FILE_BYTES),
    replaceAll: z.boolean().default(false),
    expectedVersion: z.string().min(1).max(100).optional(),
  }).strict(),
  z.object({
    path: z.string().min(1).max(2048),
    destination: z.string().min(1).max(2048),
    expectedVersion: z.string().min(1).max(100).optional(),
  }).strict(),
  z.object({
    path: z.string().min(1).max(2048),
    hunks: z.array(z.object({
      lineNumber: z.number().int().min(0),
      context: z.string().max(MAX_FILE_BYTES).optional(),
      oldLines: z.array(z.string().max(MAX_FILE_BYTES)).max(MAX_FILE_BYTES),
      newLines: z.array(z.string().max(MAX_FILE_BYTES)).max(MAX_FILE_BYTES),
      isEndOfFile: z.boolean(),
    }).strict()).min(1).max(10_000),
    expectedVersion: z.string().min(1).max(100).optional(),
  }).strict(),
]);

function apiJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: extraHeaders ? { ...API_HEADERS, ...extraHeaders } : API_HEADERS,
  });
}

function apiError(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return apiJson({ error: { code, message } }, status, extraHeaders);
}

function sandboxScope(auth: ApiAuthContext, sandboxId: string): WorkspaceScope {
  return {
    tenantId: auth.tenantId,
    environmentId: auth.environmentId,
    workspaceId: sandboxId,
  };
}

function snapshotR2Prefix(auth: ApiAuthContext, snapshotId: string): string {
  const scopeKey = encodeURIComponent(JSON.stringify(controlScope(auth.tenantId, auth.environmentId)));
  return `snapshots/${scopeKey}/${snapshotId}/`;
}

async function loadOwnedSandbox(
  env: Env,
  auth: ApiAuthContext,
  sandboxId: string,
): Promise<SandboxRecord | Response> {
  if (!sandboxIdSchema.safeParse(sandboxId).success) {
    return apiError(400, 'INVALID_SANDBOX_ID', 'Invalid sandbox id');
  }
  requireResource(auth, 'sandbox', sandboxId);
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const record = await controlFor(env, envScope).sandboxGet(envScope, sandboxId);
  if (!record) {
    return apiError(404, 'SANDBOX_NOT_FOUND', `Sandbox ${sandboxId} not found`);
  }
  requireEndUserMatch(auth, record.endUserId);
  return record;
}

async function cloneLiveSandbox(
  env: Env,
  auth: ApiAuthContext,
  sourceSandboxId: string,
  targetSandboxId: string,
): Promise<void> {
  const sourceScope = sandboxScope(auth, sourceSandboxId);
  const targetScope = sandboxScope(auth, targetSandboxId);
  const source = env.WORKSPACES.getByName(workspaceAddress(sourceScope));
  const target = env.WORKSPACES.getByName(workspaceAddress(targetScope));
  const copyId = `clone_${crypto.randomUUID().replace(/-/g, '')}`;
  const captureRes = await source.copySnapshot(sourceScope, copyId, 'capture');
  if (!captureRes.ok) {
    throw new Error(`Snapshot capture failed (${captureRes.status})`);
  }
  const { count } = await captureRes.json() as { count: number };
  try {
    for (let seq = 0; seq < count; seq++) {
      const page = await source.copySnapshot(sourceScope, copyId, 'page', seq);
      if (!page.ok) throw new Error(`Snapshot page ${seq} failed (${page.status})`);
      await target.copyAccept(targetScope, copyId, seq, page);
    }
  } finally {
    await source.copySnapshot(sourceScope, copyId, 'release').catch(() => {});
  }
}

interface SnapshotManifest {
  version: 1;
  id: string;
  sourceSandboxId: string;
  entryCount: number;
  totalBytes: number;
  createdAt: string;
}

async function restoreFromSnapshot(
  env: Env,
  auth: ApiAuthContext,
  snapshotId: string,
  targetSandboxId: string,
): Promise<void> {
  const bucket = env.PLUGIN_ARTIFACTS;
  if (!bucket) {
    throw new Error('SNAPSHOT_STORAGE_UNAVAILABLE');
  }
  const prefix = snapshotR2Prefix(auth, snapshotId);
  const manifestObj = await bucket.get(`${prefix}manifest.json`);
  if (!manifestObj) {
    throw new Error('SNAPSHOT_DATA_MISSING');
  }
  const manifest = await manifestObj.json() as SnapshotManifest;
  const targetScope = sandboxScope(auth, targetSandboxId);
  const target = env.WORKSPACES.getByName(workspaceAddress(targetScope));
  const importId = `restore_${snapshotId}_${crypto.randomUUID().slice(0, 8)}`;
  for (let seq = 0; seq < manifest.entryCount; seq++) {
    const obj = await bucket.get(`${prefix}pages/${seq}`);
    if (!obj) throw new Error(`Snapshot page ${seq} is missing from storage`);
    const entryHeader = obj.customMetadata?.entry;
    if (!entryHeader) throw new Error(`Snapshot page ${seq} metadata is corrupt`);
    const bytes = await obj.arrayBuffer();
    await target.copyAccept(
      targetScope,
      importId,
      seq,
      new Response(bytes, { headers: { 'x-weft-copy-entry': entryHeader } }),
    );
  }
}

async function handleCreateSandbox(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response> {
  if (auth.kind !== 'api_key') {
    return apiError(403, 'RESOURCE_DENIED', 'Capability tokens cannot create new sandboxes');
  }
  requireScope(auth, 'sandboxes:write');
  const raw = await readJson(request, 32_768);
  const parsed = createSandboxSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid sandbox configuration');
  }
  const data = parsed.data;
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);

  if (data.fromSandboxId) {
    requireScope(auth, 'sandboxes:read');
    const source = await environment.sandboxGet(envScope, data.fromSandboxId);
    if (!source) {
      return apiError(404, 'SANDBOX_NOT_FOUND', `Source sandbox ${data.fromSandboxId} not found`);
    }
    requireEndUserMatch(auth, source.endUserId);
  }

  if (data.snapshotId) {
    requireScope(auth, 'sandboxes:read');
    if (!env.PLUGIN_ARTIFACTS) {
      return apiError(501, 'SNAPSHOT_UNAVAILABLE', 'This deployment has no R2 bucket configured for sandbox snapshots');
    }
    const snapshot = await environment.sandboxSnapshotGet(envScope, data.snapshotId);
    if (!snapshot) {
      return apiError(404, 'SNAPSHOT_NOT_FOUND', `Snapshot ${data.snapshotId} not found`);
    }
    requireEndUserMatch(auth, snapshot.endUserId);
  }

  const sandboxId = data.id ?? generateSandboxId();
  const now = new Date();
  const expiresAtMs = data.ttlSeconds !== undefined ? now.getTime() + data.ttlSeconds * 1000 : undefined;
  const record: SandboxRecord = {
    id: sandboxId,
    environmentId: auth.environmentId,
    ...(auth.endUserId ? { endUserId: auth.endUserId } : {}),
    backend: data.backend,
    containerInstance: data.containerInstance,
    status: 'ready',
    createdAt: now.toISOString(),
    ...(expiresAtMs !== undefined ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
    ...(data.snapshotId ? { sourceSnapshotId: data.snapshotId } : {}),
    ...(data.fromSandboxId ? { sourceSandboxId: data.fromSandboxId } : {}),
    ...(data.metadata ? { metadata: data.metadata } : {}),
  };

  const registered = await environment.sandboxCreate(envScope, record);
  if (!registered.ok) {
    return apiError(registered.status, registered.code, registered.error);
  }

  const scope = sandboxScope(auth, sandboxId);
  const workspace = env.WORKSPACES.getByName(workspaceAddress(scope));
  try {
    // Initialize the workspace volume and register it with EnvironmentDO lifecycle tracking.
    const stat = await workspace.call(scope, { type: 'stat', path: ROOT });
    if (!stat.ok) {
      throw new Error(`Failed to initialize sandbox volume (${stat.status})`);
    }
    if (expiresAtMs !== undefined) {
      await workspace.setSandboxExpiry(scope, expiresAtMs);
    }
    if (auth.endUserId) {
      await workspace.setSandboxEndUser(scope, auth.endUserId);
    }
    if (data.fromSandboxId) {
      await cloneLiveSandbox(env, auth, data.fromSandboxId, sandboxId);
    } else if (data.snapshotId) {
      await restoreFromSnapshot(env, auth, data.snapshotId, sandboxId);
    }
  } catch (error) {
    await workspace.destroySandbox(scope).catch(() => {});
    await environment.sandboxMarkDeleted(envScope, sandboxId).catch(() => {});
    const message = error instanceof Error ? error.message : 'Failed to initialize sandbox';
    return apiError(500, 'SANDBOX_INIT_FAILED', message);
  }

  return apiJson({ sandbox: registered.sandbox }, 201);
}

async function handleExec(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  sandbox: SandboxRecord,
): Promise<Response> {
  requireScope(auth, 'sandboxes:exec');
  const raw = await readJson(request, 65_536);
  const parsed = execSandboxSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid exec request');
  }
  const input = parsed.data;
  const execId = input.id ?? crypto.randomUUID();
  const effectiveBackend = input.backend ?? (sandbox.backend === 'container' ? 'container' : 'worker');
  if (sandbox.backend === 'worker' && effectiveBackend === 'container') {
    return apiError(403, 'BACKEND_FORBIDDEN', 'This sandbox is restricted to the worker backend');
  }
  const scope = sandboxScope(auth, sandbox.id);
  const workspace = env.WORKSPACES.getByName(workspaceAddress(scope));
  const startedAt = Date.now();
  const execRes = await workspace.exec(scope, {
    id: execId,
    command: input.command,
    cwd: input.cwd,
    timeoutMs: input.timeoutMs,
    ...(input.env ? { env: input.env } : {}),
    ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
    sandbox: { mode: input.sandboxMode, root: input.root },
    ...(effectiveBackend === 'container' ? { container: { instance: sandbox.containerInstance } } : {}),
  });

  if (!execRes.ok) {
    const err = await execRes.json().catch(() => ({ error: 'Execution failed', code: 'EXEC_FAILED' })) as { error?: string; code?: string };
    return apiError(execRes.status, err.code ?? 'EXEC_FAILED', err.error ?? 'Execution failed');
  }

  const wantsStream = input.stream || (request.headers.get('accept')?.split(',').some(t => t.trim().split(';')[0] === 'text/event-stream') ?? false);
  if (wantsStream) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = execRes.body?.getReader();
    const sse = new ReadableStream<Uint8Array>({
      async start(controller) {
        let buffer = '';
        controller.enqueue(encoder.encode(`event: started\ndata: ${JSON.stringify({ execId, sandboxId: sandbox.id, backend: effectiveBackend })}\n\n`));
        if (!reader) {
          controller.close();
          return;
        }
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            for (;;) {
              const nl = buffer.indexOf('\n');
              if (nl < 0) break;
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const frame = JSON.parse(line) as { type: string; data?: string; code?: number };
              controller.enqueue(encoder.encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`));
            }
          }
          buffer += decoder.decode();
          if (buffer.trim()) {
            const frame = JSON.parse(buffer.trim()) as { type: string; data?: string; code?: number };
            controller.enqueue(encoder.encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`));
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        } finally {
          reader.releaseLock();
        }
      },
      cancel: () => {
        void reader?.cancel().catch(() => {});
        void workspace.killExec(scope, execId).catch(() => {});
      },
    });
    return new Response(sse, {
      headers: {
        ...API_HEADERS,
        'content-type': 'text/event-stream; charset=utf-8',
        'x-weft-exec-id': execId,
      },
    });
  }

  // Aggregated JSON response
  const rawText = await execRes.text();
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  let truncated = false;
  for (const line of rawText.split('\n')) {
    if (!line.trim()) continue;
    let frame: { type?: string; data?: unknown; code?: unknown };
    try { frame = JSON.parse(line) as { type?: string; data?: unknown; code?: unknown }; }
    catch { continue; }
    if (frame.type === 'stdout' && typeof frame.data === 'string') {
      if (stdout.length + stderr.length + frame.data.length <= MAX_AGGREGATED_EXEC_BYTES) {
        stdout += frame.data;
      } else {
        const remaining = Math.max(0, MAX_AGGREGATED_EXEC_BYTES - stdout.length - stderr.length);
        if (remaining > 0) stdout += frame.data.slice(0, remaining);
        truncated = true;
      }
    } else if (frame.type === 'stderr' && typeof frame.data === 'string') {
      if (stdout.length + stderr.length + frame.data.length <= MAX_AGGREGATED_EXEC_BYTES) {
        stderr += frame.data;
      } else {
        const remaining = Math.max(0, MAX_AGGREGATED_EXEC_BYTES - stdout.length - stderr.length);
        if (remaining > 0) stderr += frame.data.slice(0, remaining);
        truncated = true;
      }
    } else if (frame.type === 'exit' && typeof frame.code === 'number') {
      exitCode = frame.code;
    }
  }
  return apiJson({
    execId,
    sandboxId: sandbox.id,
    backend: effectiveBackend,
    exitCode: exitCode ?? 0,
    stdout,
    stderr,
    truncated,
    durationMs: Date.now() - startedAt,
  });
}

async function handleEval(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  sandbox: SandboxRecord,
  taskId?: string,
): Promise<Response> {
  requireScope(auth, 'sandboxes:exec');
  const scope = sandboxScope(auth, sandbox.id);
  const workspace = env.WORKSPACES.getByName(workspaceAddress(scope));
  const owner = `${EVAL_OWNER_PREFIX}${sandbox.id}`.slice(0, 80);

  if (taskId) {
    if (!z.uuid().safeParse(taskId).success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid eval task id');
    }
    if (request.method === 'GET') {
      const res = await workspace.javascript(scope, owner, { operation: 'status', id: taskId });
      if (!res.ok) return apiError(res.status, 'EVAL_FAILED', await res.text());
      return apiJson(await res.json());
    }
    if (request.method === 'DELETE') {
      const res = await workspace.javascript(scope, owner, { operation: 'cancel', id: taskId });
      if (!res.ok) return apiError(res.status, 'EVAL_FAILED', await res.text());
      return apiJson(await res.json());
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, DELETE' });
  }

  if (request.method !== 'POST') {
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
  }
  const raw = await readJson(request, 300_000);
  const parsed = evalSandboxSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid eval request');
  }
  const data = parsed.data;
  const startRes = await workspace.javascript(scope, owner, {
    operation: 'start',
    source: data.code,
    ...(data.input !== undefined ? { input: data.input } : {}),
    cwd: data.cwd,
    root: data.root,
    writable: data.writable,
    timeoutMs: data.timeoutMs,
  });
  if (!startRes.ok) {
    return apiError(startRes.status, 'EVAL_FAILED', await startRes.text());
  }
  let status = await startRes.json() as JavaScriptStatus;
  const deadline = Date.now() + Math.min(data.timeoutMs, 15_000);
  while (status.status === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 40));
    const pollRes = await workspace.javascript(scope, owner, { operation: 'status', id: status.id });
    if (!pollRes.ok) break;
    status = await pollRes.json() as JavaScriptStatus;
  }
  return apiJson(status, status.status === 'running' ? 202 : 200);
}

async function handleFiles(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  sandbox: SandboxRecord,
): Promise<Response> {
  const url = new URL(request.url);
  const scope = sandboxScope(auth, sandbox.id);
  const workspace = env.WORKSPACES.getByName(workspaceAddress(scope));

  if (request.method === 'GET') {
    requireScope(auth, 'sandboxes:read');
    const path = url.searchParams.get('path') ?? ROOT;
    const format = url.searchParams.get('format');
    const statRes = await workspace.call(scope, { type: 'stat', path });
    if (!statRes.ok) return normalizeWorkspaceError(statRes);
    const { value } = await statRes.json() as { value: FileInfo | null };
    if (!value) return apiError(404, 'FS_NOT_FOUND', `Path not found: ${path}`);
    if (format === 'raw') {
      if (value.type !== 'file') return apiError(400, 'FS_IS_DIRECTORY', 'Cannot read directory as raw bytes');
      if (value.size > MAX_BINARY_FILE_BYTES) return apiError(413, 'FS_TOO_LARGE', 'File exceeds binary read limit');
      const bytesRes = await workspace.call(scope, { type: 'bytes', path, offset: 0, length: value.size });
      if (!bytesRes.ok) return normalizeWorkspaceError(bytesRes);
      return new Response(bytesRes.body, {
        status: 200,
        headers: {
          ...API_HEADERS,
          'content-type': 'application/octet-stream',
          'x-weft-file-version': value.version,
        },
      });
    }
    const opRes = await workspace.call(scope, { type: value.type === 'directory' ? 'list' : 'read', path });
    if (!opRes.ok) return normalizeWorkspaceError(opRes);
    return apiJson(await opRes.json());
  }

  if (request.method === 'PUT') {
    requireScope(auth, 'sandboxes:write');
    const raw = await readJson(request, 2 * 1024 * 1024);
    const parsed = writeFileBodySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid file write body');
    }
    let operation: WorkspaceOperation;
    if (parsed.data.type === 'directory') {
      operation = { type: 'mkdir', path: parsed.data.path };
    } else {
      operation = {
        type: 'write',
        path: parsed.data.path,
        content: parsed.data.content,
        ...(parsed.data.expectedVersion === undefined
          ? {}
          : parsed.data.expectedVersion === null
            ? { expected: { kind: 'createIfAbsent' as const } }
            : { expected: { kind: 'replaceIfVersion' as const, version: parsed.data.expectedVersion } }),
      };
    }
    const res = await workspace.call(scope, operation);
    if (!res.ok) return normalizeWorkspaceError(res);
    return apiJson(await res.json());
  }

  if (request.method === 'PATCH') {
    requireScope(auth, 'sandboxes:write');
    const raw = await readJson(request, 2 * 1024 * 1024);
    const parsed = patchFileBodySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid file patch body');
    }
    let operation: WorkspaceOperation;
    if ('oldString' in parsed.data) {
      operation = {
        type: 'edit',
        path: parsed.data.path,
        oldString: parsed.data.oldString,
        newString: parsed.data.newString,
        replaceAll: parsed.data.replaceAll,
        ...(parsed.data.expectedVersion ? { expectedVersion: parsed.data.expectedVersion } : {}),
      };
    } else if ('destination' in parsed.data) {
      operation = {
        type: 'move',
        path: parsed.data.path,
        destination: parsed.data.destination,
        ...(parsed.data.expectedVersion ? { expectedVersion: parsed.data.expectedVersion } : {}),
      };
    } else {
      operation = {
        type: 'patch',
        path: parsed.data.path,
        hunks: parsed.data.hunks,
        ...(parsed.data.expectedVersion ? { expectedVersion: parsed.data.expectedVersion } : {}),
      };
    }
    const res = await workspace.call(scope, operation);
    if (!res.ok) return normalizeWorkspaceError(res);
    return apiJson(await res.json());
  }

  if (request.method === 'DELETE') {
    requireScope(auth, 'sandboxes:write');
    const path = url.searchParams.get('path');
    if (!path) return apiError(400, 'INVALID_REQUEST', 'Query parameter path is required');
    const expectedVersion = url.searchParams.get('expectedVersion') ?? undefined;
    const res = await workspace.call(scope, {
      type: 'delete',
      path,
      ...(expectedVersion ? { expectedVersion } : {}),
    });
    if (!res.ok) return normalizeWorkspaceError(res);
    return apiJson(await res.json());
  }

  return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PUT, PATCH, DELETE' });
}

async function normalizeWorkspaceError(response: Response): Promise<Response> {
  const payload = await response.json().catch(() => ({})) as { error?: string; code?: string };
  return apiError(response.status, payload.code ?? 'FS_ERROR', payload.error ?? 'Workspace operation failed');
}

async function handleCreateSnapshot(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  sandbox: SandboxRecord,
): Promise<Response> {
  requireScope(auth, 'sandboxes:snapshot');
  const bucket = env.PLUGIN_ARTIFACTS;
  if (!bucket) {
    return apiError(501, 'SNAPSHOT_UNAVAILABLE', 'This deployment has no R2 bucket configured for sandbox snapshots');
  }
  const hasBody = (request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json');
  const raw = hasBody ? await readJson(request, 16_384) : {};
  const parsed = createSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid snapshot request');
  }

  const snapshotId = parsed.data.id ?? generateSnapshotId();
  const scope = sandboxScope(auth, sandbox.id);
  const workspace = env.WORKSPACES.getByName(workspaceAddress(scope));
  const captureRes = await workspace.copySnapshot(scope, snapshotId, 'capture');
  if (!captureRes.ok) {
    return apiError(500, 'SNAPSHOT_FAILED', 'Failed to capture sandbox snapshot');
  }
  const { count } = await captureRes.json() as { count: number };
  const prefix = snapshotR2Prefix(auth, snapshotId);
  let totalBytes = 0;
  try {
    for (let seq = 0; seq < count; seq++) {
      const page = await workspace.copySnapshot(scope, snapshotId, 'page', seq);
      if (!page.ok) throw new Error(`Failed reading snapshot page ${seq}`);
      const entryHeader = page.headers.get('x-weft-copy-entry');
      if (!entryHeader) throw new Error(`Missing snapshot page ${seq} metadata`);
      const bytes = await page.arrayBuffer();
      totalBytes += bytes.byteLength;
      await bucket.put(`${prefix}pages/${seq}`, bytes, {
        customMetadata: { entry: entryHeader },
      });
    }
    const createdAt = new Date().toISOString();
    const manifest: SnapshotManifest = {
      version: 1,
      id: snapshotId,
      sourceSandboxId: sandbox.id,
      entryCount: count,
      totalBytes,
      createdAt,
    };
    await bucket.put(`${prefix}manifest.json`, JSON.stringify(manifest), {
      httpMetadata: { contentType: 'application/json' },
    });

    const record: SandboxSnapshotRecord = {
      id: snapshotId,
      environmentId: auth.environmentId,
      sourceSandboxId: sandbox.id,
      ...(sandbox.endUserId ? { endUserId: sandbox.endUserId } : {}),
      entryCount: count,
      totalBytes,
      createdAt,
      ...(parsed.data.metadata ? { metadata: parsed.data.metadata } : {}),
    };
    const envScope = controlScope(auth.tenantId, auth.environmentId);
    await controlFor(env, envScope).sandboxSnapshotPut(envScope, record);
    return apiJson({ snapshot: record }, 201);
  } finally {
    await workspace.copySnapshot(scope, snapshotId, 'release').catch(() => {});
  }
}

async function handlePtyUpgrade(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  sandbox: SandboxRecord,
): Promise<Response> {
  requireScope(auth, 'sandboxes:exec');
  if (sandbox.backend === 'worker') {
    return apiError(403, 'BACKEND_FORBIDDEN', 'Interactive container PTY is disabled on worker-only sandboxes');
  }
  if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
    return apiError(426, 'UPGRADE_REQUIRED', 'WebSocket upgrade is required for PTY connections');
  }
  const scope = sandboxScope(auth, sandbox.id);
  const workspace = env.WORKSPACES.getByName(workspaceAddress(scope));
  const headers = new Headers(request.headers);
  headers.set('x-weft-workspace', JSON.stringify(scope));
  headers.set('x-weft-container-instance', sandbox.containerInstance);
  return workspace.fetch(new Request(`https://workspace.internal${PROCESS_PATH}`, {
    method: 'GET',
    headers,
  }));
}

export async function handleSandboxesApiRequest(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === '/api/v1/sandboxes') {
    if (request.method === 'POST') return handleCreateSandbox(request, env, auth);
    if (request.method === 'GET') {
      requireScope(auth, 'sandboxes:read');
      const envScope = controlScope(auth.tenantId, auth.environmentId);
      let sandboxes: SandboxRecord[] = await controlFor(env, envScope).sandboxList(envScope, auth.endUserId);
      if (auth.kind === 'capability' && auth.resource?.kind === 'sandbox') {
        sandboxes = sandboxes.filter(item => item.id === auth.resource!.id);
      }
      return apiJson({ sandboxes });
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, POST' });
  }

  if (pathname === '/api/v1/sandboxes/snapshots') {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'sandboxes:read');
    const envScope = controlScope(auth.tenantId, auth.environmentId);
    const snapshots = await controlFor(env, envScope).sandboxSnapshotList(envScope, auth.endUserId);
    return apiJson({ snapshots });
  }

  const match = /^\/api\/v1\/sandboxes\/([^/]+)(?:\/(exec|eval|files|search|snapshots|pty)(?:\/([^/]+))?)?$/.exec(pathname);
  if (!match) return undefined;

  const sandboxId = match[1]!;
  const subresource = match[2];
  const itemId = match[3];
  const loaded = await loadOwnedSandbox(env, auth, sandboxId);
  if (loaded instanceof Response) return loaded;
  const sandbox = loaded;

  if (!subresource) {
    if (request.method === 'GET') {
      requireScope(auth, 'sandboxes:read');
      const scope = sandboxScope(auth, sandbox.id);
      const container = await env.WORKSPACES.getByName(workspaceAddress(scope)).containerState(scope);
      return apiJson({ sandbox, container });
    }
    if (request.method === 'DELETE') {
      requireScope(auth, 'sandboxes:write');
      const scope = sandboxScope(auth, sandbox.id);
      const envScope = controlScope(auth.tenantId, auth.environmentId);
      await env.WORKSPACES.getByName(workspaceAddress(scope)).destroySandbox(scope);
      await controlFor(env, envScope).sandboxMarkDeleted(envScope, sandbox.id);
      return apiJson({ id: sandbox.id, deleted: true });
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, DELETE' });
  }

  if (subresource === 'exec') {
    if (!itemId && request.method === 'POST') return handleExec(request, env, auth, sandbox);
    if (itemId && request.method === 'DELETE') {
      requireScope(auth, 'sandboxes:exec');
      const scope = sandboxScope(auth, sandbox.id);
      await env.WORKSPACES.getByName(workspaceAddress(scope)).killExec(scope, itemId);
      return apiJson({ execId: itemId, killed: true });
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: itemId ? 'DELETE' : 'POST' });
  }

  if (subresource === 'eval') {
    return handleEval(request, env, auth, sandbox, itemId);
  }

  if (subresource === 'files' && !itemId) {
    return handleFiles(request, env, auth, sandbox);
  }

  if (subresource === 'search' && !itemId) {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'sandboxes:read');
    const query = url.searchParams.get('query');
    if (!query || query.length > 1000) {
      return apiError(400, 'INVALID_REQUEST', 'Query parameter "query" (1..1000 chars) is required');
    }
    let path: string;
    try { path = workspacePath(url.searchParams.get('path') ?? ROOT); }
    catch (error) { return apiError(400, 'INVALID_REQUEST', error instanceof Error ? error.message : 'Invalid path'); }
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return apiError(400, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
    }
    const scope = sandboxScope(auth, sandbox.id);
    const res = await env.WORKSPACES.getByName(workspaceAddress(scope)).call(scope, { type: 'search', path, query, limit });
    if (!res.ok) return normalizeWorkspaceError(res);
    return apiJson(await res.json());
  }

  if (subresource === 'snapshots' && !itemId) {
    if (request.method === 'POST') return handleCreateSnapshot(request, env, auth, sandbox);
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
  }

  if (subresource === 'pty' && !itemId) {
    return handlePtyUpgrade(request, env, auth, sandbox);
  }

  return apiError(404, 'NOT_FOUND', 'Sandbox route not found');
}
