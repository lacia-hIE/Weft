import {createParser} from 'eventsource-parser';
import {hasScope, requireEndUserMatch, requireResource, requireScope, sha256Hex, type ApiAuthContext} from '../../../packages/api-auth/src/index.ts';
import {id as resourceId} from '../../../packages/control-plane/src/contracts.ts';
import {controlFor, controlScope} from '../../../packages/control-plane/src/object.ts';
import {sessionAddress, type SessionScope} from '../../../packages/tenant/src/index.ts';
import {standardAgUiInputSchema} from '../../../packages/runtime-protocol/src/standard-ag-ui.ts';
import {IMAGE_PROMPT_BODY_BYTES} from '../../../packages/native-attachments/src/image-policy.ts';
import {createRuntimeSession} from './api-runs.ts';
import {readJson} from './http.ts';
import type {Env} from './index.ts';

const maxInputBytes = IMAGE_PROMPT_BODY_BYTES;
export const agUiPath = /^\/api\/v1\/(?:agents\/([^/]+)\/)?ag-ui(\/ws)?$/;

export function agUiCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-allow-methods', 'POST, OPTIONS');
  headers.set('access-control-allow-headers', 'authorization, content-type, x-weft-environment, x-weft-end-user');
  headers.set('access-control-expose-headers', 'x-weft-session-id, x-weft-run-id, x-weft-protocol');
  return new Response(response.body, {status: response.status, headers});
}

function error(status: number, code: string, message: string): Response {
  return Response.json({error: {code, message}}, {status, headers: {'cache-control': 'no-store'}});
}

/** Browser WebSockets cannot set Authorization. Accept a scoped capability as a subprotocol offer. */
export function agUiSocketAuthorization(request: Request): Request {
  if (request.headers.has('authorization')) return request;
  const protocols = request.headers.get('sec-websocket-protocol')?.split(',').map(value => value.trim()) ?? [];
  const capability = protocols.find(value => value.startsWith('weft_cap_'));
  if (!capability || !protocols.includes('ag-ui')) return request;
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${capability}`);
  return new Request(request, {headers});
}

export async function handleAgUiHttp(request: Request, env: Env, auth: ApiAuthContext, agentId?: string): Promise<Response> {
  if (request.method !== 'POST') return error(405, 'METHOD_NOT_ALLOWED', 'Expected POST');
  requireScope(auth, 'sessions:run');
  if (agentId && !resourceId.safeParse(agentId).success) return error(400, 'INVALID_AGENT_ID', 'Invalid agent id');
  const parsed = standardAgUiInputSchema.safeParse(await readJson(request, maxInputBytes));
  if (!parsed.success) return error(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid RunAgentInput');
  const input = parsed.data;
  const owner = controlScope(auth.tenantId, auth.environmentId);
  const control = controlFor(env, owner);
  // A Weft session ID addresses an existing SDK session. Other AG-UI thread IDs
  // are mapped to an isolated session within the caller's environment and end user.
  let session = resourceId.safeParse(input.threadId).success ? await control.runtimeSessionGet(owner, input.threadId) : undefined;
  const mappedId = `ses_agui_${(await sha256Hex(JSON.stringify([input.threadId, auth.endUserId ?? null]))).slice(0, 40)}`;
  session ??= await control.runtimeSessionGet(owner, mappedId);
  if (!session) {
    const created = await createRuntimeSession(env, auth, {id: mappedId, agent: {id: agentId ?? await control.nativePresetDefault(owner)}});
    if (!created.ok && created.status !== 409) return created;
    session = await control.runtimeSessionGet(owner, mappedId);
    if (!session) return created;
  }
  requireResource(auth, 'session', session.id);
  requireEndUserMatch(auth, session.endUserId);
  if (agentId && (session.agent?.id ?? await control.nativePresetDefault(owner)) !== agentId) {
    return error(409, 'AGENT_MISMATCH', 'The thread belongs to a different agent');
  }
  if (session.sandboxId && session.sandboxId !== 'default') {
    const sandbox = await control.sandboxGet(owner, session.sandboxId);
    if (!sandbox) return error(404, 'SANDBOX_NOT_FOUND', 'Session sandbox not found');
    requireEndUserMatch(auth, sandbox.endUserId);
  }
  const scope: SessionScope = {...owner, sessionId: session.id};
  const response = await env.SESSIONS.getByName(sessionAddress(scope)).fetch(new Request('https://session.internal/standard-ag-ui', {
    method: 'POST', body: JSON.stringify({scope, input, canApprove: hasScope(auth, 'sessions:approve')}), signal: request.signal,
  }));
  const headers = new Headers(response.headers);
  headers.set('x-weft-session-id', session.id);
  return new Response(response.body, {status: response.status, headers});
}

/** WS uses JSON RunAgentInput requests and individual AG-UI event frames. */
export function handleAgUiSocket(request: Request, auth: ApiAuthContext, ctx: ExecutionContext, dispatch: (request: Request) => Promise<Response>): Response {
  requireScope(auth, 'sessions:run');
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return error(426, 'UPGRADE_REQUIRED', 'Expected WebSocket upgrade');
  }
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  const target = new URL(request.url);
  target.pathname = target.pathname.replace(/\/ws$/, '');
  const headers = new Headers(request.headers);
  for (const name of ['upgrade', 'connection', 'sec-websocket-protocol', 'sec-websocket-key', 'sec-websocket-version', 'content-length']) headers.delete(name);
  headers.set('content-type', 'application/json');
  headers.set('accept', 'text/event-stream');
  let abort: AbortController | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  const send = (event: unknown) => {if (!closed) server.send(JSON.stringify(event));};
  const fail = (code: string, message: string) => send({type: 'RUN_ERROR', code, message, timestamp: Date.now()});
  const stop = () => {
    abort?.abort();
    if (reader) ctx.waitUntil(reader.cancel().catch(() => {}));
  };
  server.accept();
  server.addEventListener('message', event => {
    if (typeof event.data !== 'string' || new TextEncoder().encode(event.data).byteLength > maxInputBytes) {
      server.close(1009, 'Expected a JSON text frame within the input size limit');
      return;
    }
    let message: unknown;
    try {message = JSON.parse(event.data);} catch {fail('INVALID_REQUEST', 'Expected a JSON RunAgentInput'); return;}
    if (message && typeof message === 'object' && 'type' in message && message.type === 'CANCEL_RUN') {stop(); return;}
    if (abort) {server.close(1008, 'Wait for the current run to finish'); return;}
    const controller = new AbortController();
    abort = controller;
    ctx.waitUntil((async () => {
      let terminal: unknown;
      try {
        const response = await dispatch(new Request(target, {method: 'POST', headers, body: event.data as string, signal: controller.signal}));
        if (!response.ok || !response.body) {
          const payload = await response.json().catch(() => ({})) as {error?: {code?: string; message?: string}};
          terminal = {type: 'RUN_ERROR', code: payload.error?.code ?? 'REQUEST_FAILED', message: payload.error?.message ?? `HTTP ${response.status}`, timestamp: Date.now()};
          return;
        }
        if (controller.signal.aborted) {await response.body.cancel(); return;}
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parser = createParser({onEvent: frame => {
          const event = JSON.parse(frame.data) as {type: string};
          if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') terminal = event;
          else send(event);
        }});
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          parser.feed(decoder.decode(chunk.value, {stream: true}));
        }
        parser.feed(decoder.decode());
      } catch (cause) {
        if (!controller.signal.aborted) terminal = {type: 'RUN_ERROR', code: 'STREAM_FAILED', message: cause instanceof Error ? cause.message : String(cause), timestamp: Date.now()};
      } finally {
        reader?.releaseLock(); reader = undefined; abort = undefined;
        if (controller.signal.aborted) fail('RUN_CANCELLED', 'Run cancelled');
        else if (terminal) send(terminal);
        else fail('STREAM_ENDED', 'Stream ended without a terminal event');
      }
    })());
  });
  server.addEventListener('close', () => {closed = true; stop();});
  server.addEventListener('error', () => {closed = true; stop();});
  const protocols = request.headers.get('sec-websocket-protocol')?.split(',').map(value => value.trim()) ?? [];
  return new Response(null, {status: 101, webSocket: client, ...(protocols.includes('ag-ui') ? {headers: {'sec-websocket-protocol': 'ag-ui'}} : {})});
}
