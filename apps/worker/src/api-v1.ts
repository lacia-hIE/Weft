import type { Env } from './index.ts';
import { controlFor, controlScope, tenantAddress } from '../../../packages/control-plane/src/object.ts';
import {
  ApiAuthError,
  ApiKeyLimitError,
  DEFAULT_CAPABILITY_TTL_SECONDS,
  NON_DELEGABLE_CAPABILITY_SCOPES,
  apiKeyIdSchema,
  authenticateApiRequest,
  createApiKey,
  createApiKeySchema,
  hasScope,
  listApiKeys,
  mintCapabilityTokenSchema,
  requireScope,
  revokeApiKey,
  signCapabilityToken,
  uniqueScopes,
  type ApiAuthContext,
} from '../../../packages/api-auth/src/index.ts';
import { HttpError, readJson } from './http.ts';
import { handleSandboxesApiRequest } from './api-sandboxes.ts';
import { handleRunsApiRequest } from './api-runs.ts';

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

async function handleMintToken(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response> {
  if (auth.kind !== 'api_key') {
    throw new ApiAuthError(403, 'SCOPE_DENIED', 'Capability tokens cannot mint new tokens');
  }
  requireScope(auth, 'tokens:mint');
  const raw = await readJson(request, 16_384);
  const parsed = mintCapabilityTokenSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(400, 'INVALID_REQUEST', 'Invalid capability token request');
  }
  const scopes = uniqueScopes(parsed.data.scopes);
  for (const scope of scopes) {
    if (NON_DELEGABLE_CAPABILITY_SCOPES.has(scope)) {
      return apiError(403, 'SCOPE_DENIED', `Scope ${scope} cannot be delegated to a capability token`);
    }
    if (!hasScope(auth, scope)) {
      return apiError(403, 'SCOPE_DENIED', `Cannot delegate scope not held by issuer key: ${scope}`);
    }
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const requestedTtl = parsed.data.ttlSeconds ?? DEFAULT_CAPABILITY_TTL_SECONDS;
  let expSeconds = nowSeconds + requestedTtl;
  if (auth.expiresAt) {
    const parentExpSeconds = Math.floor(Date.parse(auth.expiresAt) / 1000);
    if (Number.isFinite(parentExpSeconds)) {
      expSeconds = Math.min(expSeconds, parentExpSeconds);
    }
  }
  if (expSeconds <= nowSeconds) {
    throw new ApiAuthError(401, 'AUTH_EXPIRED', 'Parent API key has expired');
  }

  const endUserId = parsed.data.endUserId ?? auth.endUserId;
  if (auth.endUserId && parsed.data.endUserId && parsed.data.endUserId !== auth.endUserId) {
    return apiError(403, 'RESOURCE_DENIED', 'Requested endUserId does not match authenticated header');
  }

  const scope = controlScope(auth.tenantId, auth.environmentId);
  const signingSecret = await controlFor(env, scope).capabilitySigningKey(scope);
  const token = await signCapabilityToken(
    {
      v: 1,
      tenantId: auth.tenantId,
      environmentId: auth.environmentId,
      keyId: auth.keyId,
      scopes,
      resource: parsed.data.resource,
      ...(endUserId ? { endUserId } : {}),
      iat: nowSeconds,
      exp: expSeconds,
    },
    signingSecret,
  );
  return apiJson(
    {
      token,
      expiresAt: new Date(expSeconds * 1000).toISOString(),
      scopes,
      resource: parsed.data.resource,
      ...(endUserId ? { endUserId } : {}),
    },
    201,
  );
}

async function handleApiKeysEndpoint(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  keyId?: string,
): Promise<Response> {
  if (!keyId && request.method === 'GET') {
    requireScope(auth, 'keys:read');
    const keys = await listApiKeys(env.CONFIG_DB, auth.tenantId, auth.environmentId);
    return apiJson({ keys });
  }

  if (!keyId && request.method === 'POST') {
    requireScope(auth, 'keys:write');
    const raw = await readJson(request, 16_384);
    const parsed = createApiKeySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid API key creation body');
    }
    const scopes = uniqueScopes(parsed.data.scopes);
    for (const scope of scopes) {
      if (!hasScope(auth, scope)) {
        return apiError(403, 'SCOPE_DENIED', `Cannot grant scope not held by caller key: ${scope}`);
      }
    }
    try {
      const created = await createApiKey(env.CONFIG_DB, {
        tenantId: auth.tenantId,
        environmentId: auth.environmentId,
        name: parsed.data.name,
        scopes,
        createdBy: `api_key:${auth.keyId}`,
        ...(parsed.data.expiresInSeconds !== undefined ? { expiresInSeconds: parsed.data.expiresInSeconds } : {}),
      });
      return apiJson(created, 201);
    } catch (error) {
      if (error instanceof ApiKeyLimitError) {
        return apiError(409, 'KEY_LIMIT_REACHED', error.message);
      }
      throw error;
    }
  }

  if (keyId && request.method === 'DELETE') {
    requireScope(auth, 'keys:write');
    if (!apiKeyIdSchema.safeParse(keyId).success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid API key id');
    }
    const result = await revokeApiKey(env.CONFIG_DB, auth.tenantId, auth.environmentId, keyId);
    if (result === 'not_found') {
      return apiError(404, 'NOT_FOUND', 'API key not found');
    }
    return apiJson({ id: keyId, revoked: true, alreadyRevoked: result === 'already_revoked' });
  }

  return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', {
    allow: keyId ? 'DELETE' : 'GET, POST',
  });
}

/**
 * Programmatic runtime gateway mounted at `/api/v1/*`.
 * Authenticates solely via Bearer API keys or short-lived capability tokens;
 * browser cookies and Cloudflare Access headers are never accepted here.
 */
export async function handlePublicApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  try {
    const auth = await authenticateApiRequest(request, {
      db: env.CONFIG_DB,
      waitUntil: promise => ctx.waitUntil(promise),
      checkEnvironment: (tenantId, environmentId) =>
        env.TENANTS.getByName(tenantAddress(tenantId)).environment(tenantId, environmentId),
      signingKey: (tenantId, environmentId) => {
        const scope = controlScope(tenantId, environmentId);
        return controlFor(env, scope).capabilitySigningKey(scope);
      },
    });

    const pathname = new URL(request.url).pathname;

    if (pathname === '/api/v1/whoami') {
      if (request.method !== 'GET') {
        return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
      }
      return apiJson({
        kind: auth.kind,
        keyId: auth.keyId,
        tenantId: auth.tenantId,
        environmentId: auth.environmentId,
        scopes: auth.scopes,
        ...(auth.resource ? { resource: auth.resource } : {}),
        ...(auth.endUserId ? { endUserId: auth.endUserId } : {}),
        ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
      });
    }

    if (pathname === '/api/v1/tokens') {
      if (request.method !== 'POST') {
        return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
      }
      return await handleMintToken(request, env, auth);
    }

    const keysMatch = /^\/api\/v1\/api-keys(?:\/([^/]+))?$/.exec(pathname);
    if (keysMatch) {
      return await handleApiKeysEndpoint(request, env, auth, keysMatch[1]);
    }

    const sandboxResponse = await handleSandboxesApiRequest(request, env, auth);
    if (sandboxResponse) return sandboxResponse;

    const runsResponse = await handleRunsApiRequest(request, env, ctx, auth);
    if (runsResponse) return runsResponse;

    return apiError(404, 'NOT_FOUND', 'Runtime API route not found');
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(error.status, error.code, error.message);
    }
    if (error instanceof HttpError) {
      const code = error.status === 415
        ? 'UNSUPPORTED_MEDIA_TYPE'
        : error.status === 413
          ? 'PAYLOAD_TOO_LARGE'
          : error.status === 400
            ? 'INVALID_REQUEST'
            : 'REQUEST_ERROR';
      return apiError(error.status, code, error.message);
    }
    console.error('weft.api.v1.failed', error);
    return apiError(500, 'INTERNAL_ERROR', 'Internal runtime API error');
  }
}
