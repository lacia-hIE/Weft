import type { EnvironmentRecord } from '../../control-plane/src/contracts.ts';
import {
  ApiAuthError,
  endUserIdSchema,
  NON_DELEGABLE_CAPABILITY_SCOPES,
  type ApiAuthContext,
  type ApiScope,
  type ResourceGrant,
} from './contracts.ts';
import {
  decodeCapabilityTokenUnverified,
  parseApiKeyToken,
  sha256Hex,
  timingSafeEqualStrings,
  verifyCapabilityToken,
} from './crypto.ts';
import {
  getApiKeyRow,
  parseStoredScopes,
  shouldTouchLastUsed,
  touchApiKeyLastUsed,
} from './store.ts';

export interface ApiAuthDependencies {
  db: D1Database;
  waitUntil(promise: Promise<unknown>): void;
  checkEnvironment(tenantId: string, environmentId: string): Promise<EnvironmentRecord | undefined>;
  signingKey(tenantId: string, environmentId: string): Promise<string>;
  now?: () => Date;
}

function extractBearerToken(request: Request): string {
  const header = request.headers.get('authorization');
  if (!header) {
    throw new ApiAuthError(401, 'AUTH_MISSING', 'Authorization Bearer token is required');
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) {
    throw new ApiAuthError(401, 'AUTH_INVALID', 'Authorization header must use Bearer token syntax');
  }
  return match[1]!;
}

function readEndUserHeader(request: Request): string | undefined {
  const raw = request.headers.get('x-weft-end-user');
  if (raw === null) return undefined;
  const parsed = endUserIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new ApiAuthError(400, 'INVALID_END_USER', 'X-Weft-End-User header is invalid');
  }
  return parsed.data;
}

function assertEnvironmentReady(record: EnvironmentRecord | undefined): void {
  if (!record) {
    throw new ApiAuthError(401, 'AUTH_REVOKED', 'The environment for this credential no longer exists');
  }
  if (record.status === 'deleted') {
    throw new ApiAuthError(410, 'ENVIRONMENT_DELETED', 'Environment has been deleted');
  }
  if (record.kind === 'local') {
    throw new ApiAuthError(409, 'ENVIRONMENT_UNAVAILABLE', 'Local DSH environments do not accept cloud runtime API credentials');
  }
  if (record.status && record.status !== 'ready') {
    throw new ApiAuthError(409, 'ENVIRONMENT_UNAVAILABLE', `Environment is currently ${record.status}`);
  }
}

function assertRowActive(
  row: { revoked_at: string | null; expires_at: string | null },
  nowMs: number,
): void {
  if (row.revoked_at) {
    throw new ApiAuthError(401, 'AUTH_REVOKED', 'API key has been revoked');
  }
  if (row.expires_at) {
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      throw new ApiAuthError(401, 'AUTH_EXPIRED', 'API key has expired');
    }
  }
}

export async function authenticateApiRequest(
  request: Request,
  deps: ApiAuthDependencies,
): Promise<ApiAuthContext> {
  const token = extractBearerToken(request);
  const headerEndUser = readEndUserHeader(request);
  const now = deps.now ? deps.now() : new Date();
  const nowMs = now.getTime();

  const apiKey = parseApiKeyToken(token);
  if (apiKey) {
    const row = await getApiKeyRow(deps.db, apiKey.keyId);
    if (!row) {
      throw new ApiAuthError(401, 'AUTH_INVALID', 'Invalid API key');
    }
    const candidateHash = await sha256Hex(apiKey.secret);
    if (!timingSafeEqualStrings(candidateHash, row.key_hash)) {
      throw new ApiAuthError(401, 'AUTH_INVALID', 'Invalid API key');
    }
    assertRowActive(row, nowMs);
    const environment = await deps.checkEnvironment(row.tenant_id, row.environment_id);
    assertEnvironmentReady(environment);
    if (shouldTouchLastUsed(row.last_used_at, nowMs)) {
      deps.waitUntil(touchApiKeyLastUsed(deps.db, row.key_id, now).catch(() => {}));
    }
    return {
      kind: 'api_key',
      keyId: row.key_id,
      tenantId: row.tenant_id,
      environmentId: row.environment_id,
      scopes: parseStoredScopes(row.scopes_json),
      ...(headerEndUser ? { endUserId: headerEndUser } : {}),
      ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    };
  }

  const unverified = decodeCapabilityTokenUnverified(token);
  if (!unverified) {
    throw new ApiAuthError(401, 'AUTH_INVALID', 'Unrecognized or malformed Bearer token');
  }
  const { payload: candidate } = unverified;
  if (candidate.exp * 1000 <= nowMs) {
    throw new ApiAuthError(401, 'AUTH_EXPIRED', 'Capability token has expired');
  }
  if (candidate.scopes.some(scope => NON_DELEGABLE_CAPABILITY_SCOPES.has(scope))) {
    throw new ApiAuthError(401, 'AUTH_INVALID', 'Capability token contains non-delegable scopes');
  }

  // Verify the parent API key in D1 before touching any Durable Object.
  const parentRow = await getApiKeyRow(deps.db, candidate.keyId);
  if (
    !parentRow
    || parentRow.tenant_id !== candidate.tenantId
    || parentRow.environment_id !== candidate.environmentId
  ) {
    throw new ApiAuthError(401, 'AUTH_INVALID', 'Capability token issuer is invalid');
  }
  assertRowActive(parentRow, nowMs);
  const parentScopes = new Set(parseStoredScopes(parentRow.scopes_json));
  if (!parentScopes.has('tokens:mint') || !candidate.scopes.every(scope => parentScopes.has(scope))) {
    throw new ApiAuthError(401, 'AUTH_REVOKED', 'Capability token exceeds parent key permissions');
  }

  const environment = await deps.checkEnvironment(parentRow.tenant_id, parentRow.environment_id);
  assertEnvironmentReady(environment);

  const signingSecret = await deps.signingKey(parentRow.tenant_id, parentRow.environment_id);
  const verified = await verifyCapabilityToken(token, signingSecret);
  if (!verified) {
    throw new ApiAuthError(401, 'AUTH_INVALID', 'Invalid capability token signature');
  }

  if (verified.endUserId && headerEndUser && headerEndUser !== verified.endUserId) {
    throw new ApiAuthError(403, 'RESOURCE_DENIED', 'X-Weft-End-User does not match capability token');
  }

  return {
    kind: 'capability',
    keyId: verified.keyId,
    tenantId: verified.tenantId,
    environmentId: verified.environmentId,
    scopes: verified.scopes,
    resource: verified.resource,
    ...(verified.endUserId
      ? { endUserId: verified.endUserId }
      : headerEndUser
        ? { endUserId: headerEndUser }
        : {}),
    expiresAt: new Date(verified.exp * 1000).toISOString(),
  };
}

export function hasScope(auth: ApiAuthContext, scope: ApiScope): boolean {
  return auth.scopes.includes(scope);
}

export function requireScope(auth: ApiAuthContext, scope: ApiScope): void {
  if (!hasScope(auth, scope)) {
    throw new ApiAuthError(403, 'SCOPE_DENIED', `Missing required scope: ${scope}`);
  }
}

export function requireResource(
  auth: ApiAuthContext,
  kind: ResourceGrant['kind'],
  id: string,
): void {
  if (auth.kind !== 'capability') return;
  if (!auth.resource || auth.resource.kind !== kind || auth.resource.id !== id) {
    throw new ApiAuthError(403, 'RESOURCE_DENIED', `Capability token is not authorized for ${kind} ${id}`);
  }
}

export function requireEndUserMatch(auth: ApiAuthContext, ownerEndUserId?: string): void {
  if (!auth.endUserId) return;
  if (ownerEndUserId !== auth.endUserId) {
    throw new ApiAuthError(403, 'RESOURCE_DENIED', 'Resource does not belong to the authenticated end user');
  }
}
