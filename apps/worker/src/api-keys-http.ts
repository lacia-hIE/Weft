import type { Env } from './index.ts';
import type { Principal } from '../../../packages/tenant/src/index.ts';
import {
  ApiKeyLimitError,
  apiKeyIdSchema,
  createApiKey,
  createApiKeySchema,
  listApiKeys,
  revokeApiKey,
} from '../../../packages/api-auth/src/index.ts';
import { assertSameOrigin, HttpError, readJson } from './http.ts';

const NO_STORE = { 'cache-control': 'private, no-store' };

/** Human console management endpoints for environment-scoped API keys (behind Access). */
export async function handleApiKeysConsoleRequest(
  request: Request,
  env: Env,
  principal: Principal,
  environmentId?: string,
): Promise<Response | undefined> {
  const match = /^\/v1\/tenants\/([^/]+)\/api-keys(?:\/([^/]+))?$/.exec(new URL(request.url).pathname);
  if (!match) return undefined;
  if (match[1] !== principal.tenantId) {
    throw new HttpError(403, 'Tenant access denied');
  }
  const envId = environmentId ?? 'default';
  const keyId = match[2];

  if (!keyId && request.method === 'GET') {
    const keys = await listApiKeys(env.CONFIG_DB, principal.tenantId, envId);
    return Response.json({ keys }, { headers: NO_STORE });
  }

  if (!keyId && request.method === 'POST') {
    assertSameOrigin(request);
    const raw = await readJson(request, 16_384);
    const parsed = createApiKeySchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid API key creation body');
    }
    try {
      const created = await createApiKey(env.CONFIG_DB, {
        tenantId: principal.tenantId,
        environmentId: envId,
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
    const result = await revokeApiKey(env.CONFIG_DB, principal.tenantId, envId, keyId);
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
