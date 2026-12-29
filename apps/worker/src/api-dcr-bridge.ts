import { z } from 'zod';
import {
  requireScope,
  sha256Hex,
  type ApiAuthContext,
} from '../../../packages/api-auth/src/index.ts';
import { id as resourceIdSchema } from '../../../packages/control-plane/src/contracts.ts';
import { controlFor, controlScope } from '../../../packages/control-plane/src/object.ts';
import {
  assertValidCallbackUrl,
  decryptDcrBridgePayload,
  generateRunId,
  isDcrBridgeEncryptedEnvelope,
  verifyDcrBridgeSignature,
  type DcrBridgeKeySlot,
  type DcrBridgeRunCallback,
  type DcrBridgeStoredConfig,
  type RuntimeRunRecord,
  type RuntimeSessionRecord,
} from '../../../packages/runtime-protocol/src/index.ts';
import { sessionAddress, type SessionScope } from '../../../packages/tenant/src/index.ts';
import { readJson } from './http.ts';
import type { Env } from './index.ts';

const API_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const MAX_BRIDGE_BODY_BYTES = 128 * 1024;
const idRegex = /^[a-zA-Z0-9_.:-]{1,128}$/;

export const dcrBridgeIngressPath = /^\/api\/v1\/bridges\/dcr\/([a-zA-Z0-9_-]{1,80})\/([a-zA-Z0-9_-]{1,80})$/;

function apiJson(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: API_HEADERS });
}

function apiError(status: number, code: string, message: string): Response {
  return apiJson({ error: { code, message } }, status);
}

const putDcrBridgeSchema = z.object({
  enabled: z.boolean().default(false),
  bridgeId: z.string().regex(idRegex),
  dcrOrigin: z.string().url().max(512),
  webhookPath: z.string().regex(/^\/hooks\/bridges\/[a-zA-Z0-9_.:-]{1,128}$/).optional(),
  currentKid: z.string().regex(idRegex),
  secret: z.string().min(8).max(512).optional(),
  previousKid: z.string().regex(idRegex).nullable().optional(),
  previousSecret: z.string().min(8).max(512).nullable().optional(),
  encryptPayload: z.boolean().default(false),
  defaultAgentId: z.string().regex(idRegex).nullable().optional(),
  defaultSandboxId: z.string().regex(idRegex).nullable().optional(),
  progressIntervalMs: z.number().int().min(500).max(60_000).default(2_500),
  maxSkewSec: z.number().int().min(30).max(900).default(300),
}).strict();

const patchDcrBridgeSchema = z.object({
  enabled: z.boolean().optional(),
  bridgeId: z.string().regex(idRegex).optional(),
  dcrOrigin: z.string().url().max(512).optional(),
  webhookPath: z.string().regex(/^\/hooks\/bridges\/[a-zA-Z0-9_.:-]{1,128}$/).optional(),
  currentKid: z.string().regex(idRegex).optional(),
  secret: z.string().min(8).max(512).optional(),
  previousKid: z.string().regex(idRegex).nullable().optional(),
  previousSecret: z.string().min(8).max(512).nullable().optional(),
  encryptPayload: z.boolean().optional(),
  defaultAgentId: z.string().regex(idRegex).nullable().optional(),
  defaultSandboxId: z.string().regex(idRegex).nullable().optional(),
  progressIntervalMs: z.number().int().min(500).max(60_000).optional(),
  maxSkewSec: z.number().int().min(30).max(900).optional(),
}).strict();

function normalizeOrigin(raw: string): string {
  const url = assertValidCallbackUrl(raw);
  return url.origin;
}

function buildIngressPath(tenantId: string, environmentId: string): string {
  return `/api/v1/bridges/dcr/${encodeURIComponent(tenantId)}/${encodeURIComponent(environmentId)}`;
}

/**
 * Per-environment opt-in configuration API:
 * GET/PUT/PATCH/DELETE /api/v1/integrations/dcr-bridge
 */
export async function handleDcrBridgeConfigRequest(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname;
  if (pathname !== '/api/v1/integrations/dcr-bridge') return undefined;

  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);
  const ingressPath = buildIngressPath(auth.tenantId, auth.environmentId);

  if (request.method === 'GET') {
    requireScope(auth, 'config:read');
    const config = await environment.dcrBridgeConfigGet(envScope);
    return apiJson({
      configured: config !== null,
      enabled: config?.enabled ?? false,
      config,
      ingressPath,
    });
  }

  if (request.method === 'DELETE') {
    requireScope(auth, 'config:write');
    const deleted = await environment.dcrBridgeConfigDelete(envScope);
    return apiJson({ deleted, enabled: false, ingressPath });
  }

  if (request.method === 'PUT' || request.method === 'PATCH') {
    requireScope(auth, 'config:write');
    const raw = await readJson(request, 16_384);
    const existing = await environment.dcrBridgeConfigInternal(envScope);

    if (request.method === 'PUT') {
      const parsed = putDcrBridgeSchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid DCR Bridge config');
      }
      const d = parsed.data;
      const secret = d.secret ?? existing?.currentSecret ?? '';
      if (!secret) {
        return apiError(400, 'SECRET_REQUIRED', 'Initial DCR Bridge configuration requires secret');
      }
      let origin: string;
      try {
        origin = normalizeOrigin(d.dcrOrigin);
      } catch (err) {
        return apiError(400, 'INVALID_DCR_ORIGIN', err instanceof Error ? err.message : 'Invalid dcrOrigin URL');
      }
      const webhookPath = d.webhookPath ?? `/hooks/bridges/${d.bridgeId}`;
      const previousKid = d.previousKid !== undefined ? d.previousKid : (existing?.previousKid ?? null);
      const previousSecret = d.previousSecret !== undefined
        ? d.previousSecret
        : (previousKid ? (existing?.previousSecret ?? null) : null);

      const stored: DcrBridgeStoredConfig = {
        enabled: d.enabled,
        bridgeId: d.bridgeId,
        dcrOrigin: origin,
        webhookPath,
        currentKid: d.currentKid,
        currentSecret: secret,
        previousKid,
        previousSecret,
        encryptPayload: d.encryptPayload,
        defaultAgentId: d.defaultAgentId !== undefined ? d.defaultAgentId : (existing?.defaultAgentId ?? null),
        defaultSandboxId: d.defaultSandboxId !== undefined ? d.defaultSandboxId : (existing?.defaultSandboxId ?? null),
        progressIntervalMs: d.progressIntervalMs,
        maxSkewSec: d.maxSkewSec,
        updatedAt: new Date().toISOString(),
      };
      const saved = await environment.dcrBridgeConfigPut(envScope, stored);
      return apiJson({ configured: true, enabled: saved.enabled, config: saved, ingressPath });
    }

    // PATCH: partial update (e.g. toggle enabled, rotate keys, update encryptPayload)
    if (!existing) {
      return apiError(404, 'NOT_CONFIGURED', 'Configure DCR Bridge via PUT before patching');
    }
    const parsed = patchDcrBridgeSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid DCR Bridge patch');
    }
    const p = parsed.data;
    let origin = existing.dcrOrigin;
    if (p.dcrOrigin !== undefined) {
      try {
        origin = normalizeOrigin(p.dcrOrigin);
      } catch (err) {
        return apiError(400, 'INVALID_DCR_ORIGIN', err instanceof Error ? err.message : 'Invalid dcrOrigin URL');
      }
    }
    const nextBridgeId = p.bridgeId ?? existing.bridgeId;
    const nextPreviousKid = p.previousKid !== undefined ? p.previousKid : existing.previousKid;
    const nextPreviousSecret = p.previousSecret !== undefined
      ? p.previousSecret
      : (nextPreviousKid === null ? null : existing.previousSecret);

    const updated: DcrBridgeStoredConfig = {
      enabled: p.enabled ?? existing.enabled,
      bridgeId: nextBridgeId,
      dcrOrigin: origin,
      webhookPath: p.webhookPath ?? (p.bridgeId ? `/hooks/bridges/${nextBridgeId}` : existing.webhookPath),
      currentKid: p.currentKid ?? existing.currentKid,
      currentSecret: p.secret ?? existing.currentSecret,
      previousKid: nextPreviousKid,
      previousSecret: nextPreviousSecret,
      encryptPayload: p.encryptPayload ?? existing.encryptPayload,
      defaultAgentId: p.defaultAgentId !== undefined ? p.defaultAgentId : existing.defaultAgentId,
      defaultSandboxId: p.defaultSandboxId !== undefined ? p.defaultSandboxId : existing.defaultSandboxId,
      progressIntervalMs: p.progressIntervalMs ?? existing.progressIntervalMs,
      maxSkewSec: p.maxSkewSec ?? existing.maxSkewSec,
      updatedAt: new Date().toISOString(),
    };
    const saved = await environment.dcrBridgeConfigPut(envScope, updated);
    return apiJson({ configured: true, enabled: saved.enabled, config: saved, ingressPath });
  }

  return apiError(405, 'METHOD_NOT_ALLOWED', 'Expected GET, PUT, PATCH, or DELETE');
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array | Response> {
  if (!request.body) return apiError(400, 'INVALID_REQUEST', 'Empty request body');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (size + chunk.value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      return apiError(413, 'PAYLOAD_TOO_LARGE', 'Bridge payload exceeds limit');
    }
    chunks.push(chunk.value);
    size += chunk.value.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function extractPromptFromInput(rawInput: unknown): string {
  if (typeof rawInput === 'string') return rawInput.trim();
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    if (typeof obj.prompt === 'string' && obj.prompt.trim()) return obj.prompt.trim();
    if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim();
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
    return JSON.stringify(obj);
  }
  return '';
}

/**
 * Signed inbound push ingress from DCR External Bridge:
 * POST /api/v1/bridges/dcr/:tenantId/:environmentId
 *
 * Strictly opt-in per environment: returns 404 unless the target environment exists
 * and has explicitly enabled DCR Bridge in its EnvironmentDO configuration.
 */
export async function handleDcrBridgeIngress(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  tenantId: string,
  environmentId: string,
): Promise<Response> {
  if (request.method !== 'POST') {
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Expected POST');
  }

  // Verify the environment is registered in D1 before touching any Durable Object.
  const registered = await env.CONFIG_DB
    .prepare('SELECT 1 FROM environments WHERE tenant_id=? AND environment_id=?')
    .bind(tenantId, environmentId)
    .first();
  if (!registered) {
    return apiError(404, 'NOT_FOUND', 'Environment not found');
  }

  const envScope = controlScope(tenantId, environmentId);
  const environment = controlFor(env, envScope);
  const config = await environment.dcrBridgeConfigInternal(envScope);
  if (!config || !config.enabled) {
    return apiError(404, 'BRIDGE_DISABLED', 'DCR Bridge is not enabled for this environment');
  }

  const rawBytes = await readBoundedBytes(request, MAX_BRIDGE_BODY_BYTES);
  if (rawBytes instanceof Response) return rawBytes;

  const keys: DcrBridgeKeySlot[] = [
    { kid: config.currentKid, secret: config.currentSecret },
    ...(config.previousKid && config.previousSecret
      ? [{ kid: config.previousKid, secret: config.previousSecret }]
      : []),
  ];

  const timestamp = request.headers.get('dcr-timestamp');
  const deliveryId = request.headers.get('idempotency-key');
  const kid = request.headers.get('dcr-key-id');
  const signature = request.headers.get('dcr-signature');
  const headerBridgeId = request.headers.get('dcr-bridge-id');

  if (headerBridgeId && headerBridgeId !== config.bridgeId) {
    return apiError(401, 'BRIDGE_MISMATCH', 'DCR-Bridge-Id does not match environment configuration');
  }

  const sigCheck = await verifyDcrBridgeSignature({
    timestamp,
    deliveryId,
    kid,
    signature,
    rawBody: rawBytes,
    keys,
    maxSkewSec: config.maxSkewSec,
  });
  if (!sigCheck.ok) {
    return apiError(401, 'INVALID_SIGNATURE', sigCheck.reason);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes));
  } catch {
    return apiError(400, 'INVALID_JSON', 'Bridge payload is not valid JSON');
  }

  if (isDcrBridgeEncryptedEnvelope(parsed)) {
    const dec = await decryptDcrBridgePayload({
      bridgeId: config.bridgeId,
      timestamp: timestamp!,
      deliveryId: deliveryId!,
      envelope: parsed,
      keys,
    });
    if (!dec.ok) {
      return apiError(400, 'DECRYPTION_FAILED', dec.reason);
    }
    try {
      parsed = JSON.parse(dec.plaintext);
    } catch {
      return apiError(400, 'INVALID_JSON', 'Decrypted payload is not valid JSON');
    }
  } else if (config.encryptPayload) {
    return apiError(400, 'ENCRYPTION_REQUIRED', 'Environment requires encrypted DCR Bridge payloads');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return apiError(400, 'INVALID_PAYLOAD', 'Expected JSON object payload');
  }
  const envelope = parsed as Record<string, unknown>;
  if (typeof envelope.bridgeId === 'string' && envelope.bridgeId !== config.bridgeId) {
    return apiError(401, 'BRIDGE_MISMATCH', 'Payload bridgeId does not match environment configuration');
  }

  const eventType = typeof envelope.eventType === 'string'
    ? envelope.eventType
    : (typeof envelope.type === 'string' ? envelope.type : '');
  const data = envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
    ? envelope.data as Record<string, unknown>
    : envelope;

  // Ignore non-invocation informational events cleanly with 202 so DCR does not retry them.
  if (eventType && eventType !== 'invocation.requested' && !data.prompt && !data.input) {
    return apiJson({ accepted: true, ignored: true, eventType }, 202);
  }

  const invocationId = typeof data.invocationId === 'string' && data.invocationId
    ? data.invocationId
    : (typeof envelope.eventId === 'string' && envelope.eventId ? envelope.eventId : deliveryId!);
  const threadId = typeof data.threadId === 'string' && data.threadId
    ? data.threadId
    : invocationId;
  const correlationId = typeof envelope.correlationId === 'string' && envelope.correlationId
    ? envelope.correlationId
    : (request.headers.get('dcr-correlation-id') ?? invocationId);

  const prompt = extractPromptFromInput(data.input ?? data.prompt ?? data);
  if (!prompt || prompt.length > 32_768) {
    return apiError(400, 'INVALID_PROMPT', 'Prompt must contain 1-32768 characters');
  }

  const requestedAgentId = typeof data.agentId === 'string' && resourceIdSchema.safeParse(data.agentId).success
    ? data.agentId
    : (config.defaultAgentId ?? await environment.nativePresetDefault(envScope));
  const sandboxId = typeof data.sandboxId === 'string' && resourceIdSchema.safeParse(data.sandboxId).success
    ? data.sandboxId
    : (config.defaultSandboxId ?? undefined);

  // Deterministically map DCR threadId to an isolated Weft session inside this environment.
  const sessionId = `ses_dcr_${(await sha256Hex(JSON.stringify([config.bridgeId, threadId]))).slice(0, 40)}`;
  let existingSession = (await environment.runtimeSessionGet(envScope, sessionId)) as RuntimeSessionRecord | undefined;
  let session: RuntimeSessionRecord;
  if (existingSession) {
    session = existingSession;
  } else {
    const nowIso = new Date().toISOString();
    const record: RuntimeSessionRecord = {
      id: sessionId,
      environmentId,
      title: `DCR: ${threadId.slice(0, 64)}`,
      agent: { id: requestedAgentId },
      ...(sandboxId ? { sandboxId } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await environment.runtimeSessionCreate(envScope, record);
    existingSession = (await environment.runtimeSessionGet(envScope, sessionId)) as RuntimeSessionRecord | undefined;
    session = existingSession ?? record;
  }

  const runId = generateRunId();
  const nowIso = new Date().toISOString();
  const candidate: RuntimeRunRecord = {
    id: runId,
    sessionId: session.id,
    environmentId,
    idempotencyKey: `dcr:${deliveryId!}`,
    status: 'running',
    input: prompt,
    ...(session.sandboxId ? { sandboxId: session.sandboxId } : {}),
    createdAt: nowIso,
  };
  const { created, run } = await environment.runtimeRunCreateOrGet(envScope, candidate);
  if (!created) {
    return apiJson({ accepted: true, deduplicated: true, invocationId, sessionId: session.id, runId: run.id }, 202);
  }

  const dcrBridge: DcrBridgeRunCallback = {
    callbackUrl: `${config.dcrOrigin}${config.webhookPath}`,
    bridgeId: config.bridgeId,
    kid: config.currentKid,
    secret: config.currentSecret,
    encryptPayload: config.encryptPayload,
    invocationId,
    correlationId,
    progressIntervalMs: config.progressIntervalMs,
  };

  const scope: SessionScope = { tenantId, environmentId, sessionId: session.id };
  const sessionDo = env.SESSIONS.getByName(sessionAddress(scope));
  await sessionDo.runtimeStartRunAsync({
    scope,
    runId: run.id,
    text: prompt,
    persona: session.persona ?? `You are the assistant for tenant ${tenantId}.`,
    ...(session.visibility ? { visibility: session.visibility } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(session.engine ? { engine: session.engine } : {}),
    ...(session.sandboxId ? { workspaceId: session.sandboxId } : {}),
    ...(session.agent ? { agent: session.agent } : {}),
    dcrBridge,
  });

  return apiJson({ accepted: true, invocationId, sessionId: session.id, runId: run.id }, 202);
}
