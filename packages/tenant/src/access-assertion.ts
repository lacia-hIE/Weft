import {createRemoteJWKSet, customFetch, errors, jwtVerify} from 'jose';
import {principalFromVerifiedAccessIdentity, type Principal} from './index.ts';

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export class AccessAssertionUnavailable extends Error {
  constructor() {super('Cloudflare Access verification keys are temporarily unavailable');}
}

const TEAM_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::\d{1,5})?$/i;

export interface AccessAssertionOptions {
  /** Override the expected JWT `iss` claim (defaults to `https://${teamDomain}`). */
  issuer?: string | undefined;
  /** Override the JWKS endpoint URL (defaults to `${issuer}/cdn-cgi/access/certs`). */
  certsUrl?: string | undefined;
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return undefined;
    return parsed;
  } catch {return undefined;}
}

/** Verify Access's signed request assertion when the runtime omits ctx.access.
 * No application Bearer token, identity header, or unsigned cookie is accepted.
 */
export async function authenticateAccessAssertion(
  request: Request, audience: string, teamDomain: string, options?: AccessAssertionOptions,
): Promise<Principal | undefined> {
  const header = request.headers.get('cf-access-jwt-assertion');
  const cookies = request.headers.get('cookie')?.split(';').map(value => value.trim())
    .filter(value => value.startsWith('CF_Authorization='));
  // Prefer Access's assertion header. Ambiguous same-name cookies are rejected.
  const assertion = header ?? (cookies?.length === 1 ? cookies[0]!.slice('CF_Authorization='.length) : undefined);
  if (!assertion || assertion.length > 16384 || assertion.split('.').length !== 3) return undefined;
  if (!TEAM_HOST.test(teamDomain)) return undefined;
  const issuerUrl = options?.issuer ? parseHttpUrl(options.issuer) : parseHttpUrl(`https://${teamDomain}`);
  if (!issuerUrl) return undefined;
  const issuer = options?.issuer ? options.issuer.replace(/\/+$/, '') : issuerUrl.origin;
  const certsUrl = options?.certsUrl ? parseHttpUrl(options.certsUrl) : new URL('/cdn-cgi/access/certs', issuerUrl);
  if (!certsUrl) return undefined;
  const cacheKey = `${issuer}|${certsUrl.href}`;
  let keys = keySets.get(cacheKey);
  if (!keys) {
    keys = createRemoteJWKSet(certsUrl, {
      timeoutDuration: 5000,
      cacheMaxAge: 600000,
      cooldownDuration: 30000,
      [customFetch]: async (url, options) => {
        try {
          const response = await fetch(url, {...options, redirect: 'manual'});
          if (response.status !== 200) throw new AccessAssertionUnavailable();
          return response;
        } catch {throw new AccessAssertionUnavailable();}
      },
    });
    if (keySets.size >= 8) keySets.delete(keySets.keys().next().value!);
    keySets.set(cacheKey, keys);
  }
  try {
    const {payload} = await jwtVerify(assertion, keys, {
      issuer, audience, algorithms: ['RS256'], requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub', 'email'],
    });
    if (payload.common_name !== undefined || payload.service_token_id !== undefined || payload.service_token_uuid !== undefined) return undefined;
    // Subject is Access's immutable user UUID. Keep the same tenant identity as
    // native getIdentity(), regardless of which admission path this request took.
    return await principalFromVerifiedAccessIdentity({sub: payload.sub, email: payload.email}, teamDomain);
  } catch (error) {
    if (error instanceof AccessAssertionUnavailable || error instanceof errors.JWKSTimeout) throw new AccessAssertionUnavailable();
    if (error instanceof errors.JOSEError) return undefined;
    throw new AccessAssertionUnavailable();
  }
}
