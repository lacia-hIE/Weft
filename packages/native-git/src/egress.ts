import { normalizeGitConfig, normalizeRepoPattern, type GitAccount, type GitIdentity, type GitPluginConfig } from './config.ts';

export interface GitEgressContext {
  workspaceId: string;
  endUserId?: string;
}

export interface GitEgressRequestInfo extends GitEgressContext {
  url: string;
  method: string;
}

export type GitEgressDecision =
  | { action: 'passthrough' }
  | { action: 'deny'; status: 403; message: string }
  | { action: 'inject'; accountId: string; authorization: string; identity?: GitIdentity };

/**
 * Safely extract a canonical Git repository path (`owner/repo` or `group/sub/repo`)
 * from an HTTPS Git Smart HTTP URL pathname. Returns `undefined` if the path
 * contains traversal segments or cannot represent a repository path.
 */
export function normalizeGitRepoPath(rawPathname: string): string | undefined {
  if (!rawPathname || rawPathname.includes('\\') || rawPathname.includes('\0')) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return undefined;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return undefined;

  const rawSegments = decoded.split('/').filter(Boolean);
  if (rawSegments.length < 2) return undefined;
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') return undefined;
  }

  let segments = [...rawSegments];
  // Strip Git Smart HTTP protocol suffixes.
  if (segments.length >= 4 && segments[segments.length - 2] === 'info' && segments[segments.length - 1] === 'refs') {
    segments = segments.slice(0, -2);
  } else if (
    segments.length >= 3 &&
    (segments[segments.length - 1] === 'git-upload-pack' || segments[segments.length - 1] === 'git-receive-pack')
  ) {
    segments = segments.slice(0, -1);
  } else if (segments.length >= 4 && segments[segments.length - 2] === 'objects') {
    segments = segments.slice(0, -2);
  }

  if (segments.length < 2) return undefined;
  const last = segments[segments.length - 1]!.replace(/\.git$/i, '');
  if (!last) return undefined;
  segments[segments.length - 1] = last;
  return segments.join('/');
}

export function matchesRepoPattern(repoPath: string, rawPattern: string): boolean {
  const pattern = normalizeRepoPattern(rawPattern).toLowerCase();
  const target = repoPath.toLowerCase();
  if (pattern === '*') return true;
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1); // keep trailing '/'
    return target.startsWith(prefix) && target.length > prefix.length;
  }
  return target === pattern;
}

export function isGitPushRequest(url: URL, method: string): boolean {
  const service = url.searchParams.get('service')?.toLowerCase();
  if (service === 'git-receive-pack') return true;
  let decodedPath = url.pathname;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    // Keep raw pathname if malformed; caller will reject invalid path.
  }
  const normalized = decodedPath.replace(/\/+$/, '').toLowerCase();
  if (normalized.endsWith('/git-receive-pack')) return true;
  return method.toUpperCase() === 'POST' && normalized.includes('/git-receive-pack');
}

/**
 * Filter Git rules visible and applicable to a specific workspace and optional end-user.
 * Enforces strict multi-user and multi-workspace isolation.
 */
export function selectMatchingGitAccounts(rawConfig: unknown, context: GitEgressContext): GitAccount[] {
  const config = normalizeGitConfig(rawConfig);
  if (!config.enabled) return [];
  return config.accounts.filter(account => {
    if (!account.enabled) return false;
    if (account.workspaces.length > 0 && !account.workspaces.includes(context.workspaceId)) {
      return false;
    }
    if (context.endUserId) {
      // Multi-user API/SaaS isolation: an end-user may only use their own rules,
      // or unowned environment rules explicitly marked sharedWithEndUsers.
      if (account.ownerEndUserId) {
        return account.ownerEndUserId === context.endUserId;
      }
      return account.sharedWithEndUsers === true;
    }
    // Console owner (no endUserId): only unowned environment rules apply;
    // never silently use an individual end-user's private rule.
    return !account.ownerEndUserId;
  });
}

function encodeBasicAuth(username: string, secret: string): string {
  const bytes = new TextEncoder().encode(`${username}:${secret}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return `Basic ${btoa(binary)}`;
}

export async function resolveGitEgressDecision(
  rawConfig: unknown,
  request: GitEgressRequestInfo,
  resolveCredential: (ref: string) => Promise<string | undefined>,
): Promise<GitEgressDecision> {
  const config: GitPluginConfig = normalizeGitConfig(rawConfig);
  if (!config.enabled) return { action: 'passthrough' };

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return { action: 'passthrough' };
  }
  // Never inject credentials over plaintext HTTP or URLs with embedded userinfo.
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    return { action: 'passthrough' };
  }

  const repoPath = normalizeGitRepoPath(parsedUrl.pathname);
  if (!repoPath) return { action: 'passthrough' };

  const candidates = selectMatchingGitAccounts(config, {
    workspaceId: request.workspaceId,
    ...(request.endUserId ? { endUserId: request.endUserId } : {}),
  }).filter(account => account.host.toLowerCase() === parsedUrl.hostname.toLowerCase());

  if (candidates.length === 0) return { action: 'passthrough' };

  const matched = candidates.find(account => account.repos.some(pattern => matchesRepoPattern(repoPath, pattern)));
  if (!matched) return { action: 'passthrough' };

  if (isGitPushRequest(parsedUrl, request.method) && !matched.allowPush) {
    return {
      action: 'deny',
      status: 403,
      message: `Git push to ${parsedUrl.hostname}/${repoPath} is disabled by weft-git rule "${matched.id}".`,
    };
  }

  let secret = matched.token?.trim() || undefined;
  if (!secret && matched.credentialRef) {
    secret = (await resolveCredential(matched.credentialRef))?.trim() || undefined;
  }
  if (!secret) return { action: 'passthrough' };

  const identity = matched.identity && (matched.identity.name || matched.identity.email)
    ? matched.identity
    : config.defaultIdentity.name || config.defaultIdentity.email
      ? config.defaultIdentity
      : undefined;

  return {
    action: 'inject',
    accountId: matched.id,
    authorization: encodeBasicAuth(matched.username || 'x-access-token', secret),
    ...(identity ? { identity } : {}),
  };
}

function sanitizedForwardHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of ['cf-access-jwt-assertion', 'cf-access-client-id', 'cf-access-client-secret']) {
    headers.delete(name);
  }
  return headers;
}

/**
 * Execute an outbound workspace HTTP(S) request through the host Git egress policy.
 * - Injects Basic Authorization only on matched HTTPS Git repository endpoints.
 * - Never follows cross-host redirects while carrying injected credentials (`redirect: 'manual'`).
 * - Blocks `git-receive-pack` with HTTP 403 when `allowPush` is false.
 */
export async function executeGitGatewayFetch(
  request: Request,
  resolveDecision: (url: string, method: string) => Promise<GitEgressDecision>,
  baseFetch: typeof fetch = fetch,
): Promise<Response> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return new Response('Invalid egress URL', { status: 400 });
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return new Response('Unsupported egress protocol', { status: 400 });
  }

  const decision = await resolveDecision(parsedUrl.toString(), request.method);
  if (decision.action === 'deny') {
    return new Response(decision.message, {
      status: decision.status,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }

  const headers = sanitizedForwardHeaders(request.headers);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';

  if (decision.action === 'inject') {
    headers.set('authorization', decision.authorization);
    // Return redirects directly to the Git client without leaking Authorization across hosts.
    return baseFetch(parsedUrl.toString(), {
      method: request.method,
      headers,
      ...(hasBody && request.body ? { body: request.body } : {}),
      redirect: 'manual',
    });
  }

  return baseFetch(parsedUrl.toString(), {
    method: request.method,
    headers,
    ...(hasBody && request.body ? { body: request.body } : {}),
    redirect: 'follow',
  });
}
