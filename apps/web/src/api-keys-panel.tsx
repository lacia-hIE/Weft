import React, { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, post } from './api.ts';
import { Button, Input, Modal, Tag, IconPlusOutlineRegular } from './runtime/primitives.ts';
import type { EnvironmentRecord } from '../../../packages/control-plane/src/contracts.ts';
import {
  ALL_ENVIRONMENTS,
  API_SCOPES,
  type ApiKeyRecord,
  type ApiScope,
} from '../../../packages/api-auth/src/contracts.ts';
import './api-keys-dialog.css';
import './api-keys-panel.css';

const dateTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

export const EXPIRY_OPTIONS: { label: string; seconds?: number }[] = [
  { label: '永不过期' },
  { label: '7 天', seconds: 7 * 24 * 60 * 60 },
  { label: '30 天', seconds: 30 * 24 * 60 * 60 },
  { label: '90 天', seconds: 90 * 24 * 60 * 60 },
  { label: '365 天', seconds: 365 * 24 * 60 * 60 },
];

export const SCOPE_GROUPS: { label: string; scopes: ApiScope[] }[] = [
  { label: '环境管理', scopes: ['environments:read', 'environments:write', 'environments:lifecycle'] },
  { label: 'Sandbox', scopes: ['sandboxes:read', 'sandboxes:write', 'sandboxes:exec', 'sandboxes:snapshot'] },
  { label: 'Session 与 Run', scopes: ['sessions:read', 'sessions:write', 'sessions:run', 'sessions:approve'] },
  { label: 'Agent 与配置', scopes: ['agents:read', 'agents:write', 'config:read', 'config:write', 'tokens:mint', 'keys:read', 'keys:write'] },
];

const UNIFIED_PRESETS: { label: string; environmentId?: string; scopes: ApiScope[] }[] = [
  {
    label: '全环境全权限 (*)',
    environmentId: ALL_ENVIRONMENTS,
    scopes: [...API_SCOPES],
  },
  {
    label: '环境编排 (*)',
    environmentId: ALL_ENVIRONMENTS,
    scopes: ['environments:read', 'environments:write', 'environments:lifecycle', 'keys:read', 'keys:write'],
  },
  {
    label: 'Runtime 常用',
    scopes: [
      'sandboxes:read',
      'sandboxes:write',
      'sandboxes:exec',
      'sandboxes:snapshot',
      'sessions:read',
      'sessions:write',
      'sessions:run',
      'sessions:approve',
      'agents:read',
      'tokens:mint',
    ],
  },
  {
    label: '仅 Sandbox',
    scopes: ['sandboxes:read', 'sandboxes:write', 'sandboxes:exec', 'sandboxes:snapshot'],
  },
  {
    label: '只读观察',
    scopes: ['environments:read', 'sandboxes:read', 'sessions:read', 'agents:read'],
  },
];

function keyStatus(record: ApiKeyRecord): { label: string; inactive: boolean } {
  if (record.revokedAt) return { label: '已撤销', inactive: true };
  if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return { label: '已过期', inactive: true };
  return { label: '有效', inactive: false };
}

export function ApiKeysPanel({
  environments,
  initialEnvFilter = 'all',
}: {
  environments: EnvironmentRecord[] | undefined;
  initialEnvFilter?: string;
}): ReactNode {
  const cloudEnvs = useMemo(
    () => (environments ?? []).filter(env => env.kind !== 'local' && env.status !== 'deleted'),
    [environments],
  );
  const envNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const env of environments ?? []) map.set(env.id, env.name);
    return map;
  }, [environments]);

  const [keys, setKeys] = useState<ApiKeyRecord[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [envFilter, setEnvFilter] = useState<string>(initialEnvFilter);
  const [search, setSearch] = useState('');
  const [hideInactive, setHideInactive] = useState(false);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [targetEnv, setTargetEnv] = useState<string>(ALL_ENVIRONMENTS);
  const [expiry, setExpiry] = useState<string>('');
  const [scopes, setScopes] = useState<ApiScope[]>(UNIFIED_PRESETS[0]!.scopes);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  // Secret & rotation state
  const [createdSecret, setCreatedSecret] = useState<{
    key: ApiKeyRecord;
    token: string;
    replacedKeyId?: string;
  }>();
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState<string>();
  const [rotatingId, setRotatingId] = useState<string>();

  // Quickstart & Access Bypass check
  const [showQuickstart, setShowQuickstart] = useState(false);
  const [snippetTab, setSnippetTab] = useState<'curl' | 'sdk'>('sdk');
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkResult, setCheckResult] = useState<{ tone: 'ok' | 'warn'; text: string }>();

  useEffect(() => {
    setEnvFilter(initialEnvFilter);
  }, [initialEnvFilter]);

  async function load(): Promise<void> {
    setLoading(true);
    setError('');
    try {
      const result = await api<{ keys: ApiKeyRecord[] }>('api-keys');
      setKeys(result.keys);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 API Keys 失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const filteredKeys = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (keys ?? []).filter(item => {
      if (envFilter !== 'all' && item.environmentId !== envFilter) return false;
      if (hideInactive && keyStatus(item).inactive) return false;
      if (q && !item.name.toLowerCase().includes(q) && !item.prefix.toLowerCase().includes(q) && !item.environmentId.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [keys, envFilter, hideInactive, search]);

  const activeCount = useMemo(
    () => (keys ?? []).filter(item => !keyStatus(item).inactive).length,
    [keys],
  );

  function toggleScope(scope: ApiScope): void {
    setScopes(current =>
      current.includes(scope)
        ? current.filter(item => item !== scope)
        : [...current, scope],
    );
  }

  function openCreate(): void {
    setCreateError('');
    setName('');
    setExpiry('');
    setTargetEnv(envFilter === 'all' ? ALL_ENVIRONMENTS : envFilter);
    setScopes(envFilter === 'all' || envFilter === ALL_ENVIRONMENTS ? UNIFIED_PRESETS[0]!.scopes : UNIFIED_PRESETS[2]!.scopes);
    setCreateOpen(true);
  }

  async function handleCreate(): Promise<void> {
    if (creating || !name.trim() || scopes.length === 0) return;
    setCreating(true);
    setCreateError('');
    setCopied(false);
    try {
      const expiresInSeconds = expiry ? Number(expiry) : undefined;
      const created = await post<{ key: ApiKeyRecord; token: string }>('api-keys', {
        name: name.trim(),
        environmentId: targetEnv,
        scopes,
        ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
      });
      setCreatedSecret({ key: created.key, token: created.token });
      setKeys(current => [created.key, ...(current ?? [])]);
      if (envFilter !== 'all' && envFilter !== created.key.environmentId) {
        setEnvFilter('all');
      }
      setCreateOpen(false);
      setShowQuickstart(true);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : '创建 API Key 失败');
    } finally {
      setCreating(false);
    }
  }

  async function handleRotate(source: ApiKeyRecord): Promise<void> {
    if (rotatingId) return;
    setRotatingId(source.id);
    setError('');
    setCopied(false);
    try {
      const created = await post<{ key: ApiKeyRecord; token: string }>('api-keys', {
        name: source.name,
        environmentId: source.environmentId,
        scopes: source.scopes,
      });
      setCreatedSecret({ key: created.key, token: created.token, replacedKeyId: source.id });
      setKeys(current => [created.key, ...(current ?? [])]);
    } catch (err) {
      setError(err instanceof Error ? err.message : '轮换 API Key 失败');
    } finally {
      setRotatingId(undefined);
    }
  }

  async function handleRevoke(keyId: string): Promise<void> {
    if (revokingId) return;
    setRevokingId(keyId);
    setError('');
    try {
      await api(`api-keys/${keyId}`, { method: 'DELETE' });
      const nowIso = new Date().toISOString();
      setKeys(current => current?.map(item => (item.id === keyId ? { ...item, revokedAt: nowIso } : item)));
      setCreatedSecret(current => (current?.replacedKeyId === keyId ? { key: current.key, token: current.token } : current));
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销 API Key 失败');
    } finally {
      setRevokingId(undefined);
    }
  }

  async function runConnectivityCheck(): Promise<void> {
    if (checkBusy) return;
    setCheckBusy(true);
    setCheckResult(undefined);
    try {
      const token = createdSecret?.token;
      const response = await fetch('/api/v1/whoami', {
        method: 'GET',
        credentials: 'omit',
        redirect: 'manual',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        setCheckResult({
          tone: 'warn',
          text: `请求被重定向（HTTP ${response.status || 302}）：当前域名尚未为 /api/v1/* 配置 Access Bypass，外部 SDK 请求会被登录页拦截。请在 Cloudflare Zero Trust 为 ${location.origin}/api/v1/* 添加 Bypass 应用。`,
        });
        return;
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        setCheckResult({
          tone: 'warn',
          text: `返回了非 JSON 响应（${contentType || 'unknown'}，HTTP ${response.status}）：/api/v1/* 可能仍受浏览器登录保护，请检查 Access Bypass 配置。`,
        });
        return;
      }
      const data = await response.json() as { keyEnvironmentId?: string; environmentId?: string; error?: { code?: string } };
      if (response.status === 200) {
        setCheckResult({
          tone: 'ok',
          text: `连通正常（HTTP 200）：已使用当前新建密钥鉴权通过（范围：${data.keyEnvironmentId === ALL_ENVIRONMENTS ? '全部环境 (*)' : data.environmentId}），Access Bypass 配置生效。`,
        });
      } else if (response.status === 401 && data.error?.code === 'AUTH_MISSING') {
        setCheckResult({
          tone: 'ok',
          text: '网关已放行（HTTP 401 AUTH_MISSING）：/api/v1/* 已跳过 Access 登录拦截并正确要求 Bearer 密钥。',
        });
      } else {
        setCheckResult({
          tone: 'warn',
          text: `收到 JSON 响应（HTTP ${response.status}，${data.error?.code ?? 'UNKNOWN'}），请检查密钥状态或环境配置。`,
        });
      }
    } catch (err) {
      setCheckResult({
        tone: 'warn',
        text: `检测失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setCheckBusy(false);
    }
  }

  const demoToken = createdSecret?.token ?? 'weft_sk_YOUR_API_KEY';
  const demoEnv = createdSecret?.key.environmentId ?? (envFilter !== 'all' ? envFilter : ALL_ENVIRONMENTS);
  const curlSnippet = demoEnv === ALL_ENVIRONMENTS
    ? `# 1. 验证身份\ncurl -sS ${location.origin}/api/v1/whoami \\\n  -H "Authorization: Bearer ${demoToken}"\n\n# 2. 创建新环境并在该环境中创建 Sandbox\ncurl -sS -X POST ${location.origin}/api/v1/environments \\\n  -H "Authorization: Bearer ${demoToken}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"id":"preview-1","name":"Preview 1"}'`
    : `curl -sS ${location.origin}/api/v1/whoami \\\n  -H "Authorization: Bearer ${demoToken}"\n\ncurl -sS -X POST ${location.origin}/api/v1/sandboxes \\\n  -H "Authorization: Bearer ${demoToken}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"backend":"auto","ttlSeconds":3600}'`;

  const sdkSnippet = demoEnv === ALL_ENVIRONMENTS
    ? `import { Weft } from '@weft/sdk';\n\nconst weft = new Weft({ baseUrl: '${location.origin}', apiKey: '${demoToken}' });\nconst env = await weft.environments.create({ id: 'preview-1', name: 'Preview 1' });\nconst scoped = weft.withEnvironment(env.id);\nconst sandbox = await scoped.sandboxes.create({ backend: 'auto', ttlSeconds: 3600 });`
    : `import { Weft } from '@weft/sdk';\n\nconst weft = new Weft({ baseUrl: '${location.origin}', apiKey: '${demoToken}' });\nconst sandbox = await weft.sandboxes.create({ backend: 'auto', ttlSeconds: 3600 });\nconst res = await sandbox.exec('echo hello');`;

  function envLabel(environmentId: string): string {
    if (environmentId === ALL_ENVIRONMENTS) return '全部环境 (*)';
    const label = envNameMap.get(environmentId);
    return label ? `${label} (${environmentId})` : environmentId;
  }

  return (
    <div className="apikeys-panel">
      <section className="home-intro">
        <div>
          <h1>API Keys</h1>
          <p>统一管理程序化访问密钥（<code>weft_sk_*</code>）。选择「全部环境 (<code>*</code>)」可通过 API 创建与编排环境，或限定单个环境实现最小权限隔离。</p>
        </div>
        <div className="home-intro-actions">
          <a className="home-docs-link" href="/docs#auth">鉴权指南</a>
          <Button variant="primary" icon={<IconPlusOutlineRegular size={16} />} onClick={openCreate}>
            创建 API Key
          </Button>
        </div>
      </section>

      {createdSecret && (
        <div className="apikeys-secret-box" role="status">
          <p>
            <strong>已创建密钥「{createdSecret.key.name}」</strong>（{envLabel(createdSecret.key.environmentId)}）：明文仅展示一次，离开页面后无法再次查看。
          </p>
          <div className="apikeys-secret-actions">
            <Input
              aria-label="新建 API Key 明文"
              readOnly
              autoComplete="off"
              value={createdSecret.token}
              onFocus={event => event.currentTarget.select()}
            />
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                void navigator.clipboard.writeText(createdSecret.token)
                  .then(() => setCopied(true))
                  .catch(() => setError('无法自动复制，请手动选中并复制密钥。'));
              }}
            >
              {copied ? '已复制' : '复制密钥'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setCreatedSecret(undefined)}>收起</Button>
          </div>
          {createdSecret.replacedKeyId && (
            <div className="apikeys-rotate-banner">
              <span>已为原密钥生成新副本，部署更新完成后可一键撤销旧密钥：</span>
              <Button
                variant="outline"
                size="sm"
                disabled={revokingId === createdSecret.replacedKeyId}
                onClick={() => void handleRevoke(createdSecret.replacedKeyId!)}
              >
                {revokingId === createdSecret.replacedKeyId ? '正在撤销旧密钥…' : '立即撤销旧密钥'}
              </Button>
            </div>
          )}
        </div>
      )}

      <section className="apikeys-check-card" aria-label="Runtime API 接入与连通性检查">
        <div className="apikeys-check-head">
          <div className="apikeys-check-title">
            <strong>Runtime API 入口：<code>{location.origin}/api/v1/*</code></strong>
            <span>浏览器 Cookie 不会生效；生产环境需在 Cloudflare Access 为 <code>/api/v1/*</code> 配置 Bypass。</span>
          </div>
          <div className="apikeys-check-actions">
            <Button variant="outline" size="sm" disabled={checkBusy} onClick={() => void runConnectivityCheck()}>
              {checkBusy ? '检测中…' : '检测 /api/v1/* 连通性'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setShowQuickstart(value => !value)}>
              {showQuickstart ? '收起接入示例' : '查看接入示例'}
            </Button>
          </div>
        </div>
        {checkResult && (
          <p className="apikeys-check-result" data-tone={checkResult.tone} role="status">
            {checkResult.text}
          </p>
        )}
        {showQuickstart && (
          <>
            <div className="apikeys-tabs" role="tablist" aria-label="示例代码语言">
              <button type="button" role="tab" className="apikeys-tab" aria-selected={snippetTab === 'sdk'} onClick={() => setSnippetTab('sdk')}>
                @weft/sdk
              </button>
              <button type="button" role="tab" className="apikeys-tab" aria-selected={snippetTab === 'curl'} onClick={() => setSnippetTab('curl')}>
                curl
              </button>
            </div>
            <pre className="apikeys-snippet">{snippetTab === 'sdk' ? sdkSnippet : curlSnippet}</pre>
          </>
        )}
      </section>

      <div className="apikeys-toolbar">
        <div className="apikeys-toolbar-search">
          <Input
            aria-label="搜索 API Key"
            placeholder="按名称、前缀或环境 ID 搜索…"
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
        </div>
        <select
          aria-label="按环境筛选密钥"
          className="apikeys-select"
          value={envFilter}
          onChange={event => setEnvFilter(event.target.value)}
        >
          <option value="all">全部范围</option>
          <option value={ALL_ENVIRONMENTS}>全部环境 (*)</option>
          {cloudEnvs.map(env => (
            <option key={env.id} value={env.id}>{env.name} ({env.id})</option>
          ))}
        </select>
        <label className="apikeys-toggle">
          <input
            type="checkbox"
            checked={hideInactive}
            onChange={event => setHideInactive(event.target.checked)}
          />
          <span>仅看有效</span>
        </label>
        <Button variant="ghost" size="sm" disabled={loading} onClick={() => void load()}>刷新</Button>
      </div>

      <div className="home-list-heading">
        <h2>密钥列表</h2>
        {keys && <span>共 {keys.length} 个 · {activeCount} 个有效</span>}
      </div>

      {error && <p className="home-error" role="alert">{error}</p>}

      {loading && !keys ? (
        <p className="apikeys-empty">正在加载…</p>
      ) : filteredKeys.length === 0 ? (
        <p className="apikeys-empty">
          {keys && keys.length > 0 ? '没有符合当前筛选条件的 API Key。' : '尚未创建任何 API Key，点击右上角「创建 API Key」开始。'}
        </p>
      ) : (
        <div className="apikeys-list">
          {filteredKeys.map(item => {
            const status = keyStatus(item);
            return (
              <div key={item.id} className="apikeys-item">
                <div className="apikeys-item-top">
                  <div className="apikeys-item-title">
                    <strong>{item.name}</strong>
                    <Tag tone="outline">{status.label}</Tag>
                    <Tag tone="outline">{envLabel(item.environmentId)}</Tag>
                  </div>
                  {!status.inactive && (
                    <div className="apikeys-item-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={rotatingId === item.id || Boolean(revokingId)}
                        onClick={() => void handleRotate(item)}
                      >
                        {rotatingId === item.id ? '轮换中…' : '轮换'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={revokingId === item.id || Boolean(rotatingId)}
                        onClick={() => void handleRevoke(item.id)}
                      >
                        {revokingId === item.id ? '撤销中…' : '撤销'}
                      </Button>
                    </div>
                  )}
                </div>
                <div className="apikeys-item-meta">
                  <code>{item.prefix}_…</code>
                  <span>创建于 {dateTimeFormat.format(new Date(item.createdAt))}</span>
                  {item.expiresAt && <span>到期：{dateTimeFormat.format(new Date(item.expiresAt))}</span>}
                  {item.lastUsedAt && <span>最近使用：{dateTimeFormat.format(new Date(item.lastUsedAt))}</span>}
                </div>
                <div className="apikeys-item-scopes">
                  {item.scopes.map(scope => (
                    <Tag key={scope} tone="outline">{scope}</Tag>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Modal
        open={createOpen}
        title="创建 API Key"
        closeLabel="关闭"
        className="apikeys-dialog"
        onClose={() => { if (!creating) setCreateOpen(false); }}
        footer={
          <>
            <Button variant="outline" disabled={creating} onClick={() => setCreateOpen(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={creating || !name.trim() || scopes.length === 0}
              onClick={() => void handleCreate()}
            >
              {creating ? '正在创建…' : '创建 API Key'}
            </Button>
          </>
        }
      >
        <div className="apikeys-body">
          <div className="apikeys-presets">
            {UNIFIED_PRESETS.map(preset => (
              <Button
                key={preset.label}
                variant="ghost"
                size="sm"
                disabled={creating}
                onClick={() => {
                  setScopes([...preset.scopes]);
                  if (preset.environmentId) setTargetEnv(preset.environmentId);
                }}
              >
                {preset.label}
              </Button>
            ))}
          </div>

          <div className="apikeys-row">
            <div className="apikeys-field">
              <label className="home-field-label" htmlFor="unified-apikey-name">名称</label>
              <Input
                id="unified-apikey-name"
                data-modal-autofocus
                placeholder="例如：platform-deployer / backend-worker"
                maxLength={80}
                value={name}
                disabled={creating}
                onChange={event => setName(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) void handleCreate();
                }}
              />
            </div>
            <div className="apikeys-field">
              <label className="home-field-label" htmlFor="unified-apikey-expiry">有效期</label>
              <select
                id="unified-apikey-expiry"
                className="apikeys-select"
                value={expiry}
                disabled={creating}
                onChange={event => setExpiry(event.target.value)}
              >
                {EXPIRY_OPTIONS.map(option => (
                  <option key={option.label} value={option.seconds === undefined ? '' : String(option.seconds)}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="apikeys-field">
            <label className="home-field-label" htmlFor="unified-apikey-env">可访问环境范围</label>
            <select
              id="unified-apikey-env"
              className="apikeys-select"
              value={targetEnv}
              disabled={creating}
              onChange={event => setTargetEnv(event.target.value)}
            >
              <option value={ALL_ENVIRONMENTS}>全部环境 (*) — 可创建、管理与切换任意环境</option>
              {cloudEnvs.map(env => (
                <option key={env.id} value={env.id}>仅限环境：{env.name} ({env.id})</option>
              ))}
            </select>
            <p className="apikeys-hint">
              {targetEnv === ALL_ENVIRONMENTS
                ? '使用该密钥调用 /api/v1/sandboxes 或 /api/v1/sessions 时，可通过 X-Weft-Environment 请求头指定目标环境（未传时默认 default）。'
                : '该密钥仅能访问此单个环境，且环境删除时会自动失效。'}
            </p>
          </div>

          <div className="apikeys-field">
            <span className="home-field-label">权限范围（至少选择一项）</span>
            <div className="apikeys-group-grid">
              {SCOPE_GROUPS.map(group => (
                <div key={group.label} className="apikeys-group">
                  <span className="apikeys-group-label">{group.label}</span>
                  <div className="apikeys-scopes">
                    {group.scopes.map(scope => (
                      <label key={scope} className="apikeys-scope-item">
                        <input
                          type="checkbox"
                          checked={scopes.includes(scope)}
                          disabled={creating}
                          onChange={() => toggleScope(scope)}
                        />
                        <code>{scope}</code>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {createError && <p className="home-error" role="alert">{createError}</p>}
        </div>
      </Modal>
    </div>
  );
}
