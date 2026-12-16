import upstream from '../../../upstream.lock.json';

/**
 * Exact source transitions reviewed against the V4 log, preset and tool contracts.
 * DSH 0.3.0-rc.2 changes tool registries (`tool-executor-*` → `tool-registry-*`),
 * session construction/state (`dsh-session-store`, `dsh-session-data`), models and
 * desktop-file Remote namespaces, and document tools (`tool-office` → `tool-document`).
 * Earlier 0.2.2 and 0.2.1 revisions keep readable V4 history but do not execute on
 * 0.3.0-rc.2; custom presets migrate and republish for the current runtime.
 */
const reviewedSources:Readonly<Record<string,readonly string[]>>={};
export function supportsAgentRuntime(source:string):boolean {
  return source===upstream.commit || reviewedSources[upstream.commit]?.includes(source)===true;
}
