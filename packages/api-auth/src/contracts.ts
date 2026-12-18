import { z } from 'zod';

export const API_SCOPES = [
  'environments:read',
  'environments:write',
  'environments:lifecycle',
  'sandboxes:read',
  'sandboxes:write',
  'sandboxes:exec',
  'sandboxes:snapshot',
  'sessions:read',
  'sessions:write',
  'sessions:run',
  'sessions:approve',
  'agents:read',
  'agents:write',
  'config:read',
  'config:write',
  'tokens:mint',
  'keys:read',
  'keys:write',
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

/** Wildcard environmentId representing access to all environments in a tenant. */
export const ALL_ENVIRONMENTS = '*' as const;

/** Scopes that must never be delegated into short-lived capability tokens. */
export const NON_DELEGABLE_CAPABILITY_SCOPES = new Set<ApiScope>([
  'environments:read',
  'environments:write',
  'environments:lifecycle',
  'config:read',
  'config:write',
  'tokens:mint',
  'keys:read',
  'keys:write',
]);

export const apiScopeSchema = z.enum(API_SCOPES);
export const apiKeyIdSchema = z.string().regex(/^[a-f0-9]{16}$/);
export const endUserIdSchema = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
export const resourceIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const keyEnvironmentIdSchema = z.union([z.literal(ALL_ENVIRONMENTS), resourceIdSchema]);

export const resourceGrantSchema = z.object({
  kind: z.enum(['sandbox', 'session']),
  id: resourceIdSchema,
}).strict();
export type ResourceGrant = z.infer<typeof resourceGrantSchema>;

export const MAX_API_KEYS_PER_ENVIRONMENT = 64;
export const MAX_API_KEY_TTL_SECONDS = 365 * 24 * 60 * 60;
export const MIN_API_KEY_TTL_SECONDS = 60;
export const DEFAULT_CAPABILITY_TTL_SECONDS = 15 * 60;
export const MAX_CAPABILITY_TTL_SECONDS = 60 * 60;
export const MIN_CAPABILITY_TTL_SECONDS = 10;

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(apiScopeSchema).min(1).max(API_SCOPES.length),
  environmentId: keyEnvironmentIdSchema.optional(),
  expiresInSeconds: z.number().int().min(MIN_API_KEY_TTL_SECONDS).max(MAX_API_KEY_TTL_SECONDS).optional(),
}).strict();
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

export const mintCapabilityTokenSchema = z.object({
  scopes: z.array(apiScopeSchema).min(1).max(API_SCOPES.length),
  resource: resourceGrantSchema,
  endUserId: endUserIdSchema.optional(),
  ttlSeconds: z.number().int().min(MIN_CAPABILITY_TTL_SECONDS).max(MAX_CAPABILITY_TTL_SECONDS).optional(),
}).strict();
export type MintCapabilityTokenInput = z.infer<typeof mintCapabilityTokenSchema>;

export const capabilityPayloadSchema = z.object({
  v: z.literal(1),
  tenantId: resourceIdSchema,
  environmentId: resourceIdSchema,
  keyId: apiKeyIdSchema,
  scopes: z.array(apiScopeSchema).min(1).max(API_SCOPES.length),
  resource: resourceGrantSchema,
  endUserId: endUserIdSchema.optional(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
}).strict();
export type CapabilityTokenPayload = z.infer<typeof capabilityPayloadSchema>;

/** Public metadata for an API key; never contains the secret or its hash. */
export interface ApiKeyRecord {
  id: string;
  tenantId: string;
  environmentId: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  createdBy: string;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

export interface ApiAuthContext {
  kind: 'api_key' | 'capability';
  keyId: string;
  tenantId: string;
  /** The effective environment for environment-scoped routes (`default` unless overridden or pinned). */
  environmentId: string;
  /** The key's bound environment (`'*'` for all-environments keys, or a concrete environment id). */
  keyEnvironmentId: string;
  scopes: readonly ApiScope[];
  resource?: ResourceGrant;
  endUserId?: string;
  expiresAt?: string;
}

export type ApiAuthErrorCode =
  | 'AUTH_MISSING'
  | 'AUTH_INVALID'
  | 'AUTH_REVOKED'
  | 'AUTH_EXPIRED'
  | 'SCOPE_DENIED'
  | 'RESOURCE_DENIED'
  | 'ENVIRONMENT_DENIED'
  | 'INVALID_END_USER'
  | 'INVALID_ENVIRONMENT'
  | 'ENVIRONMENT_NOT_FOUND'
  | 'ENVIRONMENT_UNAVAILABLE'
  | 'ENVIRONMENT_DELETED';

export class ApiAuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410,
    readonly code: ApiAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ApiAuthError';
  }
}

export function uniqueScopes(scopes: readonly ApiScope[]): ApiScope[] {
  return [...new Set(scopes)];
}
