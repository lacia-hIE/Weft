import React from 'react';
import {qrSvg} from './qr.js';
import {zh, en} from './client-locales.js';
import {WeixinLogoGlyph, FeishuLogoGlyph, QqLogoGlyph, EmailLogoGlyph} from './channel-logos.js';
import {installSessionChannelLogos} from './session-channel-logos.js';
import {AccessSettings, ContextSettings, ModelSettings} from './bot-settings.js';
import {validateAccessPolicy} from './reference/access-policy.mjs';
import {validateContextEnhancementConfig} from './reference/context-enhancement.mjs';
import {WorkspaceField, workspaceDirectories} from './workspace-picker.js';
import {PresetSelect, agentPresets} from './presets.js';
import './client.css';

const h = React.createElement;
const NS = 'weft.im', PACKAGE = '@weft/dsh-im';
const channels = ['weixin', 'feishu', 'qq', 'email'];
const logos = {weixin: WeixinLogoGlyph, feishu: FeishuLogoGlyph, qq: QqLogoGlyph, email: EmailLogoGlyph};
const namespace = channel => `installed/${PACKAGE}/im-${channel}`;
const secretFields = ['appSecret', 'verificationToken', 'encryptKey', 'imapPassword', 'smtpPassword'];
const keyField = channel => channel === 'weixin' ? 'loginKey' : 'managementKey';
/** Entry fields shared by every bot of a channel; all other fields belong to one bot. */
const entryFields = ['loginKey', 'managementKey'];
/** Settings path of a field: the first bot (`bot` null) keeps its fields at the top level, an added bot under `bots`. */
const pathOf = (bot, field) => bot && !entryFields.includes(field) ? ['bots', bot, field] : [field];
const botValue = (bot, value) => (bot ? value?.bots?.[bot] : value) ?? {};
const newBotKey = channel => `${channel}_${Array.from(crypto.getRandomValues(new Uint8Array(3)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
const configuredOf = (channel, value) => value?.accountConfigured ?? (channel === 'weixin' ? !!value?.enabled : !!(value?.appId || value?.address));

/** The deployment mount identifies the tenant and the selected environment. */
export function hookBase(base = document.baseURI) {
  const url = new URL(base);
  const match = /^\/v1\/tenants\/([^/]+)\/environments\/([^/]+)\/native\//.exec(url.pathname);
  if (!match) throw new Error('IM configuration requires a Weft environment');
  return `${url.origin}/v1/plugin-hooks/${match[1]}/${match[2]}/${encodeURIComponent(PACKAGE)}`;
}

export const name = 'dsh-im-settings';
export const inject = ['slots', 'locale', 'configForms', 'sessions', 'uiWorkspace'];
export function apply(ctx) {
  const requested=new URL(location.href).searchParams.get('weft-session');
  if(requested&&requested.length<=256)ctx.effect(()=>{
    const abort=new AbortController();void ctx.sessions.refresh().then(()=>{
      if(abort.signal.aborted||!ctx.sessions.list.getSnapshot().byId[requested])return;
      ctx.uiWorkspace.openSession(requested);const url=new URL(location.href);url.searchParams.delete('weft-session');history.replaceState(history.state,'',url);
    }).catch(()=>{});return()=>abort.abort();
  },'dsh-im question Session navigation');
  ctx.effect(() => installSessionChannelLogos(), 'dsh-im Session channel logos');
  ctx.effect(() => ctx.locale.register(NS, {zh, en}), 'dsh-im dictionaries');
  const forms = Object.fromEntries(channels.map(channel => [channel, {
    scope: ctx.configForms.get(namespace(channel)),
    hasSecret: path => ctx.configForms.describe().getSnapshot().view?.namespaces.find(row => row.ns === namespace(channel))?.secrets
      ?.some(secret => secret.path.length === path.length && secret.path.every((key, index) => key === path[index]) && secret.set) === true,
  }]));
  const core = ctx.configForms.get(`installed/${PACKAGE}/im-core`);
  const directories = workspaceDirectories(ctx), presets = agentPresets(ctx);
  ctx.slots.inject('settings.section', () => ctx.slots.register({name: 'settings.section', id: 'weft-im', order: 21,
    label: () => ctx.locale.bind(NS)('title'), locale: NS}, ({t}) => h(ImSettings, {forms, core, directories, presets, t})));
  ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({name: 'plugins.detail.section', id: 'weft-im', order: 20, locale: NS},
    ({subject, t}) => subject.kind === 'bundle' && subject.pkg?.name === PACKAGE ? h(ImSettings, {forms, core, directories, presets, t}) : null));
}

function Action({children, kind = 'secondary', className = '', ...props}) {
  return h('button', {...props, type: 'button', className: `im-button ${className}`, 'data-kind': kind}, children);
}
function Icon({kind, size = 16}) {
  const paths = {qr: 'M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM15 15h2v2h-2zM19 15h2v6h-2zM15 19h2v2h-2z',
    key: 'M10 12a4 4 0 1 1-4-4 4 4 0 0 1 4 4Zm0 0h11m-3 0v3m-4-3v3',
    settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4',
    back: 'm14 5-7 7 7 7', refresh: 'M20 7V3m0 0h-4m4 0-3 3a8 8 0 1 0 3 8'};
  return h('svg', {width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true}, h('path', {d: paths[kind] ?? paths.settings}));
}
function Logo({channel, large = false}) {
  return h('span', {className: `dim-logo im-logo-${channel}${large ? ' im-logo-large' : ''}`, 'aria-hidden': true}, h(logos[channel]));
}
function Notice({error, children}) {return children ? h('p', {className: error ? 'im-notice im-error' : 'im-notice', role: error ? 'alert' : 'status'}, children) : null;}
function Field({label, value, onChange, secret, ...props}) {
  return h('label', {className: 'dim-credentialField'}, h('span', null, label),
    h('input', {...props, type: secret ? 'password' : 'text', autoComplete: 'off', value: value ?? '', onChange: onChange ? event => onChange(event.target.value) : undefined}));
}

function useSnapshot(scope) {
  return React.useSyncExternalStore(React.useCallback(fn => scope.subscribe(fn), [scope]), React.useCallback(() => scope.getSnapshot(), [scope]));
}

/**
 * Atomic, revision-fenced edits retain drafts on a refused write and never replay redacted secrets.
 * `bot` names an added bot whose fields live under `bots`; null edits the entry's top-level fields.
 */
function useForm(scope, t, bot = null) {
  const snapshot = useSnapshot(scope);
  const [draft, setDraft] = React.useState({}), revision = React.useRef();
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(), [message, setMessage] = React.useState();
  const lock = React.useRef(false);
  const edit = (field, value) => {revision.current ??= snapshot.revision; setDraft(previous => ({...previous, [field]: value})); setMessage(undefined);};
  const discard = () => {setDraft({}); revision.current = undefined; setError(undefined); setMessage(undefined);};
  const commit = async (patch = {}, includeDraft = true) => {
    if (lock.current) return false;
    lock.current = true; setBusy(true); setError(undefined); setMessage(undefined);
    try {
      const values = {...(includeDraft ? draft : {}), ...patch};
      if (values.allowedSenders) values.allowedSenders = [...new Set(values.allowedSenders.map(value => value.trim()).filter(Boolean))];
      if (values.accessPolicy != null) values.accessPolicy = validateAccessPolicy(values.accessPolicy);
      if (values.contextEnhancement) values.contextEnhancement = validateContextEnhancementConfig(values.contextEnhancement);
      if (includeDraft) for (const field of secretFields) if (values[field] === '') delete values[field];
      const ops = Object.entries(values).map(([field, value]) => ({op: 'set', path: pathOf(bot, field), value}));
      if (ops.length && !await scope.mutate(ops, includeDraft ? revision.current ?? snapshot.revision : scope.getSnapshot().revision)) throw new Error(t('failed'));
      if (includeDraft) {setDraft({}); revision.current = undefined; setMessage(t('saved'));}
      return true;
    } catch (reason) {setError(reason instanceof Error ? reason.message : String(reason)); return false;}
    finally {lock.current = false; setBusy(false);}
  };
  const current = botValue(bot, snapshot.value);
  return {snapshot, current, draft, value: {...current, ...draft}, dirty: Object.keys(draft).length > 0, busy, error, message, edit, discard, commit, setError};
}

function ImSettings({forms, core, directories, presets, t}) {
  const [selected, setSelected] = React.useState('weixin');
  const id = React.useId();
  const select = channel => setSelected(channel);
  const navigate = event => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = channels.indexOf(selected);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? channels.length - 1 : (index + (['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1) + channels.length) % channels.length;
    select(channels[next]); document.getElementById(`${id}-tab-${channels[next]}`)?.focus();
  };
  return h('section', {className: 'weft-im dim-page', 'aria-label': t('title')},
    h('header', {className: 'dim-title'},
      h('div', {className: 'dim-brand'}, h('div', {className: 'dim-brandHeading'}, h('strong', {className: 'dim-brandName'}, 'DSH-IM'), h('span', {className: 'dim-brandVersion'}, 'v0.10.0')), h('p', null, t('tagline'))),
      h('div', {className: 'im-title-actions'},
        h('a', {href: 'https://github.com/xmanrui/dsh-im', target: '_blank', rel: 'noopener noreferrer', className: 'im-help'}, t('help')),
        h(Action, {'aria-label': t('generalSettings'), 'aria-pressed': selected === 'general', onClick: () => setSelected(selected === 'general' ? 'weixin' : 'general')}, h(Icon, {kind: 'settings'})))),
    h('div', {className: 'dim-layout'},
      h('nav', {className: 'dim-rail', role: 'tablist', 'aria-label': t('navigation'), 'aria-orientation': 'vertical', onKeyDown: navigate}, channels.map(channel => h('button', {
        key: channel, type: 'button', role: 'tab', className: 'dim-channel', id: `${id}-tab-${channel}`, tabIndex: selected === channel ? 0 : -1,
        'aria-selected': selected === channel, 'aria-controls': `${id}-panel-${channel}`, onClick: () => select(channel)},
      h(Logo, {channel}), h('span', {className: 'dim-channelCopy'}, h('strong', null, t(channel)))))),
      h('div', {className: 'dim-divider', 'aria-hidden': true}),
      h('div', {className: 'dim-panel'},
        channels.map(channel => h('div', {key: channel, id: `${id}-panel-${channel}`, role: 'tabpanel', hidden: selected !== channel, 'aria-labelledby': `${id}-tab-${channel}`},
          h(Channel, {channel, editor: forms[channel], active: selected === channel, directories, presets, t}))),
        selected === 'general' ? h(GeneralSettings, {scope: core, presets, t}) : null)));
}

/** One management request to a bot's routes; `route` is the bot's local key. */
async function channelRequest(base, channel, route, key, path, method, t, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const response = await fetch(`${base}/${route}/${path}`, {method, headers: {authorization: `Bearer ${key}`}, cache: 'no-store', ...(signal ? {signal} : {})});
    if ([403, 404, 503].includes(response.status) && attempt < 8) {
      await new Promise((resolve, reject) => {
        const done = () => {signal?.removeEventListener('abort', stop); resolve();};
        const timer = setTimeout(done, 500);
        const stop = () => {clearTimeout(timer); reject(signal.reason);};
        signal?.addEventListener('abort', stop, {once: true});
      });
      continue;
    }
    if (!response.ok) throw new Error(t(path === 'catalog' ? 'catalogFailed' : response.status === 502 && channel !== 'weixin' ? 'credentialsFailed' : 'routeFailed'));
    return response.json();
  }
}

/**
 * A channel's bots: the first bot at the entry's top level, then added bots.
 * Every bot of the channel uses the entry's management capability, so it is held here.
 */
function Channel({channel, editor, active, directories, presets, t}) {
  const snapshot = useSnapshot(editor.scope);
  const [access, setAccess] = React.useState(), [adding, setAdding] = React.useState();
  const added = Object.keys(snapshot.value?.bots ?? {});
  // A new bot is shown before its first save; once saved it is one of the entry's bots.
  React.useEffect(() => {if (adding && added.includes(adding)) setAdding(undefined);}, [adding, added.join()]);
  if (snapshot.status !== 'ready') return h(Notice, null, t('unavailable'));
  const firstConfigured = configuredOf(channel, snapshot.value);
  const count = [snapshot.value, ...added.map(key => snapshot.value.bots[key])].filter(value => configuredOf(channel, value)).length;
  const bots = [...added, ...(adding && !added.includes(adding) ? [adding] : [])];
  const shared = {channel, editor, active, directories, presets, access, setAccess, t};
  return h('div', {className: 'dim-channelPage'},
    firstConfigured ? h('div', {className: 'im-channel-toolbar'},
      h(Action, {kind: 'primary', disabled: !!adding || !snapshot.writable, onClick: () => setAdding(newBotKey(channel))}, t('addBot')),
      h('span', {className: 'im-count'}, t('botCount', {count: String(count)}))) : null,
    h(Bot, {...shared, bot: null, others: added.length > 0}),
    bots.map(key => h(Bot, {...shared, key, bot: key, others: true, onDiscard: key === adding ? () => setAdding(undefined) : undefined})));
}

/** One bot of a channel; `bot` is an added bot's local key, or null for the first bot. */
function Bot({channel, bot, others, onDiscard, editor, active, access, setAccess, directories, presets, t}) {
  const form = useForm(editor.scope, t, bot);
  const route = bot ?? channel;
  const [view, setView] = React.useState('list'), [settingsTab, setSettingsTab] = React.useState('general');
  const [status, setStatus] = React.useState(), [checkedAt, setCheckedAt] = React.useState();
  const [catalog, setCatalog] = React.useState(), [consumers, setConsumers] = React.useState();
  const [working, setWorking] = React.useState(false), [removing, setRemoving] = React.useState(false), [copied, setCopied] = React.useState(false);
  const task = React.useRef(), locked = React.useRef(false);
  const hydrated = React.useRef(false);
  const [generation, setGeneration] = React.useState(0);
  const id = React.useId();
  const {snapshot, current, value, draft} = form;
  const base = hookBase();
  const configured = configuredOf(channel, current);
  const enabled = !!current.enabled;
  const busy = working || form.busy, disabled = busy || !snapshot.writable || snapshot.status !== 'ready';
  const state = !enabled ? 'disabled' : status?.state ?? 'unchecked';
  const connected = state === 'online';
  const hasSecret = field => editor.hasSecret(pathOf(bot, field));
  const reset = () => {form.discard(); setView('list');};
  React.useEffect(() => () => task.current?.abort(), []);
  // Polling belongs to the selected panel; only poll while login/connection is in progress so idle environments can hibernate.
  React.useEffect(() => {
    if (!active || !access || !enabled || working || channel !== 'weixin' && current.connectionMode !== 'qr') return;
    const abort = new AbortController(); let timer; let needsPoll = true;
    const schedule = delay => {
      clearTimeout(timer);
      if (abort.signal.aborted || !needsPoll || document.hidden) return;
      timer = setTimeout(read, delay);
    };
    const read = async () => {
      try {
        const next = await channelRequest(base, channel, route, access, 'status', 'GET', t, abort.signal);
        if (abort.signal.aborted) return;
        if (channel !== 'weixin' && next.botId && !botValue(bot, editor.scope.getSnapshot().value).accountConfigured) await form.commit({accountConfigured: true}, false);
        setStatus(next); setCheckedAt(Date.now());
        if (next.state === 'online') setView(previous => previous === 'scan' ? 'list' : previous);
        needsPoll = ['login', 'connecting'].includes(next.state);
        if (needsPoll) schedule(2000);
      } catch (reason) {needsPoll = false; if (!abort.signal.aborted) form.setError(reason.message);}
    };
    const onVisibility = () => {if (!document.hidden && needsPoll) schedule(2000); else if (document.hidden) clearTimeout(timer);};
    document.addEventListener('visibilitychange', onVisibility);
    schedule(2000);
    return () => {abort.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility);};
  }, [access, active, enabled, working, generation, base, channel, route, current.connectionMode, t]);

  const perform = async operation => {
    if (locked.current) return;
    locked.current = true; setWorking(true); form.setError(undefined);
    task.current?.abort(); const abort = new AbortController(); task.current = abort;
    try {
      let key = access;
      if (!key || operation === 'scan' && !enabled) {
        key = crypto.randomUUID() + crypto.randomUUID();
        if (!await form.commit({[keyField(channel)]: key, ...(operation === 'scan' ? {enabled: true, accountConfigured: channel === 'weixin' || current.connectionMode === 'qr' && configured, ...(channel !== 'weixin' ? {connectionMode: 'qr'} : {})} : {})}, false)) return;
        setAccess(key);
      }
      if (operation === 'scan' && channel !== 'weixin' && (current.connectionMode !== 'qr' || !enabled)) {
        if (!await form.commit({connectionMode: 'qr', enabled: true, accountConfigured: current.connectionMode === 'qr' && configured}, false)) return;
      }
      const next = await channelRequest(base, channel, route, key, operation === 'catalog' || operation === 'consumers' ? operation : operation === 'scan' ? 'login?reset=1' : operation === 'cancel' ? 'cancel' : operation === 'remove' ? 'disconnect' : 'status', ['check', 'catalog', 'consumers'].includes(operation) ? 'GET' : 'POST', t, abort.signal);
      if (abort.signal.aborted) return;
      if (operation === 'catalog') {setCatalog(next); return;}
      if (operation === 'consumers') {setConsumers(next.consumers ?? []); return;}
      if (operation === 'remove') {
        setStatus(undefined);
        // An added bot leaves the entry; the first bot keeps its slot, and the shared capability while other bots use it.
        const removed = bot
          ? await editor.scope.mutate([{op: 'unset', path: ['bots', bot]}], editor.scope.getSnapshot().revision)
          : await form.commit({enabled: false, accountConfigured: false, displayName: '', ...(others ? {} : {[keyField(channel)]: ''}), ...(channel === 'weixin' ? {} : channel === 'email' ? {address: '', imapPassword: '', smtpPassword: ''} : {appId: '', appSecret: '', ...(channel === 'feishu' ? {verificationToken: '', encryptKey: ''} : {})})}, false);
        if (!removed) throw new Error(t('failed'));
        if (!others) setAccess(undefined);
        setRemoving(false); reset();
        return;
      }
      setStatus(next); setCheckedAt(Date.now()); setGeneration(value => value + 1);
      if (channel !== 'weixin' && next.botId && !current.accountConfigured) await form.commit({accountConfigured: true}, false);
      if (operation === 'scan') setView(next.state === 'online' ? 'list' : 'scan');
      if (operation === 'cancel') setView('list');
    } catch (reason) {if (!abort.signal.aborted) {if (operation === 'check') setStatus({state: 'error'}); form.setError(reason instanceof Error ? reason.message : String(reason));}}
    finally {locked.current = false; setWorking(false);}
  };
  // A scan may finish while the page is closed. Recover the stored identity
  // through a fresh capability without exposing credentials to the browser.
  React.useEffect(() => {
    if (!active || hydrated.current || access || working || form.busy || !enabled || snapshot.status !== 'ready' || !snapshot.writable || current.connectionMode !== 'qr') return;
    hydrated.current = true; void perform('check');
  }, [active, access, working, form.busy, enabled, snapshot.status, snapshot.writable, current.connectionMode]);
  const bind = async event => {
    event.preventDefault();
    if (channel === 'email') {
      if (!value.address?.trim() || !value.imapHost?.trim() || !value.smtpHost?.trim() || ['imap', 'smtp'].some(prefix => !value[prefix + 'Password'] && !hasSecret(prefix + 'Password'))) {form.setError(t('emailMissing')); return;}
      if (await form.commit({enabled: true, accountConfigured: true})) {setStatus(undefined); setView('list');}
      return;
    }
    if (!value.appId?.trim() || !value.appSecret && !(configured && hasSecret('appSecret')) || channel === 'feishu' && !value.verificationToken && !(configured && hasSecret('verificationToken'))) {form.setError(t('missing')); return;}
    if (await form.commit({enabled: true, accountConfigured: true, connectionMode: 'manual'})) {setStatus(undefined); setView('list');}
  };
  const saveSettings = async event => {event.preventDefault(); if (await form.commit()) setStatus(undefined);};
  const field = (name, secret = false) => h(Field, {key: name, label: t(name), disabled, secret, value: secret ? draft[name] ?? '' : value[name] ?? '', placeholder: secret ? t('secretHint') : '', onChange: text => form.edit(name, text)});
  const scan = channel === 'email' ? null : h(Action, {kind: 'primary', disabled: disabled || form.dirty, onClick: () => void perform('scan')}, h(Icon, {kind: 'qr'}), t(configured ? 'rescan' : 'scan'));
  const manual = h(Action, {disabled, 'aria-pressed': view === 'manual', onClick: async () => {if (view === 'manual') reset(); else {if (view === 'scan') await perform('cancel'); setView('manual');}}}, h(Icon, {kind: 'key'}), t(view === 'manual' ? 'hideCredentials' : 'manual'));
  const weixinInterval = channel === 'weixin' ? Number(current.pollIntervalSeconds ?? 180) : 0;
  const weixinAdaptive = channel === 'weixin' && current.adaptivePolling !== false && weixinInterval > 5;
  const transportText = channel === 'weixin' && weixinAdaptive
    ? t('weixinAdaptiveTransport').replace('{seconds}', String(weixinInterval))
    : channel === 'weixin' && weixinInterval > 0
      ? t('weixinScheduledTransport').replace('{seconds}', String(weixinInterval))
      : t(channel === 'email' ? 'emailTransport' : channel === 'weixin' ? 'weixinTransport' : current.connectionMode === 'qr' ? 'websocketTransport' : 'callbackTransport');
  const tabs = ['general', 'access', 'context', ...(channel === 'feishu' ? ['groupSettings'] : [])];
  const name = value.displayName || t(channel);
  return h('div', {className: 'dim-botPage'},
    configured ? h('div', {className: 'im-channel-toolbar'}, h('div', {className: 'im-bind-actions'}, scan, channel !== 'weixin' ? manual : null)) : null,
    view === 'manual' ? h('section', {className: 'dim-surfaceCard dim-credentialPanel', 'aria-label': t('manualTitle')},
      h('h3', {className: 'dim-credentialTitle'}, `${t('manualTitle')} · ${name}`), h('p', {className: 'im-description'}, t(`${channel}Guide`)),
      h('form', {className: 'dim-credentialForm', onSubmit: bind},
        channel === 'feishu' ? h('label', {className: 'dim-credentialField im-full'}, t('domain'), h('select', {disabled, value: value.domain || 'feishu', onChange: event => form.edit('domain', event.target.value)}, h('option', {value: 'feishu'}, 'Feishu'), h('option', {value: 'lark'}, 'Lark'))) : null,
        channel === 'email' ? h(EmailCredentials, {value, field, edit: form.edit, disabled, t}) : [field('appId'), field('appSecret', true)], channel === 'feishu' ? [field('verificationToken', true), field('encryptKey', true)] : null,
        channel !== 'email' ? h('div', {className: 'im-full'}, h(Callback, {url: `${base}/${route}`, copied, setCopied, t, onError: form.setError})) : null,
        h('div', {className: 'dim-credentialActions im-actions'}, h('button', {type: 'submit', className: 'im-button', 'data-kind': 'primary', disabled}, t(busy ? 'saving' : 'bind')), h(Action, {disabled, onClick: reset}, t('cancel'))))) : null,
    view === 'scan' ? h(QrPanel, {status, busy, channel, t, onRefresh: () => void perform('scan'), onClose: () => channel === 'weixin' ? setView('list') : void perform('cancel')}) : null,
    view === 'settings' ? h('section', {className: 'im-settings', 'aria-label': t('moreSettings')},
      h('div', {className: 'dim-deliveryHeader'}, h(Action, {onClick: reset, disabled}, h(Icon, {kind: 'back'}), t('back')), h('strong', null, name)),
      h('div', {className: 'dim-botSettingsTabsBar'}, h('div', {className: 'dim-botSettingsTabsList', role: 'tablist', 'aria-label': t('moreSettings')}, tabs.map((tab, index) => h('button', {
        key: tab, type: 'button', role: 'tab', tabIndex: settingsTab === tab ? 0 : -1, className: 'dim-botSettingsTab', 'aria-selected': settingsTab === tab, 'aria-controls': `${id}-${tab}`, id: `${id}-tab-${tab}`, onClick: () => setSettingsTab(tab),
        onKeyDown: event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
          setSettingsTab(tabs[next]); document.getElementById(`${id}-tab-${tabs[next]}`)?.focus();
        }}, t(tab))))),
      h('form', {className: 'dim-botSettingsTabPanel', role: 'tabpanel', id: `${id}-${settingsTab}`, 'aria-labelledby': `${id}-tab-${settingsTab}`, onSubmit: saveSettings},
        settingsTab === 'general' ? [field('displayName'),
          directories.available() ? h(WorkspaceField, {key: 'workspace', value: value.workspace || '/workspace', directories, disabled, onChange: path => form.edit('workspace', path), t}) : field('workspace'),
          presets.available() ? h(PresetSelect, {key: 'agentPreset', label: t('agentPreset'), value: value.agentPreset, presets, disabled, onChange: id => form.edit('agentPreset', id), t}) : field('agentPreset'),
          h('label', {key: 'permissions', className: 'dim-credentialField'}, t('permissionPreset'), h('select', {disabled, value: value.permissionPreset || '', onChange: event => form.edit('permissionPreset', event.target.value)},
            h('option', {value: ''}, t('followDefault')), h('option', {value: 'read-only'}, t('permissionReadOnly')), h('option', {value: 'workspace-write'}, t('permissionWorkspaceWrite')), h('option', {value: 'danger-full-access'}, t('permissionFullAccess')))),
          h('p', {key: 'permissions-hint', className: 'im-description'}, t('permissionPresetHint')),
          h(ModelSettings, {key: 'model', selection: value.modelSelection, catalog, disabled, loadingDisabled: disabled || form.dirty, load: () => void perform('catalog'), onChange: selection => form.edit('modelSelection', selection), t}),
          h('label', {key: 'busy-mode', className: 'dim-credentialField'}, t('busyMessageMode'), h('select', {disabled, value: value.busyMessageMode || 'queue', onChange: event => form.edit('busyMessageMode', event.target.value)}, h('option', {value: 'queue'}, t('queue')), h('option', {value: 'steer'}, t('steer')))),
          h('p', {key: 'busy-hint', className: 'im-description'}, t('busyModeHint')),
          h('label', {key: 'session-sync', className: 'dim-credentialField'}, t('sessionSync'), h('select', {disabled, value: value.sessionSync || 'scheduled', onChange: event => form.edit('sessionSync', event.target.value)},
            h('option', {value: 'scheduled'}, t('sessionSyncScheduled')), h('option', {value: 'all'}, t('sessionSyncAll')), h('option', {value: 'off'}, t('sessionSyncOff')))),
          h('p', {key: 'session-sync-hint', className: 'im-description'}, t('sessionSyncHint')),
          h('label', {key: 'consumer', className: 'dim-credentialField'}, t('consumer'), h('select', {disabled, value: value.consumer || '', onChange: event => form.edit('consumer', event.target.value)},
            h('option', {value: ''}, t('consumerChat')), [...new Set([...(consumers ?? []), ...(value.consumer ? [value.consumer] : [])])].map(name => h('option', {key: name, value: name}, name)))),
          h(Action, {key: 'consumers', disabled: disabled || form.dirty, onClick: () => void perform('consumers')}, t(consumers ? 'refreshConsumers' : 'loadConsumers')),
          h('p', {key: 'consumer-hint', className: 'im-description'}, t(consumers && !consumers.length ? 'noConsumers' : 'consumerHint')),
          h('p', {key: 'new', className: 'im-description'}, t('newSessionsHint')),
          channel === 'weixin' ? h('label', {key: 'poll-interval', className: 'dim-credentialField'}, t('pollIntervalSeconds'), h('input', {type: 'number', min: 0, max: 3600, disabled, value: value.pollIntervalSeconds ?? 180, onChange: event => form.edit('pollIntervalSeconds', Math.min(3600, Math.max(0, Math.trunc(Number(event.target.value) || 0))))})) : null,
          channel === 'weixin' ? h('p', {key: 'poll-interval-hint', className: 'im-description'}, t('pollIntervalHint')) : null,
          channel === 'weixin' && Number(value.pollIntervalSeconds ?? 180) > 0 ? h('label', {key: 'adaptive-polling', className: 'im-checkbox'}, h('input', {type: 'checkbox', disabled, checked: value.adaptivePolling !== false, onChange: event => form.edit('adaptivePolling', event.target.checked)}), t('adaptivePolling')) : null,
          channel === 'weixin' && Number(value.pollIntervalSeconds ?? 180) > 0 ? h('p', {key: 'adaptive-polling-hint', className: 'im-description'}, t('adaptivePollingHint')) : null,
          channel !== 'email' ? h('label', {key: 'chars', className: 'dim-credentialField'}, t('maxChars'), h('input', {type: 'number', min: 200, max: channel === 'feishu' ? 10000 : channel === 'qq' ? 5000 : 4000, disabled, value: value.maxChars, onChange: event => form.edit('maxChars', Number(event.target.value))})) : null,
          channel !== 'weixin' && channel !== 'email' && current.connectionMode !== 'qr' ? h('div', {key: 'callback'}, h(Callback, {url: `${base}/${route}`, copied, setCopied, t, onError: form.setError})) : null] : settingsTab === 'access' ? h(AccessSettings, {channel, value, edit: form.edit, disabled, t})
          : settingsTab === 'context' ? h(ContextSettings, {channel, value, edit: form.edit, disabled, t}) : [
            h('label', {key: 'group-mode', className: 'dim-credentialField'}, t('groupResponseMode'), h('select', {disabled, value: value.groupResponseMode || 'mention', onChange: event => form.edit('groupResponseMode', event.target.value)}, h('option', {value: 'mention'}, t('mentionOnly')), h('option', {value: 'all'}, t('allGroupMessages')))),
            h('p', {key: 'group-hint', className: 'im-description'}, t('groupPermissionHint'))],
        h('div', {className: 'im-actions'}, h('button', {type: 'submit', className: 'im-button', 'data-kind': 'primary', disabled: disabled || !form.dirty}, t(busy ? 'saving' : 'save')), h(Action, {disabled: disabled || !form.dirty, onClick: form.discard}, t('discard'))))) : null,
    view === 'list' && !configured ? h('section', {className: 'dim-surfaceCard dim-surfaceBody dim-emptyView'},
      h('div', {className: 'dim-emptyCopy'}, h('div', {className: 'dim-stateLabel'}, h('span', {className: 'dim-stateDot'}), t(bot ? 'newBot' : 'notConnected')),
        h('h3', null, t(channel === 'weixin' ? 'emptyScanTitle' : `${channel}EmptyTitle`)), h('p', null, t(channel === 'weixin' ? 'weixinGuide' : channel === 'email' ? 'emailGuide' : `${channel}QrGuide`)),
        h('div', {className: 'dim-viewActions'}, scan, channel !== 'weixin' ? manual : null, channel !== 'weixin' && enabled && current.connectionMode === 'qr' ? h(Action, {disabled, onClick: () => void perform('check')}, t('check')) : null,
          onDiscard ? h(Action, {disabled, onClick: onDiscard}, t('cancel')) : bot ? h(Action, {kind: 'danger', disabled, onClick: () => void perform('remove')}, t('remove')) : null)),
      h('div', {className: 'dim-emptyBrand'}, h(Logo, {channel, large: true}))) : null,
    view === 'list' && configured ? h('section', {className: 'dim-listSection', 'aria-label': t('bots')},
      h('div', {className: 'dim-listHeading'}, h('h3', null, name), h('span', {className: 'im-transport', title: transportText}, transportText)),
      h('article', {className: 'dim-botCard', 'aria-label': name}, h('div', {className: 'dim-botCardBody'},
        h('div', {className: 'dim-botCardTop'}, h('div', {className: 'dim-botIdentity'}, h(Logo, {channel}), h('div', {className: 'dim-botName'}, h('h3', null, name), h('p', null, status?.botId || current.appId || current.address || t('weixinAccount')))),
          h('div', {className: 'dim-botHealthGroup'}, h('div', {className: 'dim-botHealth', role: 'status'}, h('span', {className: 'dim-healthDot', 'data-tone': connected || state === 'ready' ? 'success' : state === 'expired' ? 'error' : 'warning'}), t(state)),
            h('div', {className: 'dim-lastChecked'}, t('lastChecked'), checkedAt ? new Date(checkedAt).toLocaleTimeString() : '—'))),
        channel === 'feishu' && status?.reply ? h('div', {className: 'im-description', role: 'status'},
          h('p', null, t({streaming: 'replyStreaming', markdown: 'replyMarkdown', text: 'replyText'}[status.reply.mode] || 'replyText')),
          status.reply.failure ? h('p', null, t('cardFallbackHint'), ' ', t(`cardStage_${status.reply.failure.stage}`),
            Number.isInteger(status.reply.failure.code) ? ` · code ${status.reply.failure.code}` : '',
            Number.isInteger(status.reply.failure.status) ? ` · HTTP ${status.reply.failure.status}` : '') : null) : null,
        h('div', {className: 'im-bot-options'},
          h('div', {className: 'dim-workspace'}, h('div', {className: 'dim-workspaceHeader'}, h('span', null, t('workspace'))), h('code', {className: 'dim-workspacePath'}, current.workspace || '/workspace')),
          h('div', {className: 'dim-workspace'}, h('div', {className: 'dim-workspaceHeader'}, h('span', null, t('agentPreset'))), h('span', {className: 'dim-workspacePath'}, current.agentPreset || t('followDefault'))),
          current.consumer ? h('div', {className: 'dim-workspace'}, h('div', {className: 'dim-workspaceHeader'}, h('span', null, t('consumer'))), h('code', {className: 'dim-workspacePath'}, current.consumer)) : null),
        h('div', {className: 'im-card-footer'}, h(Action, {className: 'dim-botSettingsButton', disabled, onClick: () => setView('settings')}, h(Icon, {kind: 'settings'}), t('moreSettings')),
          h('div', {className: 'im-actions'}, h(Action, {disabled, onClick: () => void perform('check')}, h(Icon, {kind: 'refresh'}), t(working ? 'checking' : 'check')),
            h(Action, {disabled, onClick: async () => {if (await form.commit({enabled: !enabled}, false)) setStatus(undefined);}}, t(enabled ? 'pause' : 'resume')),
            h(Action, {kind: 'danger', disabled, onClick: () => setRemoving(true)}, t('remove'))))),
        removing ? h('div', {className: 'dim-confirm', role: 'alertdialog', 'aria-label': t('removeTitle')}, h('strong', null, t('removeTitle')), h('p', null, t('removeHint')), h('div', {className: 'dim-viewActions'}, h(Action, {disabled, onClick: () => setRemoving(false)}, t('keep')), h(Action, {kind: 'danger', disabled, onClick: () => void perform('remove')}, t('confirmRemove')))) : null)) : null,
    h(Notice, {error: true}, form.error || (status?.error ? ['qrExpiredError', 'qrFailed', 'qrDenied'].includes(status.error) ? t(status.error) : status.error : undefined)), h(Notice, null, form.message));
}

function EmailCredentials({value, field, edit, disabled, t}) {
  return h(React.Fragment, null, field('address'), field('mailbox'), ...['imap', 'smtp'].map(prefix => h('fieldset', {key: prefix, className: 'im-full dim-credentialForm'},
    h('legend', null, prefix.toUpperCase()), field(prefix + 'Host'),
    h('label', {className: 'dim-credentialField'}, t(prefix + 'Port'), h('input', {type: 'number', min: 1, max: 65535, disabled, value: value[prefix + 'Port'] ?? (prefix === 'imap' ? 993 : 465), onChange: event => edit(prefix + 'Port', Number(event.target.value))})),
    h('label', {className: 'dim-credentialField'}, t('emailSecurity'), h('select', {disabled, value: value[prefix + 'Security'] || 'tls', onChange: event => edit(prefix + 'Security', event.target.value)},
      h('option', {value: 'tls'}, 'SSL/TLS'), h('option', {value: 'starttls'}, 'STARTTLS'))),
    field(prefix + 'User'),
    h('label', {className: 'dim-credentialField'}, t('emailAuth'), h('select', {disabled, value: value[prefix + 'Auth'] || 'password', onChange: event => edit(prefix + 'Auth', event.target.value)},
      h('option', {value: 'password'}, t('emailPasswordAuth')), h('option', {value: 'oauth2'}, 'OAuth2 access token'))),
    field(prefix + 'Password', true))));
}

function Callback({url, copied, setCopied, t, onError}) {
  return h('div', {className: 'im-callback'}, h(Field, {label: t('callback'), value: url, readOnly: true}),
    h(Action, {onClick: async () => {try {await navigator.clipboard.writeText(url); setCopied(true);} catch {onError(t('copyFailed'));}}}, t(copied ? 'copied' : 'copy')));
}
function QrPanel({status, busy, channel, t, onRefresh, onClose}) {
  let svg, error;
  try {if (status?.state === 'login' && status.qrcodeUrl) svg = qrSvg(status.qrcodeUrl);} catch (reason) {error = String(reason.message);}
  const expired = status && !['login', 'online', 'connecting'].includes(status.state);
  const key = name => channel === 'weixin' ? name : `${channel}${name[0].toUpperCase()}${name.slice(1)}`;
  return h('section', {className: 'dim-surfaceCard dim-surfaceBody', 'aria-label': t('scanPanel')},
    h('div', {className: 'dim-qrLayout'},
      h('div', {className: 'dim-qrColumn'}, h('div', {className: 'dim-qrFrame'}, svg ? h('div', {className: 'im-qr-svg', role: 'img', 'aria-label': t(key('qrImage')), dangerouslySetInnerHTML: {__html: svg}}) : h(Icon, {kind: 'qr', size: 58}),
        expired ? h('div', {className: 'dim-qrExpired', role: 'status'}, t(status?.state === 'cancelled' ? 'qrDenied' : status?.state === 'error' ? 'qrFailed' : 'qrExpired')) : null)),
      h('div', {className: 'dim-qrCopy'}, h('div', {className: 'dim-stateLabel'}, h('span', {className: 'dim-stateDot', 'data-tone': expired ? 'warning' : undefined}), t(expired ? ['cancelled', 'error'].includes(status?.state) ? status.state : 'expired' : status?.state === 'connecting' ? 'connecting' : 'waiting')),
        h('h3', null, t(key('scanTitle'))), h('p', null, t(channel === 'weixin' ? 'weixinGuide' : channel === 'email' ? 'emailGuide' : `${channel}QrGuide`)), h('ol', {className: 'dim-steps'}, ['scanStep1', 'scanStep2', 'scanStep3'].map(step => h('li', {key: step}, t(key(step))))),
        h('div', {className: 'dim-viewActions'}, h(Action, {kind: 'primary', disabled: busy, onClick: onRefresh}, t('refreshQr')), h(Action, {disabled: busy, onClick: onClose}, t(channel === 'weixin' ? 'back' : 'cancel'))))),
    h(Notice, {error: true}, error));
}
function GeneralSettings({scope, presets, t}) {
  const form = useForm(scope, t);
  return h('section', {className: 'im-settings', 'aria-label': t('generalSettings')}, h('h3', null, t('generalSettings')),
    h('form', {className: 'dim-botSettingsTabPanel', onSubmit: async event => {event.preventDefault(); await form.commit(form.value.nativeQuestions === true ? {webUrl:form.value.webUrl||new URL('.',document.baseURI).href} : {});}},
      presets.available() ? h(PresetSelect, {label: t('defaultPreset'), value: form.value.agentPreset, presets, disabled: form.busy, onChange: id => form.edit('agentPreset', id), t})
        : h(Field, {label: t('defaultPreset'), value: form.value.agentPreset || '', disabled: form.busy, onChange: value => form.edit('agentPreset', value)}),
      h('label', {className: 'im-checkbox'}, h('input', {type: 'checkbox', disabled: form.busy, checked: form.value.titlePrefix !== false, onChange: event => form.edit('titlePrefix', event.target.checked)}), t('titlePrefix')),
      h('label', {className: 'im-checkbox'}, h('input', {type: 'checkbox', disabled: form.busy, checked: form.value.nativeQuestions === true, onChange: event => form.edit('nativeQuestions', event.target.checked)}), t('nativeQuestions')),
      h('p', {className: 'im-description'}, t('nativeQuestionsHint')),
      form.value.nativeQuestions === true ? h(Field,{label:t('questionWebUrl'),value:form.value.webUrl||'',placeholder:new URL('.',document.baseURI).href,disabled:form.busy,onChange:value=>form.edit('webUrl',value)}) : null,
      form.value.nativeQuestions === true ? h('p',{className:'im-description'},t('questionWebUrlHint')) : null,
      h('p', {className: 'im-description'}, t('newSessionsHint')), h('button', {type: 'submit', className: 'im-button', 'data-kind': 'primary', disabled: form.busy || !form.dirty && (form.value.nativeQuestions !== true || !!form.value.webUrl)}, t('save'))),
    h('details', {className: 'im-about'}, h('summary', null, t('setupHelp')), h('p', {className: 'im-description'}, t('permissions')), h('p', {className: 'im-description'}, t('botsHint'))),
    h(Notice, {error: true}, form.error), h(Notice, null, form.message));
}
