export {
  GIT_NAMESPACE,
  GIT_PLUGIN_JSON_SCHEMA,
  isValidPublicGitHost,
  normalizeGitConfig,
  normalizeRepoPattern,
  redactGitConfig,
  validateGitConfig,
  type GitAccount,
  type GitIdentity,
  type GitPluginConfig,
  type RedactedGitAccount,
  type RedactedGitConfig,
} from './config.ts';

export {
  executeGitGatewayFetch,
  isGitPushRequest,
  matchesRepoPattern,
  normalizeGitRepoPath,
  resolveGitEgressDecision,
  selectMatchingGitAccounts,
  type GitEgressContext,
  type GitEgressDecision,
  type GitEgressRequestInfo,
} from './egress.ts';

export {
  formatGitAccessGuide,
  mountGitPromptContext,
} from './prompt.ts';
