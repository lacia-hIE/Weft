import { z } from 'zod';
import type { Env } from './index.ts';
import { controlFor, controlScope } from '../../../packages/control-plane/src/object.ts';
import { id as resourceIdSchema, type TenantState } from '../../../packages/control-plane/src/contracts.ts';
import { sessionAddress, type SessionScope } from '../../../packages/tenant/src/index.ts';
import { workspaceAddress, workspacePath } from '../../../packages/workspace/src/protocol.ts';
import {
  requireEndUserMatch,
  requireResource,
  requireScope,
  type ApiAuthContext,
} from '../../../packages/api-auth/src/index.ts';
import {
  approveRunSchema,
  assertValidCallbackUrl,
  createRunSchema,
  createSessionSchema,
  generateRunId,
  generateSessionId,
  replyRunSchema,
  resumeRunSchema,
  type EventProtocol,
  type PendingInterrupt,
  type RuntimeEvent,
  type RuntimeRunRecord,
  type RuntimeSessionRecord,
} from '../../../packages/runtime-protocol/src/index.ts';
import { readJson } from './http.ts';

const API_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const publishAgentBodySchema = z.object({
  spec: z.unknown(),
  expectedRevision: z.number().int().nonnegative(),
}).strict();

function apiJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: extraHeaders ? { ...API_HEADERS, ...extraHeaders } : API_HEADERS,
  });
}

function apiError(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return apiJson({ error: { code, message } }, status, extraHeaders);
}

function sessionScopeOf(auth: ApiAuthContext, sessionId: string): SessionScope {
  return {
    tenantId: auth.tenantId,
    environmentId: auth.environmentId,
    sessionId,
  };
}

async function loadOwnedSession(
  env: Env,
  auth: ApiAuthContext,
  sessionId: string,
): Promise<RuntimeSessionRecord | Response> {
  if (!resourceIdSchema.safeParse(sessionId).success) {
    return apiError(400, 'INVALID_SESSION_ID', 'Invalid session id');
  }
  requireResource(auth, 'session', sessionId);
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const session = await controlFor(env, envScope).runtimeSessionGet(envScope, sessionId);
  if (!session) {
    return apiError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
  }
  requireEndUserMatch(auth, session.endUserId);
  return session;
}

async function loadOwnedRun(
  env: Env,
  auth: ApiAuthContext,
  runId: string,
): Promise<RuntimeRunRecord | Response> {
  if (!resourceIdSchema.safeParse(runId).success) {
    return apiError(400, 'INVALID_RUN_ID', 'Invalid run id');
  }
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const run = await controlFor(env, envScope).runtimeRunGet(envScope, runId);
  if (!run) {
    return apiError(404, 'RUN_NOT_FOUND', `Run ${runId} not found`);
  }
  requireResource(auth, 'session', run.sessionId);
  requireEndUserMatch(auth, run.endUserId);
  return run;
}

async function handleAgentsEndpoint(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  agentId?: string,
): Promise<Response> {
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);

  if (!agentId && request.method === 'GET') {
    requireScope(auth, 'agents:read');
    const state = (await environment.state(envScope)) as unknown as TenantState;
    return apiJson({ agents: state.agents });
  }

  if (agentId && request.method === 'GET') {
    requireScope(auth, 'agents:read');
    if (!resourceIdSchema.safeParse(agentId).success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid agent id');
    }
    const revParam = new URL(request.url).searchParams.get('revision');
    const revision = revParam === null ? undefined : Number(revParam);
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid agent revision');
    }
    const agent = await environment.agent(envScope, agentId, revision);
    if (!agent) return apiError(404, 'AGENT_NOT_FOUND', `Agent ${agentId} not found`);
    return apiJson({ agent });
  }

  if (!agentId && request.method === 'POST') {
    requireScope(auth, 'agents:write');
    const raw = await readJson(request, 65_536);
    const parsed = publishAgentBodySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', 'Expected { spec, expectedRevision }');
    }
    const res = await environment.publishAgent(envScope, parsed.data.spec, parsed.data.expectedRevision);
    if (!res.ok) {
      const payload = await res.json().catch(() => ({})) as { error?: string };
      return apiError(res.status, res.status === 409 ? 'AGENT_CONFLICT' : 'INVALID_AGENT_SPEC', payload.error ?? 'Failed to publish agent');
    }
    return apiJson({ agent: await res.json() }, 201);
  }

  return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: agentId ? 'GET' : 'GET, POST' });
}

async function handleCreateSession(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response> {
  if (auth.kind !== 'api_key') {
    return apiError(403, 'RESOURCE_DENIED', 'Capability tokens cannot create new sessions');
  }
  requireScope(auth, 'sessions:write');
  const raw = await readJson(request, 32_768);
  const parsed = createSessionSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid session configuration');
  }
  const data = parsed.data;
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);

  let normalizedCwd: string | undefined;
  if (data.cwd !== undefined) {
    try {
      normalizedCwd = workspacePath(data.cwd);
    } catch {
      return apiError(400, 'INVALID_REQUEST', 'cwd must be a valid path inside /workspace');
    }
  }

  const isWorkbench = data.visibility === 'workbench';
  if (isWorkbench) {
    if (data.engine?.type === 'acp') {
      return apiError(400, 'INVALID_REQUEST', 'Workbench visibility currently supports the built-in DSH engine only');
    }
    if (data.sandboxId && data.sandboxId !== 'default') {
      return apiError(400, 'INVALID_REQUEST', 'Workbench sessions must use the default workspace volume');
    }
  }

  if (data.sandboxId && data.sandboxId !== 'default') {
    const sandbox = await environment.sandboxGet(envScope, data.sandboxId);
    if (!sandbox) {
      return apiError(404, 'SANDBOX_NOT_FOUND', `Sandbox ${data.sandboxId} not found`);
    }
    requireEndUserMatch(auth, sandbox.endUserId);
  }
  if (data.agent) {
    const agent = await environment.agent(envScope, data.agent.id, data.agent.revision);
    if (!agent) {
      return apiError(404, 'AGENT_NOT_FOUND', `Agent ${data.agent.id} not found`);
    }
  }

  const sessionId = data.id ?? generateSessionId();
  let effectiveCwd = normalizedCwd;
  if (isWorkbench) {
    const wsScope = {
      tenantId: auth.tenantId,
      environmentId: auth.environmentId,
      workspaceId: 'default',
    };
    if (effectiveCwd && effectiveCwd !== '/workspace') {
      const wsStub = env.WORKSPACES.getByName(workspaceAddress(wsScope));
      const mk = await wsStub.call(wsScope, { type: 'mkdir', path: effectiveCwd });
      if (!mk.ok) {
        const err = (await mk.json().catch(() => ({}))) as { error?: string };
        return apiError(400, 'INVALID_REQUEST', err.error ?? `Cannot prepare workspace directory ${effectiveCwd}`);
      }
    }
    const nativeWs = await environment.nativeResolveWorkspace(envScope, undefined, effectiveCwd);
    effectiveCwd = nativeWs.path;
    const scope = sessionScopeOf(auth, sessionId);
    const sessionDo = env.SESSIONS.getByName(sessionAddress(scope));
    const binding = data.agent
      ? { id: data.agent.id, ...(data.agent.revision !== undefined ? { revision: data.agent.revision } : {}) }
      : undefined;
    const createdNative = await sessionDo.nativeCreate(scope, binding, 'default', nativeWs.path);
    if (!createdNative) {
      return apiError(409, 'SESSION_EXISTS', `Session ${sessionId} already exists`);
    }
    if (data.title) {
      await sessionDo.nativeRename(scope, data.title);
    }
    await environment.nativeAttachWorkspace(envScope, nativeWs.workspaceId, sessionId);
  }

  const nowIso = new Date().toISOString();
  const record: RuntimeSessionRecord = {
    id: sessionId,
    environmentId: auth.environmentId,
    ...(auth.endUserId ? { endUserId: auth.endUserId } : {}),
    ...(data.title ? { title: data.title } : {}),
    ...(data.agent
      ? { agent: { id: data.agent.id, ...(data.agent.revision !== undefined ? { revision: data.agent.revision } : {}) } }
      : {}),
    ...(isWorkbench ? { sandboxId: 'default' } : data.sandboxId ? { sandboxId: data.sandboxId } : {}),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    visibility: data.visibility,
    ...(data.persona ? { persona: data.persona } : {}),
    ...(data.engine ? { engine: data.engine } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    ...(data.metadata ? { metadata: data.metadata } : {}),
  };
  const created = await environment.runtimeSessionCreate(envScope, record);
  if (!created.ok) {
    return apiError(created.status, created.code, created.error);
  }
  return apiJson({ session: created.session }, 201);
}

async function handleCreateRun(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  auth: ApiAuthContext,
  session: RuntimeSessionRecord,
): Promise<Response> {
  requireScope(auth, 'sessions:run');
  const raw = await readJson(request, 65_536);
  const parsed = createRunSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid run request');
  }
  const data = parsed.data;
  if (data.callbackUrl) {
    try { assertValidCallbackUrl(data.callbackUrl); }
    catch { return apiError(400, 'INVALID_CALLBACK_URL', 'callbackUrl must be a public HTTPS URL on port 443'); }
  }

  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);
  const effectiveSandboxId = data.sandboxId ?? session.sandboxId;
  if (effectiveSandboxId && effectiveSandboxId !== 'default') {
    const sandbox = await environment.sandboxGet(envScope, effectiveSandboxId);
    if (!sandbox) {
      return apiError(404, 'SANDBOX_NOT_FOUND', `Sandbox ${effectiveSandboxId} not found`);
    }
    requireEndUserMatch(auth, sandbox.endUserId);
  }

  const runId = generateRunId();
  const nowIso = new Date().toISOString();
  const candidate: RuntimeRunRecord = {
    id: runId,
    sessionId: session.id,
    environmentId: auth.environmentId,
    ...(auth.endUserId ? { endUserId: auth.endUserId } : session.endUserId ? { endUserId: session.endUserId } : {}),
    ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
    status: 'running',
    input: data.input,
    ...(effectiveSandboxId ? { sandboxId: effectiveSandboxId } : {}),
    ...(data.callbackUrl ? { callbackUrl: data.callbackUrl } : {}),
    createdAt: nowIso,
  };

  const { created, run } = await environment.runtimeRunCreateOrGet(envScope, candidate);
  if (!created) {
    // Idempotent replay: return the existing run without executing a duplicate turn.
    return apiJson({ run, deduplicated: true }, 200, { 'x-weft-run-id': run.id });
  }

  const scope = sessionScopeOf(auth, session.id);
  const sessionDo = env.SESSIONS.getByName(sessionAddress(scope));
  const effectiveAgent = data.agent ?? session.agent;
  const effectivePersona = data.persona ?? session.persona ?? `You are the assistant for tenant ${auth.tenantId}.`;
  const url = new URL(request.url);
  const queryProtocol = url.searchParams.get('protocol');
  const acceptTypes = (request.headers.get('accept') ?? '').split(',').map(t => t.trim().split(';')[0]);
  const protocol: EventProtocol = queryProtocol === 'ag-ui'
    || data.protocol === 'ag-ui'
    || acceptTypes.includes('application/vnd.ag-ui+event-stream')
    ? 'ag-ui'
    : 'weft-v1';
  const wantsStream = data.stream
    || acceptTypes.includes('text/event-stream')
    || acceptTypes.includes('application/vnd.ag-ui+event-stream');

  if (wantsStream) {
    const stop = () => { ctx.waitUntil(sessionDo.cancel(scope, run.id).then(() => {})); };
    request.signal.addEventListener('abort', stop, { once: true });
    const response = await sessionDo.fetch(new Request('https://session.internal/runtime-run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scope,
        runId: run.id,
        text: data.input,
        persona: effectivePersona,
        protocol,
        ...(session.visibility ? { visibility: session.visibility } : {}),
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.engine ? { engine: session.engine } : {}),
        ...(effectiveSandboxId ? { workspaceId: effectiveSandboxId } : {}),
        ...(effectiveAgent ? { agent: effectiveAgent } : {}),
        ...(data.model ? { model: data.model } : {}),
        ...(data.callbackUrl ? { callbackUrl: data.callbackUrl } : {}),
      }),
    }));
    if (request.signal.aborted) stop();
    return response;
  }

  await sessionDo.runtimeStartRunAsync({
    scope,
    runId: run.id,
    text: data.input,
    persona: effectivePersona,
    ...(session.visibility ? { visibility: session.visibility } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(session.engine ? { engine: session.engine } : {}),
    ...(effectiveSandboxId ? { workspaceId: effectiveSandboxId } : {}),
    ...(effectiveAgent ? { agent: effectiveAgent } : {}),
    ...(data.model ? { model: data.model } : {}),
    ...(data.callbackUrl ? { callbackUrl: data.callbackUrl } : {}),
  });
  return apiJson({ run }, 202, { 'x-weft-run-id': run.id });
}

async function handleSessionEvents(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  session: RuntimeSessionRecord,
): Promise<Response> {
  requireScope(auth, 'sessions:read');
  const url = new URL(request.url);
  const rawAfter = request.headers.get('last-event-id') ?? url.searchParams.get('afterSeq') ?? '-1';
  if (!/^(-1|0|[1-9]\d{0,15})$/.test(rawAfter)) {
    return apiError(400, 'INVALID_CURSOR', 'afterSeq / Last-Event-ID must be -1 or a non-negative integer');
  }
  const afterSeq = Number(rawAfter);
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? 200 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    return apiError(400, 'INVALID_REQUEST', 'limit must be an integer between 1 and 1000');
  }

  const scope = sessionScopeOf(auth, session.id);
  const sessionDo = env.SESSIONS.getByName(sessionAddress(scope));
  const resultRes = await sessionDo.runtimeEvents(scope, afterSeq, limit);
  const result = await resultRes.json() as { events: RuntimeEvent[]; lastSeq: number };
  const wantsStream = request.headers.get('accept')?.split(',').some(t => t.trim().split(';')[0] === 'text/event-stream') ?? false;
  if (wantsStream) {
    const encoder = new TextEncoder();
    const chunks = result.events.map(event => {
      const idLine = event.seq === undefined ? '' : `id: ${event.seq}\n`;
      return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n${idLine}\n`;
    });
    return new Response(encoder.encode(chunks.join('')), {
      headers: {
        ...API_HEADERS,
        'content-type': 'text/event-stream; charset=utf-8',
      },
    });
  }

  return apiJson({
    sessionId: session.id,
    events: result.events,
    lastSeq: result.lastSeq,
  });
}

export async function handleRunsApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  auth: ApiAuthContext,
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname;

  const agentMatch = /^\/api\/v1\/agents(?:\/([^/]+))?$/.exec(pathname);
  if (agentMatch) {
    return handleAgentsEndpoint(request, env, auth, agentMatch[1]);
  }

  if (pathname === '/api/v1/sessions') {
    if (request.method === 'POST') return handleCreateSession(request, env, auth);
    if (request.method === 'GET') {
      requireScope(auth, 'sessions:read');
      const envScope = controlScope(auth.tenantId, auth.environmentId);
      let sessions: RuntimeSessionRecord[] = await controlFor(env, envScope).runtimeSessionList(envScope, auth.endUserId);
      if (auth.kind === 'capability' && auth.resource?.kind === 'session') {
        sessions = sessions.filter(item => item.id === auth.resource!.id);
      }
      return apiJson({ sessions });
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, POST' });
  }

  const sessionMatch = /^\/api\/v1\/sessions\/([^/]+)(?:\/(runs|events))?$/.exec(pathname);
  if (sessionMatch) {
    const sessionId = sessionMatch[1]!;
    const sub = sessionMatch[2];
    const loaded = await loadOwnedSession(env, auth, sessionId);
    if (loaded instanceof Response) return loaded;
    const session = loaded;

    if (!sub) {
      if (request.method !== 'GET') {
        return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
      }
      requireScope(auth, 'sessions:read');
      const envScope = controlScope(auth.tenantId, auth.environmentId);
      const runs = await controlFor(env, envScope).runtimeRunList(envScope, session.id, auth.endUserId);
      return apiJson({ session, runs });
    }
    if (sub === 'runs') {
      if (request.method === 'POST') return handleCreateRun(request, env, ctx, auth, session);
      if (request.method === 'GET') {
        requireScope(auth, 'sessions:read');
        const envScope = controlScope(auth.tenantId, auth.environmentId);
        const runs = await controlFor(env, envScope).runtimeRunList(envScope, session.id, auth.endUserId);
        return apiJson({ runs });
      }
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, POST' });
    }
    if (sub === 'events') {
      if (request.method !== 'GET') {
        return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
      }
      return handleSessionEvents(request, env, auth, session);
    }
  }

  if (pathname === '/api/v1/runs') {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'sessions:read');
    const envScope = controlScope(auth.tenantId, auth.environmentId);
    const sessionId = new URL(request.url).searchParams.get('sessionId') ?? undefined;
    if (sessionId) requireResource(auth, 'session', sessionId);
    let runs: RuntimeRunRecord[] = await controlFor(env, envScope).runtimeRunList(envScope, sessionId, auth.endUserId);
    if (auth.kind === 'capability' && auth.resource?.kind === 'session') {
      runs = runs.filter(item => item.sessionId === auth.resource!.id);
    }
    return apiJson({ runs });
  }

  const runMatch = /^\/api\/v1\/runs\/([^/]+)(?:\/(cancel|approve|reply|resume))?$/.exec(pathname);
  if (runMatch) {
    const runId = runMatch[1]!;
    const action = runMatch[2];
    const loaded = await loadOwnedRun(env, auth, runId);
    if (loaded instanceof Response) return loaded;
    const run = loaded;

    if (!action) {
      if (request.method !== 'GET') {
        return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
      }
      requireScope(auth, 'sessions:read');
      const scope = sessionScopeOf(auth, run.sessionId);
      let pendingInterrupts: PendingInterrupt[] = [];
      if (run.status === 'running' || run.status === 'queued') {
        const res = await env.SESSIONS.getByName(sessionAddress(scope)).runtimePendingInterrupts(scope, run.id);
        if (res.ok) {
          pendingInterrupts = ((await res.json()) as { interrupts: PendingInterrupt[] }).interrupts;
        }
      }
      return apiJson({ run, pendingInterrupts });
    }

    if (request.method !== 'POST') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
    }

    if (action === 'cancel') {
      requireScope(auth, 'sessions:run');
      const scope = sessionScopeOf(auth, run.sessionId);
      const cancelled = await env.SESSIONS.getByName(sessionAddress(scope)).cancel(scope, run.id);
      if (cancelled) {
        const envScope = controlScope(auth.tenantId, auth.environmentId);
        await controlFor(env, envScope).runtimeRunUpdate(envScope, run.id, {
          status: 'cancelled',
          completedAt: new Date().toISOString(),
        });
      }
      return apiJson({ runId: run.id, cancelled });
    }

    if (action === 'approve') {
      requireScope(auth, 'sessions:approve');
      const raw = await readJson(request, 16_384);
      const parsed = approveRunSchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid approval payload');
      }
      const scope = sessionScopeOf(auth, run.sessionId);
      const res = await env.SESSIONS.getByName(sessionAddress(scope)).runtimeResolveInterrupt(
        scope,
        run.id,
        parsed.data.approvalId,
        { decision: parsed.data.decision, scope: parsed.data.scope },
      );
      return apiJson(await res.json(), res.status);
    }

    if (action === 'reply') {
      requireScope(auth, 'sessions:run');
      const raw = await readJson(request, 16_384);
      const parsed = replyRunSchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid reply payload');
      }
      const scope = sessionScopeOf(auth, run.sessionId);
      const res = await env.SESSIONS.getByName(sessionAddress(scope)).runtimeResolveInterrupt(
        scope,
        run.id,
        parsed.data.questionId,
        { answer: parsed.data.answer },
      );
      return apiJson(await res.json(), res.status);
    }

    if (action === 'resume') {
      const raw = await readJson(request, 16_384);
      const parsed = resumeRunSchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid resume payload');
      }
      requireScope(auth, parsed.data.decision !== undefined ? 'sessions:approve' : 'sessions:run');
      const scope = sessionScopeOf(auth, run.sessionId);
      const res = await env.SESSIONS.getByName(sessionAddress(scope)).runtimeResolveInterrupt(
        scope,
        run.id,
        parsed.data.interruptId,
        {
          ...(parsed.data.decision !== undefined ? { decision: parsed.data.decision } : {}),
          scope: parsed.data.scope,
          ...(parsed.data.answer !== undefined ? { answer: parsed.data.answer } : {}),
        },
      );
      return apiJson(await res.json(), res.status);
    }
  }

  return undefined;
}
