import {
  apiScopeSchema,
  MAX_API_KEYS_PER_ENVIRONMENT,
  uniqueScopes,
  type ApiKeyRecord,
  type ApiScope,
} from './contracts.ts';
import { generateApiKey } from './crypto.ts';

export interface StoredApiKeyRow {
  key_id: string;
  tenant_id: string;
  environment_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  scopes_json: string;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

const LAST_USED_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export function parseStoredScopes(scopesJson: string): ApiScope[] {
  let raw: unknown;
  try {
    raw = JSON.parse(scopesJson);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const valid: ApiScope[] = [];
  for (const item of raw) {
    const parsed = apiScopeSchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return uniqueScopes(valid);
}

export function toApiKeyRecord(row: StoredApiKeyRow): ApiKeyRecord {
  return {
    id: row.key_id,
    tenantId: row.tenant_id,
    environmentId: row.environment_id,
    name: row.name,
    prefix: row.key_prefix,
    scopes: parseStoredScopes(row.scopes_json),
    createdBy: row.created_by,
    createdAt: row.created_at,
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
  };
}

export class ApiKeyLimitError extends Error {
  constructor() {
    super(`API key limit (${MAX_API_KEYS_PER_ENVIRONMENT}) reached for this environment`);
    this.name = 'ApiKeyLimitError';
  }
}

export async function createApiKey(
  db: D1Database,
  input: {
    tenantId: string;
    environmentId: string;
    name: string;
    scopes: readonly ApiScope[];
    createdBy: string;
    expiresInSeconds?: number;
    now?: Date;
  },
): Promise<{ key: ApiKeyRecord; token: string }> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const countRow = await db
    .prepare(
      'SELECT COUNT(*) AS count FROM api_keys WHERE tenant_id = ? AND environment_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
    )
    .bind(input.tenantId, input.environmentId, nowIso)
    .first<{ count: number }>();
  if ((countRow?.count ?? 0) >= MAX_API_KEYS_PER_ENVIRONMENT) {
    throw new ApiKeyLimitError();
  }

  const scopes = uniqueScopes(input.scopes);
  const { keyId, keyPrefix, token, keyHash } = await generateApiKey();
  const expiresAt = input.expiresInSeconds === undefined
    ? null
    : new Date(now.getTime() + input.expiresInSeconds * 1000).toISOString();

  await db
    .prepare(
      'INSERT INTO api_keys (key_id, tenant_id, environment_id, name, key_prefix, key_hash, scopes_json, created_by, created_at, expires_at, revoked_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)',
    )
    .bind(
      keyId,
      input.tenantId,
      input.environmentId,
      input.name,
      keyPrefix,
      keyHash,
      JSON.stringify(scopes),
      input.createdBy,
      nowIso,
      expiresAt,
    )
    .run();

  return {
    key: {
      id: keyId,
      tenantId: input.tenantId,
      environmentId: input.environmentId,
      name: input.name,
      prefix: keyPrefix,
      scopes,
      createdBy: input.createdBy,
      createdAt: nowIso,
      ...(expiresAt ? { expiresAt } : {}),
    },
    token,
  };
}

export async function listApiKeys(
  db: D1Database,
  tenantId: string,
  environmentId?: string,
): Promise<ApiKeyRecord[]> {
  const { results } = environmentId
    ? await db
        .prepare(
          'SELECT key_id, tenant_id, environment_id, name, key_prefix, key_hash, scopes_json, created_by, created_at, expires_at, revoked_at, last_used_at FROM api_keys WHERE tenant_id = ? AND environment_id = ? ORDER BY created_at DESC',
        )
        .bind(tenantId, environmentId)
        .all<StoredApiKeyRow>()
    : await db
        .prepare(
          'SELECT key_id, tenant_id, environment_id, name, key_prefix, key_hash, scopes_json, created_by, created_at, expires_at, revoked_at, last_used_at FROM api_keys WHERE tenant_id = ? ORDER BY created_at DESC',
        )
        .bind(tenantId)
        .all<StoredApiKeyRow>();
  return results.map(toApiKeyRecord);
}

export async function getApiKeyRow(
  db: D1Database,
  keyId: string,
): Promise<StoredApiKeyRow | null> {
  return db
    .prepare(
      'SELECT key_id, tenant_id, environment_id, name, key_prefix, key_hash, scopes_json, created_by, created_at, expires_at, revoked_at, last_used_at FROM api_keys WHERE key_id = ?',
    )
    .bind(keyId)
    .first<StoredApiKeyRow>();
}

export async function revokeApiKey(
  db: D1Database,
  tenantId: string,
  environmentId: string | undefined,
  keyId: string,
  now = new Date(),
): Promise<'revoked' | 'already_revoked' | 'not_found'> {
  const existing = environmentId
    ? await db
        .prepare('SELECT revoked_at FROM api_keys WHERE key_id = ? AND tenant_id = ? AND environment_id = ?')
        .bind(keyId, tenantId, environmentId)
        .first<{ revoked_at: string | null }>()
    : await db
        .prepare('SELECT revoked_at FROM api_keys WHERE key_id = ? AND tenant_id = ?')
        .bind(keyId, tenantId)
        .first<{ revoked_at: string | null }>();
  if (!existing) return 'not_found';
  if (existing.revoked_at) return 'already_revoked';
  if (environmentId) {
    await db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ? AND tenant_id = ? AND environment_id = ? AND revoked_at IS NULL')
      .bind(now.toISOString(), keyId, tenantId, environmentId)
      .run();
  } else {
    await db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ? AND tenant_id = ? AND revoked_at IS NULL')
      .bind(now.toISOString(), keyId, tenantId)
      .run();
  }
  return 'revoked';
}

export async function revokeEnvironmentApiKeys(
  db: D1Database,
  tenantId: string,
  environmentId: string,
  now = new Date(),
): Promise<void> {
  await db
    .prepare('UPDATE api_keys SET revoked_at = ? WHERE tenant_id = ? AND environment_id = ? AND revoked_at IS NULL')
    .bind(now.toISOString(), tenantId, environmentId)
    .run();
}

export function shouldTouchLastUsed(previousLastUsedAt: string | null, nowMs: number): boolean {
  if (!previousLastUsedAt) return true;
  const previousMs = Date.parse(previousLastUsedAt);
  return !Number.isFinite(previousMs) || nowMs - previousMs >= LAST_USED_TOUCH_INTERVAL_MS;
}

export async function touchApiKeyLastUsed(
  db: D1Database,
  keyId: string,
  now = new Date(),
): Promise<void> {
  await db
    .prepare('UPDATE api_keys SET last_used_at = ? WHERE key_id = ?')
    .bind(now.toISOString(), keyId)
    .run();
}
