import React from 'react';
import { Button, Input, Switch, type SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives/client';

/**
 * Settings → Git permissions: visual workspace configuration for Weft's built-in
 * `weft-git` plugin (packages/native-git). Tokens are write-only and stay on
 * the host egress gateway — never written to .git/config or container env.
 */

const NS = 'weft.git';
const SETTINGS_NS = 'weft-git';
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface GitIdentity { name?: string; email?: string }
interface GitAccount {
  id: string;
  enabled?: boolean;
  host: string;
  username?: string;
  token?: string;
  credentialRef?: string;
  repos?: string[];
  allowPush?: boolean;
  workspaces?: string[];
  ownerEndUserId?: string;
  sharedWithEndUsers?: boolean;
  identity?: GitIdentity;
}
interface GitConfigState {
  enabled?: boolean;
  defaultIdentity?: GitIdentity;
  accounts?: GitAccount[];
}
interface Secret { path: readonly string[]; set: boolean }
interface Store<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
interface Described { view?: { namespaces: readonly { ns: string; secrets?: readonly Secret[] }[] } }
interface GitSettingsContext {
  slots: { inject(name: string, callback: () => unknown): unknown; register(spec: object, component: (props: { t: Translate }) => React.ReactNode): unknown };
  locale: { register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void; bind(namespace: string): Translate };
  configForms: { get(ns: string): SettingsFormScope<GitConfigState>; describe(): Store<Described>; whileServed(names: string[], callback: (served: ReadonlySet<string>) => unknown): () => void };
  effect(callback: () => unknown, label: string): unknown;
}
type Translate = (key: keyof typeof zh) => string;
type Op = { op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] };

const zh = {
  title: 'Git 权限',
  description: '配置工作区可用的 HTTPS Git 仓库授权规则。凭据仅保存在服务端宿主网关并在出站时按仓库白名单动态注入，不进入容器环境变量、.git/config 或模型上下文。',
  enabled: '启用内置 Git 凭据注入',
  defaultIdentity: '默认提交者身份',
  identityName: '提交者名称',
  identityEmail: '提交者邮箱',
  accountsTitle: '仓库授权规则',
  empty: '还没有 Git 授权规则。',
  add: '添加 Git 规则',
  githubPreset: '填入 GitHub 预设',
  gitlabPreset: '填入 GitLab 预设',
  presetHint: '推荐使用细粒度 PAT（Fine-grained PAT），仅勾选需要的仓库与最小权限。',
  ruleId: '规则 ID',
  ruleIdHint: '字母、数字、- 或 _，最多 64 个字符；保存后不能修改。',
  host: 'Git 域名（HTTPS）',
  hostHint: '公网域名，例如 github.com 或 gitlab.example.com（不含协议与路径）。',
  username: 'HTTP 用户名',
  usernameHint: 'GitHub PAT 使用 x-access-token；GitLab PAT 使用 oauth2。',
  token: '访问令牌（Token）',
  tokenHint: '只写不读：保存后不再回显，留空表示保持已保存的令牌。',
  tokenSet: '已设置',
  tokenReplace: '新令牌（留空保持不变）',
  clearToken: '清除令牌',
  credentialRef: '或引用环境凭据 Ref（可选）',
  credentialRefHint: '未填内联令牌时，从环境凭据库读取此引用（例如 GIT_GITHUB_PAT）。',
  repos: '允许的仓库白名单',
  reposHint: '用逗号或换行分隔，支持 org/repo、org/* 或 *。',
  workspaces: '限定工作区 ID（可选）',
  workspacesHint: '用逗号分隔工作区/沙箱 ID（例如 default, sbx_app）；留空表示对当前用户作用域下所有工作区生效。',
  ownerEndUserId: '所属终端用户 ID（可选，多用户 SaaS）',
  ownerEndUserIdHint: '仅当 API 请求的 X-Weft-End-User 匹配此值时生效；控制台个人环境请留空。',
  sharedWithEndUsers: '允许共享给带 X-Weft-End-User 的多用户沙箱',
  allowPush: '允许推送（git push）',
  allowPushHint: '关闭时网关在网络层硬拦截 git-receive-pack，仅允许克隆与拉取。',
  ruleEnabled: '启用规则',
  showValue: '显示值',
  hideValue: '隐藏值',
  save: '保存',
  saving: '保存中…',
  cancel: '取消',
  remove: '删除规则',
  confirmRemove: '确认删除',
  keep: '保留',
  saved: '已保存，下一次 Git 请求立即生效。',
  rejected: '保存被拒绝：请检查规则 ID 是否唯一、域名是否为公网 HTTPS 主机、仓库白名单格式是否正确。',
  invalidId: '规则 ID 只能包含字母、数字、- 或 _，最多 64 个字符，且不能重复。',
  invalidRepos: '请至少填写一个有效的仓库规则（例如 org/repo、org/* 或 *）。',
  readOnly: '本部署的设置为只读。',
  unavailable: '此环境暂时无法配置 Git 权限。',
};

const en: typeof zh = {
  title: 'Git permissions',
  description: 'Configure scoped HTTPS Git repository rules. Credentials stay on the host egress gateway and are injected per repository allowlist — never exposed to container env, .git/config, or model context.',
  enabled: 'Enable built-in Git credential injection',
  defaultIdentity: 'Default commit identity',
  identityName: 'Author name',
  identityEmail: 'Author email',
  accountsTitle: 'Repository authorization rules',
  empty: 'No Git authorization rules yet.',
  add: 'Add Git rule',
  githubPreset: 'Fill GitHub preset',
  gitlabPreset: 'Fill GitLab preset',
  presetHint: 'Prefer a fine-grained PAT scoped only to the required repositories and minimal permissions.',
  ruleId: 'Rule ID',
  ruleIdHint: 'Letters, digits, - or _, at most 64 characters; cannot change after saving.',
  host: 'Git hostname (HTTPS)',
  hostHint: 'Public hostname such as github.com or gitlab.example.com (no scheme or path).',
  username: 'HTTP username',
  usernameHint: 'Use x-access-token for GitHub PATs or oauth2 for GitLab PATs.',
  token: 'Access token',
  tokenHint: 'Write-only: never shown after saving; leave blank to keep the stored token.',
  tokenSet: 'Set',
  tokenReplace: 'New token (leave empty to keep)',
  clearToken: 'Clear token',
  credentialRef: 'Or environment credential ref (optional)',
  credentialRefHint: 'Used when inline token is empty (e.g. GIT_GITHUB_PAT).',
  repos: 'Allowed repositories',
  reposHint: 'Comma or newline separated patterns such as org/repo, org/*, or *.',
  workspaces: 'Allowed workspace IDs (optional)',
  workspacesHint: 'Comma-separated workspace/sandbox IDs (e.g. default, sbx_app); empty applies to all workspaces in user scope.',
  ownerEndUserId: 'Owner end-user ID (optional, multi-user SaaS)',
  ownerEndUserIdHint: 'Only matches API requests with matching X-Weft-End-User; leave empty for personal console environments.',
  sharedWithEndUsers: 'Share unowned rule with end-user scoped sandboxes',
  allowPush: 'Allow git push',
  allowPushHint: 'When off, the host gateway blocks git-receive-pack at the network layer (read-only clone/fetch).',
  ruleEnabled: 'Enabled',
  showValue: 'Show value',
  hideValue: 'Hide value',
  save: 'Save',
  saving: 'Saving…',
  cancel: 'Cancel',
  remove: 'Remove rule',
  confirmRemove: 'Confirm removal',
  keep: 'Keep',
  saved: 'Saved; applies to subsequent Git requests immediately.',
  rejected: 'The deployment rejected this configuration: check unique rule ID, public HTTPS hostname, and repository patterns.',
  invalidId: 'Use letters, digits, - or _, at most 64 characters, and a unique rule ID.',
  invalidRepos: 'Provide at least one repository pattern (e.g. org/repo, org/*, or *).',
  readOnly: 'This deployment stores settings read-only.',
  unavailable: 'Git permissions cannot be configured here right now.',
};

export const name = 'weft-git-settings';
export const inject = ['slots', 'locale', 'configForms'];

export function apply(ctx: GitSettingsContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'weft.git: dictionaries');
  const scope = ctx.configForms.get(SETTINGS_NS), described = ctx.configForms.describe();
  ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'weft-git', order: 23, label: () => ctx.locale.bind(NS)('title'), locale: NS,
  }, ({ t }) => React.createElement(GitPermissions, { t, scope, described })))), 'weft.git: section');
}

const h = React.createElement;
const muted = { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' } as const;
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } as const;
const card = { display: 'grid', gap: 12, padding: 16, borderRadius: 12, border: '0.5px solid var(--dsw-alias-border-l3)' } as const;

function useStore<T>(store: Store<T>): T {
  return React.useSyncExternalStore(
    React.useCallback(listener => store.subscribe(listener), [store]),
    React.useCallback(() => store.getSnapshot(), [store]),
  );
}

function Labeled({ label, hint, children }: { label: string; hint?: string; children?: React.ReactElement<{ id?: string; 'aria-describedby'?: string }> }): React.ReactNode {
  const id = React.useId();
  return h('div', { style: { display: 'grid', gap: 6 } },
    h('label', { htmlFor: id, style: { fontWeight: 500, fontSize: 13 } }, label),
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
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
    h(Input, { type: shown ? 'text' : 'password', autoComplete: 'off', spellCheck: false, 'aria-label': label, placeholder, value, disabled, onChange: event => onChange(event.target.value) }),
    h(Button, { variant: 'ghost', size: 'sm', 'aria-label': t(shown ? 'hideValue' : 'showValue'), 'aria-pressed': shown, title: t(shown ? 'hideValue' : 'showValue'), disabled, onClick: () => setShown(previous => !previous) },
      h(EyeIcon, { crossed: shown })));
}

function useWrite(scope: SettingsFormScope<GitConfigState>, t: Translate) {
  const [busy, setBusy] = React.useState(false), [message, setMessage] = React.useState<{ error: boolean; text: string }>();
  const write = async (ops: Op[]): Promise<boolean> => {
    if (!ops.length) return true;
    setBusy(true); setMessage(undefined);
    try {
      const accepted = await scope.mutate(ops as never, scope.getSnapshot().revision);
      setMessage(accepted ? { error: false, text: t('saved') } : { error: true, text: t('rejected') });
      return accepted;
    } catch {
      setMessage({ error: true, text: t('rejected') });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, message, setMessage, write };
}

function Notice({ message }: { message: { error: boolean; text: string } | undefined }): React.ReactNode {
  return message ? h('p', { role: message.error ? 'alert' : 'status', style: { ...muted, color: message.error ? 'var(--dsw-alias-label-error)' : 'var(--dsw-alias-label-secondary)' } }, message.text) : null;
}

function splitList(raw: string): string[] {
  return raw.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
}

function GitPermissions({ t, scope, described }: { t: Translate; scope: SettingsFormScope<GitConfigState>; described: Store<Described> }): React.ReactNode {
  const snapshot = useStore(scope), description = useStore(described);
  const [adding, setAdding] = React.useState(false);
  const { busy, message, write } = useWrite(scope, t);
  const value = snapshot.value;
  const [idName, setIdName] = React.useState(value?.defaultIdentity?.name ?? '');
  const [idEmail, setIdEmail] = React.useState(value?.defaultIdentity?.email ?? '');
  React.useEffect(() => {
    setIdName(value?.defaultIdentity?.name ?? '');
    setIdEmail(value?.defaultIdentity?.email ?? '');
  }, [value?.defaultIdentity?.name, value?.defaultIdentity?.email]);

  if (snapshot.status !== 'ready') return h('p', { style: muted }, t('unavailable'));
  const accounts = value?.accounts ?? [];
  const secrets = description.view?.namespaces.find(item => item.ns === SETTINGS_NS)?.secrets ?? [];
  const tokenIsSet = (index: number) => secrets.some(secret => secret.path[0] === 'accounts' && secret.path[1] === String(index) && secret.path[2] === 'token' && secret.set);
  const disabled = !snapshot.writable;

  const saveGlobalIdentity = async () => {
    await write([
      { op: 'set', path: ['defaultIdentity', 'name'], value: idName.trim() },
      { op: 'set', path: ['defaultIdentity', 'email'], value: idEmail.trim() },
    ]);
  };

  return h('section', { 'aria-label': t('title'), style: { display: 'grid', gap: 16 } },
    h('h3', { style: { margin: 0 } }, t('title')),
    h('p', { style: muted }, t('description')),
    disabled ? h('p', { style: muted }, t('readOnly')) : null,
    h('div', { style: card },
      h(Switch, { label: t('enabled'), checked: value?.enabled !== false, disabled: disabled || busy, onChange: next => { void write([{ op: 'set', path: ['enabled'], value: next }]); } }),
      h('strong', { style: { fontSize: 13 } }, t('defaultIdentity')),
      h('div', { style: row },
        h(Input, { 'aria-label': t('identityName'), placeholder: t('identityName'), value: idName, disabled: disabled || busy, onChange: event => setIdName(event.target.value) }),
        h(Input, { 'aria-label': t('identityEmail'), placeholder: t('identityEmail'), value: idEmail, disabled: disabled || busy, onChange: event => setIdEmail(event.target.value) }),
        h(Button, { variant: 'outline', size: 'sm', disabled: disabled || busy, onClick: () => { void saveGlobalIdentity(); } }, t(busy ? 'saving' : 'save'))),
      h(Notice, { message })),
    h('strong', { style: { fontSize: 14 } }, t('accountsTitle')),
    accounts.length
      ? accounts.map((account, index) => h(AccountCard, { key: account.id, t, scope, account, index, tokenSet: tokenIsSet(index), disabled }))
      : h('p', { style: muted }, t('empty')),
    adding
      ? h(AddAccount, { t, scope, taken: accounts.map(item => item.id), onClose: () => setAdding(false) })
      : h('div', { style: row }, h(Button, { variant: 'primary', size: 'sm', disabled, onClick: () => setAdding(true) }, t('add'))));
}

function AccountCard({ t, scope, account, index, tokenSet, disabled }: { t: Translate; scope: SettingsFormScope<GitConfigState>; account: GitAccount; index: number; tokenSet: boolean; disabled: boolean }): React.ReactNode {
  const base = ['accounts', String(index)];
  const { busy, message, setMessage, write } = useWrite(scope, t);
  const [host, setHost] = React.useState(account.host);
  const [username, setUsername] = React.useState(account.username ?? 'x-access-token');
  const [newToken, setNewToken] = React.useState('');
  const [credentialRef, setCredentialRef] = React.useState(account.credentialRef ?? '');
  const [reposText, setReposText] = React.useState((account.repos ?? []).join(', '));
  const [workspacesText, setWorkspacesText] = React.useState((account.workspaces ?? []).join(', '));
  const [ownerEndUserId, setOwnerEndUserId] = React.useState(account.ownerEndUserId ?? '');
  const [removing, setRemoving] = React.useState(false);

  React.useEffect(() => {
    setHost(account.host);
    setUsername(account.username ?? 'x-access-token');
    setCredentialRef(account.credentialRef ?? '');
    setReposText((account.repos ?? []).join(', '));
    setWorkspacesText((account.workspaces ?? []).join(', '));
    setOwnerEndUserId(account.ownerEndUserId ?? '');
  }, [account]);

  const save = async () => {
    const repos = splitList(reposText);
    if (repos.length === 0) { setMessage({ error: true, text: t('invalidRepos') }); return; }
    const ops: Op[] = [
      { op: 'set', path: [...base, 'host'], value: host.trim().toLowerCase() },
      { op: 'set', path: [...base, 'username'], value: username.trim() || 'x-access-token' },
      { op: 'set', path: [...base, 'credentialRef'], value: credentialRef.trim() },
      { op: 'set', path: [...base, 'repos'], value: repos },
      { op: 'set', path: [...base, 'workspaces'], value: splitList(workspacesText) },
      { op: 'set', path: [...base, 'ownerEndUserId'], value: ownerEndUserId.trim() },
    ];
    if (newToken) ops.push({ op: 'set', path: [...base, 'token'], value: newToken });
    if (await write(ops)) setNewToken('');
  };

  return h('article', { 'aria-label': account.id, style: card },
    h('div', { style: { ...row, justifyContent: 'space-between' } },
      h('strong', null, account.id),
      h(Switch, { label: t('ruleEnabled'), checked: account.enabled !== false, disabled: disabled || busy, onChange: next => { void write([{ op: 'set', path: [...base, 'enabled'], value: next }]); } })),
    h(Labeled, { label: t('host'), hint: t('hostHint') }, h(Input, { value: host, disabled, spellCheck: false, onChange: event => setHost(event.target.value) })),
    h(Labeled, { label: t('username'), hint: t('usernameHint') }, h(Input, { value: username, disabled, spellCheck: false, onChange: event => setUsername(event.target.value) })),
    h('div', { style: { display: 'grid', gap: 6 } },
      h('span', { style: { fontWeight: 500, fontSize: 13 } }, `${t('token')}${tokenSet ? ` (${t('tokenSet')})` : ''}`),
      h('span', { style: muted }, t('tokenHint')),
      h('div', { style: row },
        h(SecretInput, { t, label: t('tokenReplace'), placeholder: t('tokenReplace'), value: newToken, disabled, onChange: setNewToken }),
        tokenSet ? h(Button, { variant: 'ghost', size: 'sm', disabled: disabled || busy, onClick: () => { void write([{ op: 'set', path: [...base, 'token'], value: '' }]); } }, t('clearToken')) : null)),
    h(Labeled, { label: t('credentialRef'), hint: t('credentialRefHint') }, h(Input, { value: credentialRef, disabled, spellCheck: false, onChange: event => setCredentialRef(event.target.value) })),
    h(Labeled, { label: t('repos'), hint: t('reposHint') }, h(Input, { value: reposText, disabled, spellCheck: false, onChange: event => setReposText(event.target.value) })),
    h(Switch, { label: t('allowPush'), checked: account.allowPush === true, disabled: disabled || busy, onChange: next => { void write([{ op: 'set', path: [...base, 'allowPush'], value: next }]); } }),
    h('span', { style: muted }, t('allowPushHint')),
    h(Labeled, { label: t('workspaces'), hint: t('workspacesHint') }, h(Input, { value: workspacesText, disabled, spellCheck: false, onChange: event => setWorkspacesText(event.target.value) })),
    h(Labeled, { label: t('ownerEndUserId'), hint: t('ownerEndUserIdHint') }, h(Input, { value: ownerEndUserId, disabled, spellCheck: false, onChange: event => setOwnerEndUserId(event.target.value) })),
    !ownerEndUserId.trim()
      ? h(Switch, { label: t('sharedWithEndUsers'), checked: account.sharedWithEndUsers === true, disabled: disabled || busy, onChange: next => { void write([{ op: 'set', path: [...base, 'sharedWithEndUsers'], value: next }]); } })
      : null,
    h('div', { style: row },
      h(Button, { variant: 'primary', size: 'sm', disabled: disabled || busy, onClick: () => { void save(); } }, t(busy ? 'saving' : 'save')),
      removing ? [
        h(Button, { key: 'keep', variant: 'outline', size: 'sm', disabled: busy, onClick: () => setRemoving(false) }, t('keep')),
        h(Button, { key: 'confirm', variant: 'outline', size: 'sm', disabled: busy, onClick: () => { void write([{ op: 'unset', path: base }]); } }, t('confirmRemove')),
      ] : h(Button, { variant: 'outline', size: 'sm', disabled: disabled || busy, onClick: () => setRemoving(true) }, t('remove'))),
    h(Notice, { message }));
}

function AddAccount({ t, scope, taken, onClose }: { t: Translate; scope: SettingsFormScope<GitConfigState>; taken: string[]; onClose: () => void }): React.ReactNode {
  const { busy, message, setMessage, write } = useWrite(scope, t);
  const [id, setId] = React.useState('');
  const [host, setHost] = React.useState('');
  const [username, setUsername] = React.useState('x-access-token');
  const [token, setToken] = React.useState('');
  const [credentialRef, setCredentialRef] = React.useState('');
  const [reposText, setReposText] = React.useState('');
  const [workspacesText, setWorkspacesText] = React.useState('');
  const [ownerEndUserId, setOwnerEndUserId] = React.useState('');
  const [allowPush, setAllowPush] = React.useState(false);
  const [sharedWithEndUsers, setSharedWithEndUsers] = React.useState(false);

  const fillGitHub = () => {
    setId(current => current || 'github');
    setHost('github.com');
    setUsername('x-access-token');
  };
  const fillGitLab = () => {
    setId(current => current || 'gitlab');
    setHost('gitlab.com');
    setUsername('oauth2');
  };

  const save = async () => {
    const trimmedId = id.trim();
    if (!ACCOUNT_ID.test(trimmedId) || taken.includes(trimmedId)) { setMessage({ error: true, text: t('invalidId') }); return; }
    const repos = splitList(reposText);
    if (repos.length === 0) { setMessage({ error: true, text: t('invalidRepos') }); return; }
    const value: GitAccount = {
      id: trimmedId,
      enabled: true,
      host: host.trim().toLowerCase(),
      username: username.trim() || 'x-access-token',
      token,
      credentialRef: credentialRef.trim(),
      repos,
      allowPush,
      workspaces: splitList(workspacesText),
      ownerEndUserId: ownerEndUserId.trim(),
      sharedWithEndUsers: ownerEndUserId.trim() ? false : sharedWithEndUsers,
      identity: { name: '', email: '' },
    };
    if (await write([{ op: 'set', path: ['accounts', String(taken.length)], value }])) onClose();
  };

  return h('section', { 'aria-label': t('add'), style: card },
    h('div', { style: { ...row, justifyContent: 'space-between' } },
      h('strong', null, t('add')),
      h('div', { style: row },
        h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: fillGitHub }, t('githubPreset')),
        h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: fillGitLab }, t('gitlabPreset')))),
    h('p', { style: muted }, t('presetHint')),
    h(Labeled, { label: t('ruleId'), hint: t('ruleIdHint') }, h(Input, { value: id, spellCheck: false, onChange: event => setId(event.target.value) })),
    h(Labeled, { label: t('host'), hint: t('hostHint') }, h(Input, { value: host, spellCheck: false, placeholder: 'github.com', onChange: event => setHost(event.target.value) })),
    h(Labeled, { label: t('username'), hint: t('usernameHint') }, h(Input, { value: username, spellCheck: false, onChange: event => setUsername(event.target.value) })),
    h('div', { style: { display: 'grid', gap: 6 } },
      h('span', { style: { fontWeight: 500, fontSize: 13 } }, t('token')),
      h('span', { style: muted }, t('tokenHint')),
      h(SecretInput, { t, label: t('token'), placeholder: 'github_pat_...', value: token, disabled: busy, onChange: setToken })),
    h(Labeled, { label: t('credentialRef'), hint: t('credentialRefHint') }, h(Input, { value: credentialRef, spellCheck: false, onChange: event => setCredentialRef(event.target.value) })),
    h(Labeled, { label: t('repos'), hint: t('reposHint') }, h(Input, { value: reposText, spellCheck: false, placeholder: 'org/repo, org/*', onChange: event => setReposText(event.target.value) })),
    h(Switch, { label: t('allowPush'), checked: allowPush, disabled: busy, onChange: setAllowPush }),
    h('span', { style: muted }, t('allowPushHint')),
    h(Labeled, { label: t('workspaces'), hint: t('workspacesHint') }, h(Input, { value: workspacesText, spellCheck: false, placeholder: 'default', onChange: event => setWorkspacesText(event.target.value) })),
    h(Labeled, { label: t('ownerEndUserId'), hint: t('ownerEndUserIdHint') }, h(Input, { value: ownerEndUserId, spellCheck: false, onChange: event => setOwnerEndUserId(event.target.value) })),
    !ownerEndUserId.trim()
      ? h(Switch, { label: t('sharedWithEndUsers'), checked: sharedWithEndUsers, disabled: busy, onChange: setSharedWithEndUsers })
      : null,
    h('div', { style: row },
      h(Button, { variant: 'primary', size: 'sm', disabled: busy, onClick: () => { void save(); } }, t(busy ? 'saving' : 'save')),
      h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: onClose }, t('cancel'))),
    h(Notice, { message }));
}
