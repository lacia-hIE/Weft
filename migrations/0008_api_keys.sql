-- Programmatic API keys scoped to a single (tenant_id, environment_id).
-- Stored in the platform catalogue so unauthenticated requests are rejected
-- before addressing or allocating any Durable Object.
CREATE TABLE api_keys (
  key_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT
) STRICT;
CREATE INDEX idx_api_keys_env ON api_keys (tenant_id, environment_id, created_at DESC);
