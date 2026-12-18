import type { Env } from './index.ts';
import { tenantAddress } from '../../../packages/control-plane/src/object.ts';
import {
  environmentCopySchema,
  environmentCreateSchema,
  environmentLifecycleSchema,
  environmentRenameSchema,
  id as environmentIdSchema,
  type EnvironmentRecord,
} from '../../../packages/control-plane/src/contracts.ts';
import {
  ALL_ENVIRONMENTS,
  ApiAuthError,
  requireEnvironmentAccess,
  requireScope,
  type ApiAuthContext,
} from '../../../packages/api-auth/src/index.ts';
import { readJson } from './http.ts';

const API_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function apiJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: extraHeaders ? { ...API_HEADERS, ...extraHeaders } : API_HEADERS,
  });
}

function apiError(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return apiJson({ error: { code, message } }, status, extraHeaders);
}

async function normalizeTenantResponse(response: Response, successKey?: string): Promise<Response> {
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof payload.error === 'string' ? payload.error : 'Environment operation failed';
    const code = response.status === 404
      ? 'ENVIRONMENT_NOT_FOUND'
      : response.status === 409
        ? 'ENVIRONMENT_CONFLICT'
        : response.status === 410
          ? 'ENVIRONMENT_DELETED'
          : 'INVALID_REQUEST';
    return apiError(response.status, code, message);
  }
  return apiJson(successKey ? { [successKey]: payload } : payload, response.status);
}

export async function handleEnvironmentsApiRequest(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname;

  if (pathname === '/api/v1/environments') {
    const tenant = env.TENANTS.getByName(tenantAddress(auth.tenantId));
    if (request.method === 'GET') {
      requireScope(auth, 'environments:read');
      let environments: EnvironmentRecord[] = await tenant.environments(auth.tenantId);
      if (auth.keyEnvironmentId !== ALL_ENVIRONMENTS) {
        environments = environments.filter(item => item.id === auth.keyEnvironmentId);
      }
      return apiJson({ environments });
    }
    if (request.method === 'POST') {
      requireScope(auth, 'environments:write');
      if (auth.keyEnvironmentId !== ALL_ENVIRONMENTS) {
        throw new ApiAuthError(
          403,
          'ENVIRONMENT_DENIED',
          'Only API keys with all-environments ("*") access can create new environments',
        );
      }
      const raw = await readJson(request, 131_072);
      const parsed = environmentCreateSchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid environment body');
      }
      if (parsed.data.kind === 'local') {
        return apiError(400, 'INVALID_REQUEST', 'Local DSH environments must be paired from the console');
      }
      const res = await tenant.createEnvironment(auth.tenantId, parsed.data);
      return normalizeTenantResponse(res, 'environment');
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, POST' });
  }

  const match = /^\/api\/v1\/environments\/([^/]+)(?:\/(lifecycle|copy))?$/.exec(pathname);
  if (!match) return undefined;

  const targetEnvId = match[1]!;
  const action = match[2];
  if (!environmentIdSchema.safeParse(targetEnvId).success) {
    return apiError(400, 'INVALID_ENVIRONMENT', 'Invalid environment id');
  }
  requireEnvironmentAccess(auth, targetEnvId);
  const tenant = env.TENANTS.getByName(tenantAddress(auth.tenantId));

  if (!action) {
    if (request.method === 'GET') {
      requireScope(auth, 'environments:read');
      const record = await tenant.environment(auth.tenantId, targetEnvId);
      if (!record) return apiError(404, 'ENVIRONMENT_NOT_FOUND', `Environment ${targetEnvId} not found`);
      if (record.status === 'deleted') return apiError(410, 'ENVIRONMENT_DELETED', 'Environment has been deleted');
      return apiJson({ environment: record });
    }
    if (request.method === 'PATCH') {
      requireScope(auth, 'environments:write');
      const raw = await readJson(request, 4096);
      const parsed = environmentRenameSchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', 'Invalid environment name');
      }
      const res = await tenant.renameEnvironment(auth.tenantId, targetEnvId, parsed.data);
      return normalizeTenantResponse(res, 'environment');
    }
    if (request.method === 'DELETE') {
      requireScope(auth, 'environments:lifecycle');
      const res = await tenant.lifecycleEnvironment(auth.tenantId, targetEnvId, { action: 'delete' });
      return normalizeTenantResponse(res, 'environment');
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PATCH, DELETE' });
  }

  if (action === 'lifecycle') {
    if (request.method !== 'POST') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
    }
    requireScope(auth, 'environments:lifecycle');
    const raw = await readJson(request, 4096);
    const parsed = environmentLifecycleSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', 'Expected action: suspend | resume | delete');
    }
    const res = await tenant.lifecycleEnvironment(auth.tenantId, targetEnvId, parsed.data);
    return normalizeTenantResponse(res, 'environment');
  }

  if (action === 'copy') {
    if (request.method !== 'POST') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
    }
    requireScope(auth, 'environments:write');
    if (auth.keyEnvironmentId !== ALL_ENVIRONMENTS) {
      throw new ApiAuthError(
        403,
        'ENVIRONMENT_DENIED',
        'Only API keys with all-environments ("*") access can copy environments',
      );
    }
    const raw = await readJson(request, 4096);
    const parsed = environmentCopySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', 'Expected { name, requestId }');
    }
    const res = await tenant.copyEnvironment(auth.tenantId, targetEnvId, parsed.data);
    return normalizeTenantResponse(res, 'environment');
  }

  return undefined;
}
