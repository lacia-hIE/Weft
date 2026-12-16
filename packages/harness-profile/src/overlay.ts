import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include';

/**
 * Weft's overlay over the official Web profile. Every host row of the
 * composed `base` + `web-app` profile appears in exactly one table below; the
 * build fails when an upstream row is added, renamed or left unclassified.
 *
 * - `LOADED`: loaded by the world's `WorkerdLoader` exactly as the profile declares it.
 * - `MOUNTED_BY_WEFT`: the original package is already mounted by Weft's world
 *   setup; disabled here so its service is not registered twice. Rows move to
 *   `LOADED` as the setup migrates to the profile.
 * - `PLATFORM`: the row's implementation is a Node host provider; a Cloudflare
 *   implementation serves the same service.
 * - `NOT_APPLICABLE`: desktop, telemetry and development rows with no Web role.
 * - `EXTERNAL`: needs a Cloudflare service not yet provisioned.
 * - `PENDING`: needs a Weft provider that does not exist yet; each note names it.
 * Browser rows (`client-*` packages) are served by the Boot Graph, not the host Loader.
 */

/** When a Session world creates a loaded row. */
export type ProfilePhase = 'core' | 'agents' | 'late';

/**
 * Rows loaded from the profile. `core` and `agents` rows are created in this
 * order, each awaited before the next, because the rest of the Session world
 * builds on their services; `agents` rows follow the Weft-mounted system prompt
 * they inject. `late` rows are created after the world and activate once the
 * services they inject exist. `native` rows serve the official client and load
 * only in native Sessions, not in the v1 kernel API's Sessions.
 */
export const LOADED: Record<string, {world: 'session'; phase: ProfilePhase; native?: true}> = {
  'llm': {world: 'session', phase: 'core'},
  'deepseek-auth': {world: 'session', phase: 'core'},
  'session-data-persisted': {world: 'session', phase: 'core'},
  'session': {world: 'session', phase: 'core'},
  'session-projection': {world: 'session', phase: 'core'},
  'token-meter': {world: 'session', phase: 'core'},
  'commands': {world: 'session', phase: 'core'},
  'user-questions': {world: 'session', phase: 'core'},
  'subagent-model-selection-settings': {world: 'session', phase: 'core'},
  'tools': {world: 'session', phase: 'agents'},
  // The deployment's native registry; the PTC preset scopes its own `tool-registry-ptc` row.
  'tool-registry-native': {world: 'session', phase: 'agents'},
  'agent': {world: 'session', phase: 'agents'},
  'goal': {world: 'session', phase: 'agents'},
  'goal-round-driver': {world: 'session', phase: 'agents'},
  'timer': {world: 'session', phase: 'late'},
  'working-directory-context': {world: 'session', phase: 'late'},
  'llm-retry': {world: 'session', phase: 'late'},
  'deepseek-llm-api-extensions': {world: 'session', phase: 'late'},
  'session-log-deepseek': {world: 'session', phase: 'late'},
  'session-title-llm': {world: 'session', phase: 'late'},
  'timeout-policy': {world: 'session', phase: 'late'},
  'session-checkpoint-policy': {world: 'session', phase: 'late'},
  'image-offload': {world: 'session', phase: 'late'},
  'session-stats': {world: 'session', phase: 'late'},
  'session-turn-outline': {world: 'session', phase: 'late'},
  'message-feedback': {world: 'session', phase: 'late', native: true},
  'command-feedback': {world: 'session', phase: 'late', native: true},
  'web': {world: 'session', phase: 'late', native: true},
  'web-fetch-http': {world: 'session', phase: 'late', native: true},
  // Its base URL follows the environment's DeepSeek endpoint through the environment's row configuration.
  'web-search-deepseek': {world: 'session', phase: 'late', native: true},
  'web-deepseek-api': {world: 'session', phase: 'late', native: true},
  'repeat-tool-reminder': {world: 'session', phase: 'late', native: true},
  'spill-policy': {world: 'session', phase: 'late', native: true},
  // Its shared resource tools appear once an environment configures an MCP server (`mcp-servers`).
  'mcp-resources': {world: 'session', phase: 'late', native: true},
  // Host entry of the browser quotation plugin; it registers nothing on the Host.
  'message-quotes': {world: 'session', phase: 'late', native: true},
  // Web file-link and delivery guidance for the system prompt.
  'deliverable-file-references': {world: 'session', phase: 'late', native: true},
};

/** Original packages that Weft's world setup mounts today. */
export const MOUNTED_BY_WEFT: Record<string, string> = {
  'session-title': 'harness-runtime root (presentation Sessions only)',
  'system-prompt': 'harness-runtime root (per-Agent persona prefix)', 'agent-loop': 'harness-runtime root (environment loop settings)',
  'agent-preset-registry': 'native-composition', 'llm-deepseek': 'native-models', 'llm-pi-ai': 'native-models',
  'agent-default-model': 'environment settings', 'jobs': 'workspace shell', 'shell-env': 'workspace shell',
  'sandbox-policy': 'workspace shell', 'approval': 'native permissions', 'permission': 'native permissions',
  'subagent': 'native-subagents', 'subagent-spawn-in-process': 'native-subagents', 'subagent-fork-in-process': 'native-subagents',
  'schedule': 'native-schedule',
  'session-reference': 'native interaction', 'file-reference-local': 'native-files', 'working-directory': 'workspace provider',
  'workspace': 'native workspaces', 'attachment-local': 'native-attachments',
  'session-query-sqlite': 'native-query', 'storage': 'native-storage', 'storage-domain': 'native-storage',
  'typert': 'Remote dispatch', 'remote-access': 'native-environment',
  // Mounted once the workspace shell exists: created as Loader rows they activate later and republish blank Session summaries.
  'job-controller': 'native interaction', 'terminal-controller': 'native interaction',
  'workspace-files': 'native-files', 'session-controller': 'Weft session host',
  'cordis-host-runner': 'native-plugins', 'plugin-inventory': 'native-composition',
  'skill': 'native interaction', 'settings-controller': 'environment settings', 'workspace-controller': 'native workspaces',
  'session-log-download': 'session reader',
  // Its git snapshots run in the workspace container, so it is mounted only while the environment uses the container shell.
  'workspace-changes': 'workspace changes (container shell)',
  'spill-local': 'workspace spill store (packages/workspace/src/spill.ts)',
  'authorization': 'native-plugins', 'plugin-package-inventory-deepseek': 'native-composition',
  'cordis-client-runner': 'native-plugins (its browser module is in the Boot Graph)',
  // Team mode is a saved per-root-Session selection that defaults off; both rows mount with the Session's subagents.
  'agent-team': 'native-bundles team runtime', 'tool-agent-team': 'native-bundles team runtime',
};

/** Node host providers and the Cloudflare implementation that serves each service. */
export const PLATFORM: Record<string, string> = {
  'session-persistence-jsonl': 'SessionDO SQLite persistence',
  'credentials': 'EnvironmentDO credentials', 'settings': 'EnvironmentDO settings', 'config-editor': 'EnvironmentDO settings (no document)',
  'storage-json': 'Durable Object storage', 'ptc-runtime': 'per-run Dynamic Worker PTC runtime',
  'subprocess': 'Computer execution backends', 'sandbox': 'Computer file observer policy', 'bash-sandbox': 'Computer file observer policy',
  'fs-sandbox': 'Computer workspace filesystem', 'directory-picker': 'native workspaces',
  'plugin-manager': 'native plugin management', 'hmr': 'immutable Worker deployment', 'typert-loader': 'generated Typert registry',
  'typert-gateway': 'Worker HTTP gateway', 'webserver': 'Worker HTTP gateway', 'web-runtime': 'Worker HTTP gateway',
  'web-startup': 'Worker HTTP gateway', 'connection': 'Worker HTTP gateway', 'api-remotes': 'Worker HTTP gateway',
  'modules': 'Boot Graph', 'client-hmr': 'immutable Worker deployment', 'file-upload': 'Worker HTTP gateway',
  'authentication-token': 'Cloudflare Access authentication',
  'device-hub': 'Cloudflare Access sessions (no Node Host device directory)',
  // Its settings-driven fleet would spawn stdio servers; the environment's `mcp-servers` settings mount
  // the same original `dsh-mcp-client` per remote server in every Session.
  'mcp-manager': 'environment MCP servers (packages/native-mcp)',
};

/** Rows with no role in a Web deployment. */
export const NOT_APPLICABLE: Record<string, string> = {
  'otel': 'telemetry export', 'session-telemetry-otel': 'telemetry export', 'desktop-product-telemetry': 'desktop telemetry',
  'open-in-app': 'desktop applications', 'harness-dev-context': 'harness development checkout', 'pwsh-sandbox': 'Windows PowerShell',
  'tool-pwsh': 'Windows PowerShell', 'tool-plugin-manager': 'disabled in the official profile',
  'fs-observation-policy': 'disabled in the official profile; file mutations need no prior read',
  'workspace-dependencies': 'Desktop primary Python runtime',
  'cli-account': 'CLI app plugins do not run in workerd',
  'upstream-skills': 'CLI app upstream skill downloads do not run in workerd',
  'shared-texture': 'Desktop shared-texture preload bridge',
  'tool-session-control': 'disabled in the official profile',
  'mcp-account': 'stdio MCP connector OAuth accounts (Weft uses remote environment MCP settings)',
  'deepseek-chat-import': 'host-wide multi-Session archive import (each Weft Session lives in its own SessionDO)',
};

/** Rows waiting for a Cloudflare service (see docs/architecture/external-services.md). */
export const EXTERNAL: Record<string, string> = {
  'office-kit': 'LibreOffice Container', 'deepseek-account': 'platform OAuth callback', 'llm-deepseek-account': 'platform OAuth callback',
  // Its skills direct the model to office-kit's render, convert and recalculate tools.
  'skill-office': 'LibreOffice Container (office-kit)',
};

/** Rows whose Weft provider does not exist yet. */
export const PENDING: Record<string, string> = {
  // Its checkpoints serve the official session list snapshots and search hydration; Weft's session list is its own
  // DurableSessionIndex and activation replays the log as the original does, so only search would gain.
  'session-projection-cache': 'projection checkpoint records in SessionDO storage (only session search would use them)',
  'action-cards': 'personalized recommendation providers require host profileContext and bundle installation',
  'creation-recommendations': 'personalized page creation requires host profileContext and pluginManager',
  'plugin-recommendations': 'official plugin recommendation installs require host profileContext and pluginManager',
};

/** Browser rows: served by the Boot Graph from the official client builds. */
export const isBrowserRow = (name: string) => /^@deepseek-ai\/dsh-client-/.test(name);

/**
 * Preset-level rows: disabled at the root by the official profile and enabled
 * by Agent presets, which Weft composes through the same Loader.
 */
export const PRESET_ROWS = new Set([
  'tool-bash', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'agent-instructions', 'skill-filesystem', 'tool-skill',
  'command-goal', 'plan-mode', 'compaction-basic', 'command-compact', 'tool-subagent-control',
  'tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow', 'tool-result-pruner', 'tool-todo', 'tool-goal', 'tool-web',
  'tool-registry-ptc',
]);

/**
 * Deployment facts for `!!js` expressions on loaded rows: workerd evaluates no
 * dynamic code, so each expression is replaced by the value it has in a Weft
 * deployment, with that reason.
 */
export const RESOLVED_CONFIG: Record<string, {config: Record<string, unknown>; reason: string}> = {};

/** The overlay patches: loaded rows take their resolved configuration; every other row is disabled. */
export function overlayPatches(rows: readonly {id: string; name: string}[]): PatchOptions[] {
  return rows.flatMap((row): PatchOptions[] => !Object.hasOwn(LOADED, row.id) ? [{id: row.id, disabled: true}]
    : Object.hasOwn(RESOLVED_CONFIG, row.id) ? [{id: row.id, config: structuredClone(RESOLVED_CONFIG[row.id]!.config)}] : []);
}
