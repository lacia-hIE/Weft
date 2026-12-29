import React from 'react';
import { Button, Input, Switch, type SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives/client';

/**
 * Built-in Weft UI configuration for the `dcr-bridge` NativeSettings namespace
 * (packages/runtime-protocol/src/dcr-bridge-schema.ts).
 *
 * Registered in both `plugins.item` (Plugins → Built-in plugin configuration)
 * and `settings.section` (Settings → DCR External Bridge) so operators can
 * discover and manage per-environment DCR Bridge settings from either surface.
 * Shared secrets are write-only and stay host-side — never echoed back to UI.
 */

const NS = 'weft.dcr-bridge';
const SETTINGS_NS = 'dcr-bridge';

interface DcrBridgeConfigState {
  enabled?: boolean;
  bridgeId?: string;
  dcrOrigin?: string;
  webhookPath?: string;
  currentKid?: string;
  currentSecret?: string;
  previousKid?: string;
  previousSecret?: string;
  encryptPayload?: boolean;
  defaultAgentId?: string;
  defaultSandboxId?: string;
  progressIntervalMs?: number;
  maxSkewSec?: number;
}

interface Secret { path: readonly string[]; set: boolean }
interface Store<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
interface Described { view?: { namespaces: readonly { ns: string; secrets?: readonly Secret[] }[] } }
interface DcrBridgeSettingsContext {
  slots: {
    inject(name: string, callback: () => unknown): unknown;
    register(spec: object, component: (props: { view?: 'summary' | 'detail'; t?: Translate }) => React.ReactNode): unknown;
  };
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
    bind(namespace: string): Translate;
  };
  configForms: {
    get(ns: string): SettingsFormScope<DcrBridgeConfigState>;
    describe(): Store<Described>;
    whileServed(names: string[], callback: (served: ReadonlySet<string>) => unknown): () => void;
  };
  effect(callback: () => unknown, label: string): unknown;
}
type Translate = (key: keyof typeof zh) => string;
type Op = { op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] };

const zh = {
  title: 'DCR 外部桥接',
  description: '配置当前环境与 Dynamic Context Runtime (DCR v0.7) 的双向加密异步桥接（HMAC-SHA256 + AES-256-GCM），默认关闭，按环境独立启用。',
  sectionConnection: '基础连接',
  sectionKeys: '签名与加密密钥',
  sectionRotation: '密钥轮换（可选双 kid 过渡窗口）',
  sectionRuntime: '运行参数（可选）',
  enabled: '启用 DCR 外部桥接',
  enabledHint: '关闭时当前环境的 /api/v1/bridges/dcr/<tenantId>/<envId> 入口返回 404，不接收或回传任何 DCR 事件。',
  encryptPayload: '强制双向 AES-256-GCM 载荷加密',
  encryptPayloadHint: '推荐开启，与 DCR 侧 External Bridge 的 encryptPayload 开关保持一致。',
  bridgeId: 'DCR Bridge ID',
  bridgeIdHint: '在 DCR 控制台「设置 → External Bridges」创建后获得的 ID（例如 br_...）。',
  dcrOrigin: 'DCR 公网地址（Origin）',
  dcrOriginHint: '例如 https://dcr.luxuncang.com，用于异步任务进度与结果回调。',
  webhookPath: 'DCR 回调路径（可选）',
  webhookPathHint: '留空时自动使用 /hooks/bridges/<bridgeId>。',
  currentKid: '当前 Key ID（kid）',
  currentKidHint: '由 DCR 创建或轮换 Bridge 时签发（例如 k_...）。',
  currentSecret: '当前共享密钥（Secret）',
  currentSecretHint: '只写不读：保存后不回显，留空表示保留已保存密钥。',
  previousKid: '上一版本 Key ID（可选）',
  previousKidHint: '零停机密钥轮换期间填入旧 kid，轮换完成后清空。',
  previousSecret: '上一版本密钥（可选）',
  previousSecretHint: '只写不读：留空保持不变，可点击清除移除旧密钥。',
  secretSet: '已设置',
  secretNotSet: '未设置',
  secretReplace: '输入新密钥（留空保持不变）',
  secretPlaceholder: '粘贴 DCR 签发的共享密钥',
  clearSecret: '清除旧密钥',
  defaultAgentId: '默认 Agent / 预设 ID',
  defaultAgentIdHint: 'DCR 触发异步调用未指定 agentId 时的默认预设，留空使用环境默认。',
  defaultSandboxId: '默认工作区 / 沙箱 ID',
  defaultSandboxIdHint: 'DCR 触发异步调用未指定 workspace/sandbox 时的默认值，留空使用默认工作区。',
  progressIntervalMs: '进度回调节流间隔（ms）',
  progressIntervalMsHint: 'invocation.progress 最小推送间隔（500–60000 ms，默认 2500）。',
  maxSkewSec: '允许时间戳偏移（秒）',
  maxSkewSecHint: 'HMAC 防重放窗口（30–900 秒，默认 300）。',
  showValue: '显示值',
  hideValue: '隐藏值',
  save: '保存配置',
  saving: '保存中…',
  reset: '重置修改',
  saved: '已保存，DCR 外部桥接配置立即生效。',
  rejected: '保存被拒绝：启用桥接时请确保已填写有效的 Bridge ID、HTTPS Origin、当前 kid 及至少 8 位密钥。',
  invalidNumbers: '进度节流间隔需为 500–60000 的整数，时间偏移需为 30–900 的整数。',
  readOnly: '本部署的设置为只读。',
  unavailable: '此环境暂时无法配置 DCR 外部桥接。',
};

const en: typeof zh = {
  title: 'DCR External Bridge',
  description: 'Configure per-environment bidirectional encrypted async bridge (HMAC-SHA256 + AES-256-GCM) for Dynamic Context Runtime (DCR v0.7). Disabled by default.',
  sectionConnection: 'Connection',
  sectionKeys: 'Signing & encryption keys',
  sectionRotation: 'Key rotation (optional dual-kid window)',
  sectionRuntime: 'Runtime defaults (optional)',
  enabled: 'Enable DCR External Bridge',
  enabledHint: 'When off, this environment returns 404 on /api/v1/bridges/dcr/<tenantId>/<envId> and sends no callbacks.',
  encryptPayload: 'Require bidirectional AES-256-GCM encryption',
  encryptPayloadHint: 'Recommended; must match encryptPayload on the DCR External Bridge.',
  bridgeId: 'DCR Bridge ID',
  bridgeIdHint: 'Bridge ID created in DCR Dashboard → Settings → External Bridges (e.g. br_...).',
  dcrOrigin: 'DCR public origin',
  dcrOriginHint: 'Public HTTPS origin such as https://dcr.luxuncang.com for async callbacks.',
  webhookPath: 'DCR callback path (optional)',
  webhookPathHint: 'Defaults to /hooks/bridges/<bridgeId> when left empty.',
  currentKid: 'Current Key ID (kid)',
  currentKidHint: 'Active HMAC/AES key ID issued by DCR (e.g. k_...).',
  currentSecret: 'Current shared secret',
  currentSecretHint: 'Write-only: never echoed after saving; leave blank to keep the stored secret.',
  previousKid: 'Previous Key ID (optional)',
  previousKidHint: 'Previous kid accepted during zero-downtime key rotation.',
  previousSecret: 'Previous shared secret (optional)',
  previousSecretHint: 'Write-only: leave blank to keep, or clear after rotation completes.',
  secretSet: 'Set',
  secretNotSet: 'Not set',
  secretReplace: 'New secret (leave empty to keep)',
  secretPlaceholder: 'Paste shared secret issued by DCR',
  clearSecret: 'Clear previous secret',
  defaultAgentId: 'Default agent / preset ID',
  defaultAgentIdHint: 'Fallback agent when a DCR invocation omits agentId.',
  defaultSandboxId: 'Default workspace / sandbox ID',
  defaultSandboxIdHint: 'Fallback workspace when a DCR invocation omits sandboxId.',
  progressIntervalMs: 'Progress throttle interval (ms)',
  progressIntervalMsHint: 'Minimum interval between invocation.progress callbacks (500–60000 ms, default 2500).',
  maxSkewSec: 'Allowed timestamp skew (sec)',
  maxSkewSecHint: 'HMAC anti-replay window in seconds (30–900, default 300).',
  showValue: 'Show value',
  hideValue: 'Hide value',
  save: 'Save configuration',
  saving: 'Saving…',
  reset: 'Discard changes',
  saved: 'Saved; DCR External Bridge settings apply immediately.',
  rejected: 'The deployment rejected this configuration: when enabled, provide a valid Bridge ID, HTTPS origin, current kid, and secret (min 8 chars).',
  invalidNumbers: 'Progress interval must be 500–60000 ms and timestamp skew must be 30–900 sec.',
  readOnly: 'This deployment stores settings read-only.',
  unavailable: 'DCR External Bridge cannot be configured here right now.',
};

export const name = 'weft-dcr-bridge-settings';
export const inject = ['slots', 'locale', 'configForms'];

export function apply(ctx: DcrBridgeSettingsContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'weft.dcr-bridge: dictionaries');
  const t = ctx.locale.bind(NS);
  const scope = ctx.configForms.get(SETTINGS_NS);
  const described = ctx.configForms.describe();

  ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => {
    const cleanups: unknown[] = [];
    cleanups.push(ctx.slots.inject('plugins.item', () => ctx.slots.register({
      name: 'plugins.item', id: 'weft-dcr-bridge', order: 42, label: () => t('title'), locale: NS,
    }, ({ view }) => view === 'summary'
      ? t('description')
      : React.createElement(DcrBridgeForm, { t, scope, described }))));
    cleanups.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'weft-dcr-bridge-settings', order: 24, label: () => t('title'), locale: NS,
    }, () => React.createElement(DcrBridgeForm, { t, scope, described }))));
    return () => {
      for (const cleanup of cleanups) {
        if (typeof cleanup === 'function') (cleanup as () => void)();
      }
    };
  }), 'weft.dcr-bridge: pages');
}

const h = React.createElement;
const muted = { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' } as const;
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } as const;
const card = { display: 'grid', gap: 12, padding: 16, borderRadius: 12, border: '0.5px solid var(--dsw-alias-border-l3)' } as const;
const badgeStyle = { fontSize: 11, padding: '2px 7px', borderRadius: 999, border: '0.5px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' } as const;

function useStore<T>(store: Store<T>): T {
  return React.useSyncExternalStore(
    React.useCallback(listener => store.subscribe(listener), [store]),
    React.useCallback(() => store.getSnapshot(), [store]),
  );
}

function Labeled({ label, hint, badge, children }: { label: string; hint?: string; badge?: string; children?: React.ReactElement<{ id?: string; 'aria-describedby'?: string }> }): React.ReactNode {
  const id = React.useId();
  return h('div', { style: { display: 'grid', gap: 6 } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
      h('label', { htmlFor: id, style: { fontWeight: 500, fontSize: 13 } }, label),
      badge ? h('span', { style: badgeStyle }, badge) : null),
    children ? React.cloneElement(children, { id, ...hint ? { 'aria-describedby': `${id}-hint` } : {} }) : null,
    hint ? h('span', { id: `${id}-hint`, style: muted }, hint) : null);
}

function EyeIcon({ crossed }: { crossed: boolean }): React.ReactNode {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z' }),
    h('circle', { cx: 12, cy: 12, r: 3 }),
    crossed ? h('path', { d: 'M3 3l18 18' }) : null);
}

function SecretInput({ t, label, placeholder, value, disabled, onChange }: { t: Translate; label: string; placeholder: string; value: string; disabled: boolean; onChange: (next: string) => void }): React.ReactNode {
  const [shown, setShown] = React.useState(false);
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, width: '100%' } },
    h(Input, { type: shown ? 'text' : 'password', autoComplete: 'off', spellCheck: false, 'aria-label': label, placeholder, value, disabled, onChange: event => onChange(event.target.value) }),
    h(Button, { variant: 'ghost', size: 'sm', 'aria-label': t(shown ? 'hideValue' : 'showValue'), 'aria-pressed': shown, title: t(shown ? 'hideValue' : 'showValue'), disabled, onClick: () => setShown(previous => !previous) },
      h(EyeIcon, { crossed: shown })));
}

function DcrBridgeForm({ t, scope, described }: { t: Translate; scope: SettingsFormScope<DcrBridgeConfigState>; described: Store<Described> }): React.ReactNode {
  const snapshot = useStore(scope);
  const description = useStore(described);
  const value = snapshot.value;

  const [enabled, setEnabled] = React.useState(false);
  const [encryptPayload, setEncryptPayload] = React.useState(true);
  const [bridgeId, setBridgeId] = React.useState('');
  const [dcrOrigin, setDcrOrigin] = React.useState('');
  const [webhookPath, setWebhookPath] = React.useState('');
  const [currentKid, setCurrentKid] = React.useState('');
  const [currentSecret, setCurrentSecret] = React.useState('');
  const [previousKid, setPreviousKid] = React.useState('');
  const [previousSecret, setPreviousSecret] = React.useState('');
  const [defaultAgentId, setDefaultAgentId] = React.useState('');
  const [defaultSandboxId, setDefaultSandboxId] = React.useState('');
  const [progressIntervalMs, setProgressIntervalMs] = React.useState('2500');
  const [maxSkewSec, setMaxSkewSec] = React.useState('300');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<{ error: boolean; text: string }>();

  const syncFromSnapshot = React.useCallback((src: DcrBridgeConfigState | undefined) => {
    setEnabled(src?.enabled === true);
    setEncryptPayload(src?.encryptPayload !== false);
    setBridgeId(src?.bridgeId ?? '');
    setDcrOrigin(src?.dcrOrigin ?? '');
    setWebhookPath(src?.webhookPath ?? '');
    setCurrentKid(src?.currentKid ?? '');
    setCurrentSecret('');
    setPreviousKid(src?.previousKid ?? '');
    setPreviousSecret('');
    setDefaultAgentId(src?.defaultAgentId ?? '');
    setDefaultSandboxId(src?.defaultSandboxId ?? '');
    setProgressIntervalMs(String(src?.progressIntervalMs ?? 2500));
    setMaxSkewSec(String(src?.maxSkewSec ?? 300));
  }, []);

  React.useEffect(() => {
    syncFromSnapshot(value);
  }, [snapshot.revision, syncFromSnapshot, value]);

  if (snapshot.status !== 'ready') return h('p', { style: muted }, t('unavailable'));

  const secrets = description.view?.namespaces.find(item => item.ns === SETTINGS_NS)?.secrets ?? [];
  const hasCurrentSecret = secrets.some(s => s.path.length === 1 && s.path[0] === 'currentSecret' && s.set);
  const hasPreviousSecret = secrets.some(s => s.path.length === 1 && s.path[0] === 'previousSecret' && s.set);
  const disabled = !snapshot.writable;

  const commit = async (ops: Op[]): Promise<boolean> => {
    if (!ops.length) return true;
    setBusy(true);
    setMessage(undefined);
    try {
      const accepted = await scope.mutate(ops as never, scope.getSnapshot().revision);
      setMessage(accepted ? { error: false, text: t('saved') } : { error: true, text: t('rejected') });
      if (accepted) {
        setCurrentSecret('');
        setPreviousSecret('');
      }
      return accepted;
    } catch {
      setMessage({ error: true, text: t('rejected') });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    const progressNum = Number(progressIntervalMs);
    const skewNum = Number(maxSkewSec);
    if (!Number.isInteger(progressNum) || progressNum < 500 || progressNum > 60_000 ||
        !Number.isInteger(skewNum) || skewNum < 30 || skewNum > 900) {
      setMessage({ error: true, text: t('invalidNumbers') });
      return;
    }
    const ops: Op[] = [
      { op: 'set', path: ['enabled'], value: enabled },
      { op: 'set', path: ['encryptPayload'], value: encryptPayload },
      { op: 'set', path: ['bridgeId'], value: bridgeId.trim() },
      { op: 'set', path: ['dcrOrigin'], value: dcrOrigin.trim() },
      { op: 'set', path: ['webhookPath'], value: webhookPath.trim() },
      { op: 'set', path: ['currentKid'], value: currentKid.trim() },
      { op: 'set', path: ['previousKid'], value: previousKid.trim() },
      { op: 'set', path: ['defaultAgentId'], value: defaultAgentId.trim() },
      { op: 'set', path: ['defaultSandboxId'], value: defaultSandboxId.trim() },
      { op: 'set', path: ['progressIntervalMs'], value: progressNum },
      { op: 'set', path: ['maxSkewSec'], value: skewNum },
    ];
    if (currentSecret.trim()) {
      ops.push({ op: 'set', path: ['currentSecret'], value: currentSecret.trim() });
    }
    if (previousSecret.trim()) {
      ops.push({ op: 'set', path: ['previousSecret'], value: previousSecret.trim() });
    }
    await commit(ops);
  };

  const handleClearPreviousSecret = async () => {
    await commit([{ op: 'unset', path: ['previousSecret'] }]);
  };

  return h('div', { style: { display: 'grid', gap: 16 } },
    h('p', { style: muted }, t('description')),
    disabled ? h('p', { style: muted }, t('readOnly')) : null,

    h('section', { style: card },
      h('strong', { style: { fontSize: 13 } }, t('sectionConnection')),
      h(Switch, { label: t('enabled'), checked: enabled, disabled: disabled || busy, onChange: setEnabled }),
      h('p', { style: muted }, t('enabledHint')),
      h(Switch, { label: t('encryptPayload'), checked: encryptPayload, disabled: disabled || busy, onChange: setEncryptPayload }),
      h('p', { style: muted }, t('encryptPayloadHint')),
      h(Labeled, { label: t('bridgeId'), hint: t('bridgeIdHint') },
        h(Input, { value: bridgeId, placeholder: 'br_...', spellCheck: false, disabled: disabled || busy, onChange: e => setBridgeId(e.target.value) })),
      h(Labeled, { label: t('dcrOrigin'), hint: t('dcrOriginHint') },
        h(Input, { value: dcrOrigin, placeholder: 'https://dcr.example.com', spellCheck: false, disabled: disabled || busy, onChange: e => setDcrOrigin(e.target.value) })),
      h(Labeled, { label: t('webhookPath'), hint: t('webhookPathHint') },
        h(Input, { value: webhookPath, placeholder: bridgeId.trim() ? `/hooks/bridges/${bridgeId.trim()}` : '/hooks/bridges/br_...', spellCheck: false, disabled: disabled || busy, onChange: e => setWebhookPath(e.target.value) }))),

    h('section', { style: card },
      h('strong', { style: { fontSize: 13 } }, t('sectionKeys')),
      h(Labeled, { label: t('currentKid'), hint: t('currentKidHint') },
        h(Input, { value: currentKid, placeholder: 'k_...', spellCheck: false, disabled: disabled || busy, onChange: e => setCurrentKid(e.target.value) })),
      h(Labeled, { label: t('currentSecret'), hint: t('currentSecretHint'), badge: t(hasCurrentSecret ? 'secretSet' : 'secretNotSet') },
        h(SecretInput, { t, label: t('currentSecret'), placeholder: t(hasCurrentSecret ? 'secretReplace' : 'secretPlaceholder'), value: currentSecret, disabled: disabled || busy, onChange: setCurrentSecret }))),

    h('section', { style: card },
      h('strong', { style: { fontSize: 13 } }, t('sectionRotation')),
      h(Labeled, { label: t('previousKid'), hint: t('previousKidHint') },
        h(Input, { value: previousKid, placeholder: 'k_...', spellCheck: false, disabled: disabled || busy, onChange: e => setPreviousKid(e.target.value) })),
      h(Labeled, { label: t('previousSecret'), hint: t('previousSecretHint'), badge: t(hasPreviousSecret ? 'secretSet' : 'secretNotSet') },
        h(SecretInput, { t, label: t('previousSecret'), placeholder: t(hasPreviousSecret ? 'secretReplace' : 'secretPlaceholder'), value: previousSecret, disabled: disabled || busy, onChange: setPreviousSecret })),
      hasPreviousSecret
        ? h('div', { style: row },
            h(Button, { variant: 'outline', size: 'sm', disabled: disabled || busy, onClick: () => { void handleClearPreviousSecret(); } }, t('clearSecret')))
        : null),

    h('section', { style: card },
      h('strong', { style: { fontSize: 13 } }, t('sectionRuntime')),
      h(Labeled, { label: t('defaultAgentId'), hint: t('defaultAgentIdHint') },
        h(Input, { value: defaultAgentId, spellCheck: false, disabled: disabled || busy, onChange: e => setDefaultAgentId(e.target.value) })),
      h(Labeled, { label: t('defaultSandboxId'), hint: t('defaultSandboxIdHint') },
        h(Input, { value: defaultSandboxId, spellCheck: false, disabled: disabled || busy, onChange: e => setDefaultSandboxId(e.target.value) })),
      h(Labeled, { label: t('progressIntervalMs'), hint: t('progressIntervalMsHint') },
        h(Input, { type: 'number', min: 500, max: 60000, value: progressIntervalMs, disabled: disabled || busy, onChange: e => setProgressIntervalMs(e.target.value) })),
      h(Labeled, { label: t('maxSkewSec'), hint: t('maxSkewSecHint') },
        h(Input, { type: 'number', min: 30, max: 900, value: maxSkewSec, disabled: disabled || busy, onChange: e => setMaxSkewSec(e.target.value) }))),

    message
      ? h('p', { role: message.error ? 'alert' : 'status', style: { ...muted, color: message.error ? 'var(--dsw-alias-label-error)' : 'var(--dsw-alias-label-secondary)' } }, message.text)
      : null,

    h('div', { style: row },
      h(Button, { variant: 'primary', size: 'sm', disabled: disabled || busy, onClick: () => { void handleSave(); } }, t(busy ? 'saving' : 'save')),
      h(Button, { variant: 'outline', size: 'sm', disabled: disabled || busy, onClick: () => { setMessage(undefined); syncFromSnapshot(value); } }, t('reset'))),
  );
}
