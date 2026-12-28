/** Built-in Weft settings namespace for Git repository permissions and credentials. */
export const GIT_NAMESPACE = 'weft-git';

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const END_USER_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const CREDENTIAL_REF_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitAccount {
  id: string;
  enabled: boolean;
  host: string;
  username: string;
  token?: string;
  credentialRef?: string;
  repos: string[];
  allowPush: boolean;
  workspaces: string[];
  ownerEndUserId?: string;
  sharedWithEndUsers: boolean;
  identity?: GitIdentity;
}

export interface GitPluginConfig {
  enabled: boolean;
  defaultIdentity: GitIdentity;
  accounts: GitAccount[];
}

export interface RedactedGitAccount {
  id: string;
  enabled: boolean;
  host: string;
  username: string;
  tokenConfigured: boolean;
  credentialRef?: string;
  repos: string[];
  allowPush: boolean;
  workspaces: string[];
  ownerEndUserId?: string;
  sharedWithEndUsers: boolean;
  identity?: GitIdentity;
}

export interface RedactedGitConfig {
  enabled: boolean;
  defaultIdentity: GitIdentity;
  accounts: RedactedGitAccount[];
}

/**
 * Standard JSON Schema (Draft 2020-12) exposed by the built-in `weft-git` plugin
 * for API environment creation, SDK validation, and external UI form generation.
 */
export const GIT_PLUGIN_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://weft.local/schemas/weft-git.json',
  title: 'Weft Git Permissions',
  description: 'Scoped HTTPS Git authorization rules and write-only credentials managed by the built-in weft-git plugin.',
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: {
      type: 'boolean',
      default: true,
      description: 'Enable host-side Git HTTPS credential injection for this environment.',
    },
    defaultIdentity: {
      type: 'object',
      additionalProperties: false,
      description: 'Default Git author/committer identity.',
      properties: {
        name: { type: 'string', maxLength: 120, default: '' },
        email: { type: 'string', maxLength: 254, default: '' },
      },
    },
    accounts: {
      type: 'array',
      maxItems: 64,
      default: [],
      description: 'Scoped Git repository authorization rules.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'host', 'repos'],
        properties: {
          id: {
            type: 'string',
            pattern: '^[A-Za-z0-9_-]{1,64}$',
            description: 'Unique rule identifier.',
          },
          enabled: {
            type: 'boolean',
            default: true,
          },
          host: {
            type: 'string',
            minLength: 3,
            maxLength: 253,
            description: 'Public Git HTTPS hostname (e.g. github.com).',
          },
          username: {
            type: 'string',
            maxLength: 128,
            default: 'x-access-token',
            description: 'HTTP Basic username paired with the token.',
          },
          token: {
            type: 'string',
            maxLength: 16384,
            writeOnly: true,
            description: 'Write-only Git PAT or token. Stored host-side and never echoed back.',
          },
          credentialRef: {
            type: 'string',
            pattern: '^[A-Za-z0-9_.:-]{0,128}$',
            description: 'Optional EnvironmentDO credential reference.',
          },
          repos: {
            type: 'array',
            minItems: 1,
            maxItems: 128,
            items: { type: 'string', minLength: 1, maxLength: 256 },
            description: 'Repository allowlist patterns such as org/repo, org/*, or *.',
          },
          allowPush: {
            type: 'boolean',
            default: false,
            description: 'Allow git push (git-receive-pack). Defaults to read-only.',
          },
          workspaces: {
            type: 'array',
            maxItems: 64,
            items: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' },
            default: [],
            description: 'Optional workspace/sandbox ID allowlist. Empty allows all workspaces within user scope.',
          },
          ownerEndUserId: {
            type: 'string',
            pattern: '^[a-zA-Z0-9_.:-]{0,128}$',
            description: 'Optional end-user owner for multi-user isolation.',
          },
          sharedWithEndUsers: {
            type: 'boolean',
            default: false,
            description: 'Allow end-user scoped workspaces to use an unowned environment rule.',
          },
          identity: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', maxLength: 120, default: '' },
              email: { type: 'string', maxLength: 254, default: '' },
            },
          },
        },
      },
    },
  },
} as const;

export function isValidPublicGitHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (/[/?#@:\s[\]\\]/.test(host)) return false;
  if (!host.includes('.')) return false;
  if (/^\d+(?:\.\d+){3}$/.test(host)) return false;
  if (/(?:^|\.)(?:localhost|local|internal|invalid)$/.test(host)) return false;
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    return false;
  }
  return parsed.hostname === host && !parsed.port;
}

export function normalizeRepoPattern(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!trimmed || trimmed.length > 256) {
    throw new Error(`Invalid Git repository pattern "${raw}"`);
  }
  if (trimmed === '*') return '*';
  const segments = trimmed.split('/');
  if (segments.length < 2) {
    throw new Error(`Repository pattern "${raw}" must be "*", "owner/*", or "owner/repo"`);
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '*') {
      if (i !== segments.length - 1) {
        throw new Error(`Wildcard "*" in repository pattern "${raw}" may only appear as the final segment`);
      }
      continue;
    }
    if (!seg || seg === '.' || seg === '..' || !REPO_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid path segment "${seg}" in repository pattern "${raw}"`);
    }
  }
  return segments.join('/');
}

function validateIdentity(identity: GitIdentity | undefined, label: string): void {
  if (!identity) return;
  if (identity.name.length > 120 || /[\r\n\0]/.test(identity.name)) {
    throw new Error(`${label} identity name is invalid`);
  }
  if (identity.email.length > 254 || /[\r\n\0]/.test(identity.email)) {
    throw new Error(`${label} identity email is invalid`);
  }
}

export function normalizeGitConfig(raw: unknown): GitPluginConfig {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<GitPluginConfig>;
  const defaultIdentity = {
    name: typeof input.defaultIdentity?.name === 'string' ? input.defaultIdentity.name.trim() : '',
    email: typeof input.defaultIdentity?.email === 'string' ? input.defaultIdentity.email.trim() : '',
  };
  const accounts: GitAccount[] = Array.isArray(input.accounts)
    ? input.accounts.map(item => {
      const account = (item && typeof item === 'object' ? item : {}) as Partial<GitAccount>;
      const id = typeof account.id === 'string' ? account.id.trim() : '';
      const host = typeof account.host === 'string' ? account.host.trim().toLowerCase() : '';
      const username = typeof account.username === 'string' && account.username.trim()
        ? account.username.trim()
        : 'x-access-token';
      const token = typeof account.token === 'string' ? account.token : '';
      const credentialRef = typeof account.credentialRef === 'string' ? account.credentialRef.trim() : '';
      const ownerEndUserId = typeof account.ownerEndUserId === 'string' ? account.ownerEndUserId.trim() : '';
      const repos = Array.isArray(account.repos)
        ? account.repos.map(r => String(r).trim()).filter(Boolean)
        : [];
      const workspaces = Array.isArray(account.workspaces)
        ? account.workspaces.map(w => String(w).trim()).filter(Boolean)
        : [];
      const identity = account.identity && typeof account.identity === 'object'
        ? {
          name: typeof account.identity.name === 'string' ? account.identity.name.trim() : '',
          email: typeof account.identity.email === 'string' ? account.identity.email.trim() : '',
        }
        : undefined;
      return {
        id,
        enabled: account.enabled !== false,
        host,
        username,
        ...(token ? { token } : {}),
        ...(credentialRef ? { credentialRef } : {}),
        repos,
        allowPush: account.allowPush === true,
        workspaces,
        ...(ownerEndUserId ? { ownerEndUserId } : {}),
        sharedWithEndUsers: account.sharedWithEndUsers === true,
        ...(identity && (identity.name || identity.email) ? { identity } : {}),
      };
    })
    : [];
  return {
    enabled: input.enabled !== false,
    defaultIdentity,
    accounts,
  };
}

export function validateGitConfig(raw: unknown): GitPluginConfig {
  const config = normalizeGitConfig(raw);
  validateIdentity(config.defaultIdentity, 'Default Git');
  if (config.accounts.length > 64) {
    throw new Error('At most 64 Git authorization rules are allowed');
  }
  const seenIds = new Set<string>();
  for (const account of config.accounts) {
    if (!ACCOUNT_ID_RE.test(account.id)) {
      throw new Error(`Invalid Git rule id "${account.id}"`);
    }
    if (seenIds.has(account.id)) {
      throw new Error(`Git rule "${account.id}" is configured twice`);
    }
    seenIds.add(account.id);
    if (!isValidPublicGitHost(account.host)) {
      throw new Error(`Git rule "${account.id}" must use a public HTTPS hostname`);
    }
    if (account.username.length > 128 || /[:\r\n\0]/.test(account.username)) {
      throw new Error(`Git rule "${account.id}" has an invalid username`);
    }
    if (account.token && new TextEncoder().encode(account.token).byteLength > 16_384) {
      throw new Error(`Git rule "${account.id}" token exceeds 16 KiB`);
    }
    if (account.credentialRef && !CREDENTIAL_REF_RE.test(account.credentialRef)) {
      throw new Error(`Git rule "${account.id}" has an invalid credentialRef`);
    }
    if (account.repos.length === 0 || account.repos.length > 128) {
      throw new Error(`Git rule "${account.id}" must list between 1 and 128 repository patterns`);
    }
    account.repos = account.repos.map(normalizeRepoPattern);
    if (account.workspaces.length > 64) {
      throw new Error(`Git rule "${account.id}" lists too many workspaces`);
    }
    for (const ws of account.workspaces) {
      if (!WORKSPACE_ID_RE.test(ws)) {
        throw new Error(`Git rule "${account.id}" has an invalid workspace id "${ws}"`);
      }
    }
    if (account.ownerEndUserId && !END_USER_ID_RE.test(account.ownerEndUserId)) {
      throw new Error(`Git rule "${account.id}" has an invalid ownerEndUserId`);
    }
    validateIdentity(account.identity, `Git rule "${account.id}"`);
  }
  return config;
}

export function redactGitConfig(raw: unknown): RedactedGitConfig {
  const config = normalizeGitConfig(raw);
  return {
    enabled: config.enabled,
    defaultIdentity: config.defaultIdentity,
    accounts: config.accounts.map(({ token, ...rest }) => ({
      ...rest,
      tokenConfigured: Boolean(token && token.length > 0),
    })),
  };
}
