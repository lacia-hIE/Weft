import type { Context } from '@deepseek-ai/cordis';
import { normalizeGitConfig, type RedactedGitConfig } from './config.ts';
import { selectMatchingGitAccounts } from './egress.ts';

/**
 * Produce a concise, token-free system prompt block informing the Agent which
 * Git hosts/repositories are pre-authorized via the host egress gateway.
 */
export function formatGitAccessGuide(
  config: RedactedGitConfig | unknown,
  workspaceId: string,
  endUserId?: string,
): string {
  const normalized = normalizeGitConfig(config);
  const accounts = selectMatchingGitAccounts(normalized, {
    workspaceId,
    ...(endUserId ? { endUserId } : {}),
  });
  if (accounts.length === 0) return '';

  const lines = accounts.map(account => {
    const mode = account.allowPush ? 'read/write (push allowed)' : 'read-only (push disabled)';
    return `- ${account.host}: ${account.repos.join(', ')} [${mode}]`;
  });
  const identity = normalized.defaultIdentity.name && normalized.defaultIdentity.email
    ? ` Default commit identity: ${normalized.defaultIdentity.name} <${normalized.defaultIdentity.email}>.`
    : '';

  return [
    'Git authentication (weft-git): Host-side HTTPS credential injection is active for the following repositories:',
    ...lines,
    `Use standard https://<host>/<owner>/<repo>.git URLs without embedding tokens or asking the user for passwords. Credentials stay on the host gateway and are never stored in .git/config or environment variables.${identity}`,
  ].join('\n');
}

export function mountGitPromptContext(
  ctx: Context,
  readConfig: () => RedactedGitConfig | undefined,
  workspaceId: string,
  endUserId?: string,
): void {
  ctx.systemPrompt.context({
    name: 'weft:git',
    order: 113,
    required: false,
    interpolate: false,
    text: () => {
      const current = readConfig();
      if (!current) return '';
      return formatGitAccessGuide(current, workspaceId, endUserId);
    },
  });
}
