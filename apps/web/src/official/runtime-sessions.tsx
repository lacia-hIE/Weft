import {useEffect, useState} from 'react';
import {Modal, Button} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type {RuntimeSessionRecord, RuntimeRunRecord, RuntimeEvent, SessionVisibility} from '../../../../packages/runtime-protocol/src/contracts.ts';
import './runtime-sessions.css';

const zh = {visibility: '可见性', workbench: 'Workbench（工作台）', headless: 'Headless（只读）', loading: '正在加载…', empty: '暂无 Headless 会话', noMatches: '无匹配会话', untitled: '未命名会话', close: '关闭', readOnly: 'Headless 会话 · 只读', runs: '运行记录', noRuns: '暂无运行记录', input: '输入', output: '输出', events: '事件日志', more: '加载更多事件', noEvents: '暂无事件', failed: '加载失败', refresh: '刷新', status: {queued: '排队中', running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消'}};
const en: typeof zh = {visibility: 'Visibility', workbench: 'Workbench', headless: 'Headless (read-only)', loading: 'Loading…', empty: 'No headless sessions', noMatches: 'No matching sessions', untitled: 'Untitled session', close: 'Close', readOnly: 'Headless session · Read-only', runs: 'Runs', noRuns: 'No runs yet', input: 'Input', output: 'Output', events: 'Event log', more: 'Load more events', noEvents: 'No events yet', failed: 'Unable to load', refresh: 'Refresh', status: {queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled'}};
type Copy = typeof zh;
const storageKey = 'weft.sessionVisibility';

export function useRuntimeVisibility() {
  const [visibility, setVisibility] = useState<SessionVisibility>(() => {
    try {return localStorage.getItem(storageKey) === 'headless' ? 'headless' : 'workbench';}
    catch {return 'workbench';}
  });
  const select = (value: SessionVisibility) => {
    setVisibility(value);
    try {localStorage.setItem(storageKey, value);} catch { /* Persistence is optional. */ }
  };
  return [visibility, select] as const;
}

export function RuntimeVisibilitySelect({visibility, select, chinese}: {visibility: SessionVisibility; select(value: SessionVisibility): void; chinese: boolean}) {
  const t = chinese ? zh : en;
  return <label className="weft-runtime-visibility">
    <span>{t.visibility}</span>
    <select aria-label={t.visibility} value={visibility} onChange={event => select(event.target.value === 'headless' ? 'headless' : 'workbench')}>
      <option value="workbench">{t.workbench}</option>
      <option value="headless">{t.headless}</option>
    </select>
  </label>;
}

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(new URL(path, document.baseURI), {signal});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as T;
}

function usePolling<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await read<T>(path, abort.signal);
        if (!abort.signal.aborted) {setData(next); setError(false);}
      } catch {
        if (!abort.signal.aborted) setError(true);
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(load, 4000);
      }
    }
    void load();
    return () => {abort.abort(); clearTimeout(timer);};
  }, [path]);
  return {data, error};
}

function displayTitle(session: RuntimeSessionRecord, t: Copy) {
  return session.title || `${t.untitled} · ${session.id}`;
}

export function HeadlessSessionList({query, chinese}: {query: string; chinese: boolean}) {
  const t = chinese ? zh : en;
  const {data, error} = usePolling<{sessions: RuntimeSessionRecord[]}>('runtime-sessions');
  const [selected, setSelected] = useState<RuntimeSessionRecord>();
  const needle = query.toLocaleLowerCase();
  const sessions = data?.sessions.filter(session => `${session.title ?? ''} ${session.id}`.toLocaleLowerCase().includes(needle));
  return <div className="weft-runtime-sessions">
    {error && <p role="alert">{t.failed}</p>}
    {!data && !error && <p role="status">{t.loading}</p>}
    {sessions?.length === 0 && <p>{query ? t.noMatches : t.empty}</p>}
    {sessions?.map(session => <button className="weft-runtime-session-row" type="button" key={session.id} onClick={() => setSelected(session)}>
      <span>{displayTitle(session, t)}</span>
      <small>{new Date(session.updatedAt).toLocaleString()}</small>
    </button>)}
    {selected && <HeadlessSessionDetail key={selected.id} session={selected} close={() => setSelected(undefined)} t={t}/>}
  </div>;
}

function HeadlessSessionDetail({session, close, t}: {session: RuntimeSessionRecord; close(): void; t: Copy}) {
  const path = `runtime-sessions/${encodeURIComponent(session.id)}`;
  const {data, error} = usePolling<{session: RuntimeSessionRecord; runs: RuntimeRunRecord[]}>(path);
  const [showEvents, setShowEvents] = useState(false);
  return <Modal open onClose={close} title={displayTitle(data?.session ?? session, t)} closeLabel={t.close} description={t.readOnly} className="weft-runtime-detail">
    <div className="weft-runtime-detail-scroll">
      <small>{session.id}</small>
      <h3>{t.runs}</h3>
      {error && <p role="alert">{t.failed}</p>}
      {!data && !error && <p role="status">{t.loading}</p>}
      {data?.runs.length === 0 && <p>{t.noRuns}</p>}
      {data?.runs.map(run => <article className="weft-runtime-run" key={run.id}>
        <header><strong>{t.status[run.status]}</strong><small>{new Date(run.createdAt).toLocaleString()}</small></header>
        <small>{t.input}</small><p>{run.input}</p>
        {run.outputText !== undefined && <><small>{t.output}</small><p>{run.outputText}</p></>}
        {run.error && <p role="alert">{run.error.message}</p>}
      </article>)}
      <Button variant="outline" onClick={() => setShowEvents(value => !value)}>{t.events}</Button>
      {showEvents && <EventLog path={`${path}/events`} t={t}/>}
    </div>
  </Modal>;
}

function EventLog({path, t}: {path: string; t: Copy}) {
  const [events, setEvents] = useState<RuntimeEvent[]>([]);
  const [cursor, setCursor] = useState(-1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [request, setRequest] = useState({after: -1, count: 0});
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError(false);
    void read<{events: RuntimeEvent[]; lastSeq: number}>(`${path}?afterSeq=${request.after}`, abort.signal).then(page => {
      if (abort.signal.aborted) return;
      setEvents(previous => [...previous, ...page.events]);
      setCursor(page.lastSeq);
      setHasMore(page.events.length >= 200);
    }).catch(() => {if (!abort.signal.aborted) setError(true);}).finally(() => {if (!abort.signal.aborted) setLoading(false);});
    return () => abort.abort();
  }, [path, request]);
  return <section className="weft-runtime-events">
    {events.map((event, index) => <details key={index}><summary>{event.type}</summary><pre>{JSON.stringify(event, null, 2)}</pre></details>)}
    {loading && <p role="status">{t.loading}</p>}
    {error && <p role="alert">{t.failed}</p>}
    {!loading && !error && !events.length && <p>{t.noEvents}</p>}
    <Button variant="outline" disabled={loading} onClick={() => setRequest(previous => ({after: cursor, count: previous.count + 1}))}>{hasMore ? t.more : t.refresh}</Button>
  </section>;
}
