import {resolve} from 'node:path';

/** Filter native workspace sessions by the Runtime API's visibility. */
export const runtimeSessionVisibilityPlatform = {
  name: 'weft-runtime-session-visibility',
  transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx')) return null;
    const component = resolve(import.meta.dirname, '../apps/web/src/official/runtime-sessions.tsx');
    const replacements = [
      ['IconWorkspaceTreeOutlineRegular, Menu, Tooltip,', 'IconWorkspaceTreeOutlineRegular, IconWindowOutlineRegular, IconTerminalOutlineRegular, Menu, Tooltip,'],
      ['function ViewOptionsMenu({ groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, t }: {', 'function ViewOptionsMenu({ groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, runtimeVisibility, onVisibilityPick, t }: {'],
      ["  t: WorkspaceBrowserProps['t']\n}) {", "  runtimeVisibility: SessionVisibility\n  onVisibilityPick: (value: SessionVisibility) => void\n  t: WorkspaceBrowserProps['t']\n}) {\n  const visibilityLabels = runtimeVisibilityLabels(t('section.sessions') === '会话')"],
      ["if (id === 'workspace' || id === 'workspace-tree' || id === 'flat') onGroupPick(id)", "if (id === 'workbench' || id === 'headless') onVisibilityPick(id)\n    else if (id === 'workspace' || id === 'workspace-tree' || id === 'flat') onGroupPick(id)"],
      ['}, [onArchivedFilterPick, onGroupPick, onOrderPick])', '}, [onArchivedFilterPick, onGroupPick, onOrderPick, onVisibilityPick])'],
      ["{ id: 'only-archived', label: t('viewOptions.onlyArchived'), icon: <IconArchiveCheckOutlineRegular /> },\n      ]}", `{ id: 'only-archived', label: t('viewOptions.onlyArchived'), icon: <IconArchiveCheckOutlineRegular /> },
        { type: 'separator' as const, id: 'visibility-separator' },
        { type: 'label' as const, id: 'session-visibility', text: visibilityLabels.visibility },
        { id: 'workbench', label: visibilityLabels.workbench, icon: <IconWindowOutlineRegular /> },
        { id: 'headless', label: visibilityLabels.headless, icon: <IconTerminalOutlineRegular /> },
      ]}`],
      ['selectedIds={[\n        groupBy,', 'selectedIds={[\n        runtimeVisibility,\n        groupBy,'],
      ['const list = useSessions(state => state)', `const list = useSessions(state => state)
  const [runtimeVisibility, selectRuntimeVisibility] = useRuntimeVisibility()
  const runtimeSessions = useRuntimeSessions(runtimeVisibility)
  const visibleList = useMemo(() => filterRuntimeSessions(list, runtimeVisibility, runtimeSessions.data?.nativeIds), [list, runtimeVisibility, runtimeSessions.data?.nativeIds])
  const chinese = t('section.sessions') === '会话'`],
      ['<ViewOptionsMenu\n              groupBy={groupBy}', '<ViewOptionsMenu\n              runtimeVisibility={runtimeVisibility}\n              onVisibilityPick={selectRuntimeVisibility}\n              groupBy={groupBy}'],
      ['function SearchResults({\n  useSessions,', 'function SearchResults({\n  list,'],
      ["Pick<WorkspaceBrowserProps, 'useSessions' | 'useSessionStatus' | 'open' | 't' | 'usePanelInfo' | 'useSessionAccess'> & {", "Pick<WorkspaceBrowserProps, 'useSessionStatus' | 'open' | 't' | 'usePanelInfo' | 'useSessionAccess'> & {\n  list: SessionListState"],
      ['  const list = useSessions(s => s)\n', ''],
      ['useSessions={useSessions}', 'list={visibleList}'],
      ['list={list}\n                sessionIds={orderedFlatSessionIds}', 'list={visibleList}\n                sessionIds={orderedFlatSessionIds}'],
      ['list={list}\n                shortcuts={shortcuts}', 'list={visibleList}\n                shortcuts={shortcuts}'],
      ['startSession={startSession}\n                open={guardedOpen}', "startSession={(...args) => {selectRuntimeVisibility('workbench'); startSession(...args)}}\n                open={guardedOpen}"],
      ["    startSession(workspaceId, { clearPreviousDraft: false })\n  }, [closeAddWorkspace, startSession])", "    selectRuntimeVisibility('workbench')\n    startSession(workspaceId, { clearPreviousDraft: false })\n  }, [closeAddWorkspace, startSession, selectRuntimeVisibility])"],
      ['            ))}\n      </div>\n\n      {workspaceActionRequest', `            ))}
        {wide && runtimeVisibility === 'headless' && <HeadlessSessionList runtime={runtimeSessions} query={normalizedQuery} chinese={chinese} />}
      </div>

      {workspaceActionRequest`],
    ];
    for (const [before, after] of replacements) {
      if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) throw new Error('Upstream workspace browser changed; review Runtime Session visibility integration');
      source = source.replace(before, after);
    }
    return {code: `import {HeadlessSessionList, useRuntimeVisibility, useRuntimeSessions, filterRuntimeSessions, runtimeVisibilityLabels, type SessionVisibility} from ${JSON.stringify(component)};\n${source}`, map: null};
  },
};
