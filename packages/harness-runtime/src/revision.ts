import upstream from '../../../upstream.lock.json';

/**
 * Exact source transitions reviewed against the V4 log, preset and tool contracts.
 * DSH 0.3.0-rc.2 changes tool registries (`tool-executor-*` → `tool-registry-*`),
 * session construction/state (`dsh-session-store`, `dsh-session-data`), models and
 * desktop-file Remote namespaces, and document tools (`tool-office` → `tool-document`).
 * DSH 0.3.0-rc.4 and 0.3.0-rc.5 keep the V4 log, session, persistence, and tool
 * contracts compatible with 0.3.0-rc.2 (rc.4 adds blocking user-question timeout
 * endpoints, optional `working-directory-context.required`, `tool-registry-native.allow`,
 * and optional runtime bash `description`; rc.5 mirrors optional runtime `description`
 * in `tool-pwsh` and refines backgrounded shell cards in `ui-tool`), so 0.3.0-rc.2
 * and 0.3.0-rc.4 revisions continue running on 0.3.0-rc.5.
 * Earlier 0.2.2 and 0.2.1 revisions keep readable V4 history but do not execute;
 * custom presets migrate and republish for the current runtime.
 */
const reviewedSources:Readonly<Record<string,readonly string[]>>={
  // dsh-v0.3.0-rc.5 ← dsh-v0.3.0-rc.4, dsh-v0.3.0-rc.2
  '42235f1263a2e7bd2e07617d27f498dcbb77a261':[
    '22a53e17f6b4c38096bfa655da76c46f2f9887b3',
    '3c8592f5417a5cb74e52832ac656260f3a3b58ee',
  ],
};
export function supportsAgentRuntime(source:string):boolean {
  return source===upstream.commit || reviewedSources[upstream.commit]?.includes(source)===true;
}
