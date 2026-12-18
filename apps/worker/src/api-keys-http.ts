import type { Env } from './index.ts';
import type { Principal } from '../../../packages/tenant/src/index.ts';
import { tenantAddress } from '../../../packages/control-plane/src/object.ts';
import {
  ALL_ENVIRONMENTS,
  ApiKeyLimitError,
  apiKeyIdSchema,
  createApiKey,
  createApiKeySchema,
  keyEnvironmentIdSchema,
  listApiKeys,
  revokeApiKey,
} from '../../../packages/api-auth/src/index.ts';
import { assertSameOrigin, HttpError, readJson } from './http.ts';

const NO_STORE = { 'cache-control': 'private, no-store' };

/**
 * Human console management endpoints for unified API keys (behind Access).
 * - `/v1/tenants/:tenantId/api-keys` manages all keys across the tenant (both `*` and per-environment).
 * - `/v1/tenants/:tenantId/environments/:envId/api-keys` manages keys scoped to `:envId`.
 */
export async function handleApiKeysConsoleRequest(
  request: Request,
  env: Env,
  principal: Principal,
  environmentId?: string,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const match = /^\/v1\/tenants\/([^/]+)\/api-keys(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return undefined;
  if (match[1] !== principal.tenantId) {
    throw new HttpError(403, 'Tenant access denied');
  }
  const keyId = match[2];

  if (!keyId && request.method === 'GET') {
    const queryEnv = url.searchParams.get('environmentId');
    let filterEnv: string | undefined = environmentId;
    if (!filterEnv && queryEnv !== null && queryEnv !== '') {
      const parsedEnv = keyEnvironmentIdSchema.safeParse(queryEnv);
      if (!parsedEnv.success) throw new HttpError(400, 'Invalid environmentId filter');
      filterEnv = parsedEnv.data;
    }
    const keys = await listApiKeys(env.CONFIG_DB, principal.tenantId, filterEnv);
    return Response.json({ keys }, { headers: NO_STORE });
  }

  if (!keyId && request.method === 'POST') {
    assertSameOrigin(request);
    const raw = await readJson(request, 16_384);
    const parsed = createApiKeySchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid API key creation body');
    }
    const targetEnvId = environmentId ?? parsed.data.environmentId ?? 'default';
    if (environmentId && parsed.data.environmentId && parsed.data.environmentId !== environmentId) {
      throw new HttpError(400, 'Body environmentId conflicts with URL environment');
    }
    if (targetEnvId !== ALL_ENVIRONMENTS && !environmentId) {
      const record = await env.TENANTS.getByName(tenantAddress(principal.tenantId)).environment(principal.tenantId, targetEnvId);
      if (!record || record.status === 'deleted') {
        throw new HttpError(404, `Environment "${targetEnvId}" not found`);
      }
      if (record.kind === 'local') {
        throw new HttpError(409, 'Local DSH environments do not support cloud API keys');
      }
    }
    try {
      const created = await createApiKey(env.CONFIG_DB, {
        tenantId: principal.tenantId,
        environmentId: targetEnvId,
        name: parsed.data.name,
        scopes: parsed.data.scopes,
        createdBy: principal.userId,
        ...(parsed.data.expiresInSeconds !== undefined ? { expiresInSeconds: parsed.data.expiresInSeconds } : {}),
      });
      return Response.json(created, { status: 201, headers: NO_STORE });
    } catch (error) {
      if (error instanceof ApiKeyLimitError) {
        throw new HttpError(409, error.message);
      }
      throw error;
    }
  }

  if (keyId && request.method === 'DELETE') {
    assertSameOrigin(request);
    if (!apiKeyIdSchema.safeParse(keyId).success) {
      throw new HttpError(400, 'Invalid API key id');
    }
    const result = await revokeApiKey(env.CONFIG_DB, principal.tenantId, environmentId, keyId);
    if (result === 'not_found') {
      throw new HttpError(404, 'API key not found');
    }
    return Response.json(
      { id: keyId, revoked: true, alreadyRevoked: result === 'already_revoked' },
      { headers: NO_STORE },
    );
  }

  throw new HttpError(405, 'Method not allowed');
}
