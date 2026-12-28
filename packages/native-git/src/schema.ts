import z from '@deepseek-ai/schemastery';

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const GitIdentitySchema = z.object({
  name: z.string().default('').description('Git author/committer name.'),
  email: z.string().default('').description('Git author/committer email.'),
});

const GitAccountSchema = z.object({
  id: z.string().pattern(ACCOUNT_ID_RE).required()
    .description('Unique rule identifier (letters, digits, - or _).'),
  enabled: z.boolean().default(true)
    .description('Whether this Git authorization rule is active.'),
  host: z.string().required()
    .description('Public Git HTTPS hostname, e.g. github.com or gitlab.example.com.'),
  username: z.string().default('x-access-token')
    .description('HTTP Basic username paired with the token (defaults to x-access-token).'),
  token: z.string().role('secret').default('')
    .description('Write-only personal access token or installation token; never echoed back.'),
  credentialRef: z.string().default('')
    .description('Optional EnvironmentDO credential reference (alternative to inline write-only token).'),
  repos: z.array(z.string()).default([])
    .description('Authorized repository patterns such as org/repo, org/*, or * for all repositories on host.'),
  allowPush: z.boolean().default(false)
    .description('Allow git push (git-receive-pack). Keep false for read-only clone/fetch.'),
  workspaces: z.array(z.string()).default([])
    .description('Optional workspace/sandbox ID allowlist. Empty applies to every workspace allowed by user scope.'),
  ownerEndUserId: z.string().default('')
    .description('Optional end-user owner for multi-user API isolation (matches X-Weft-End-User).'),
  sharedWithEndUsers: z.boolean().default(false)
    .description('When ownerEndUserId is empty, allow multi-user API sessions with an endUserId to use this rule.'),
  identity: GitIdentitySchema.default({ name: '', email: '' })
    .description('Optional Git commit identity override for this rule.'),
});

export const GitPluginConfigSchema = z.object({
  enabled: z.boolean().default(true).volatile()
    .description('Enable built-in Git HTTPS credential injection and Worker-side Git access.'),
  defaultIdentity: GitIdentitySchema.default({ name: '', email: '' }).volatile()
    .description('Default Git commit author/committer identity for workspaces in this environment.'),
  accounts: z.array(GitAccountSchema).default([]).volatile()
    .description('Scoped Git repository authorization rules. Tokens remain host-side and never enter container env or .git/config.'),
});
