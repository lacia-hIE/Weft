import {resolve} from 'node:path';

/** Add the cloud Runtime API's read-only sessions to the official workspace browser. */
export const runtimeSessionVisibilityPlatform = {
  name: 'weft-runtime-session-visibility',
  transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx')) return null;
    const component = resolve(import.meta.dirname, '../apps/web/src/official/runtime-sessions.tsx');
    const replacements = [
      ['const list = useSessions(state => state)', `const list = useSessions(state => state)
  const [runtimeVisibility, selectRuntimeVisibility] = useRuntimeVisibility()
  const chinese = t('section.sessions') === '会话'`],
      ["if (normalizedQuery === '') {\n      setRemoteSearch", "if (runtimeVisibility === 'headless' || normalizedQuery === '') {\n      setRemoteSearch"],
      ['}, [normalizedQuery, searchSessions])', '}, [normalizedQuery, searchSessions, runtimeVisibility])'],
      ["{groupBy === 'flat' ? t('section.sessions') : t('section.workspaces')}", "{runtimeVisibility === 'headless' || groupBy === 'flat' ? t('section.sessions') : t('section.workspaces')}"],
      ['{wide && (\n            <ViewOptionsMenu', "{wide && runtimeVisibility === 'workbench' && (\n            <ViewOptionsMenu"],
      ['{directoryFlowAvailable && (\n            <Tooltip', "{directoryFlowAvailable && runtimeVisibility === 'workbench' && (\n            <Tooltip"],
      ["{/* Always-mounted seat keeps the region's flex slot", `{wide && <RuntimeVisibilitySelect visibility={runtimeVisibility} select={selectRuntimeVisibility} chinese={chinese} />}

      {/* Always-mounted seat keeps the region's flex slot`],
      ["{wide && (normalizedQuery !== ''", "{wide && (runtimeVisibility === 'headless' ? <HeadlessSessionList query={normalizedQuery} chinese={chinese} /> : normalizedQuery !== ''"],
    ];
    for (const [before, after] of replacements) {
      if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) throw new Error('Upstream workspace browser changed; review Runtime Session visibility integration');
      source = source.replace(before, after);
    }
    return {code: `import {RuntimeVisibilitySelect, HeadlessSessionList, useRuntimeVisibility} from ${JSON.stringify(component)};\n${source}`, map: null};
  },
};
