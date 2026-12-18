import React, { useEffect, useState, type ReactNode } from 'react';
import { api, post } from './api.ts';
import { Button, Input, Modal, Tag } from './runtime/primitives.ts';
import type { EnvironmentRecord } from '../../../packages/control-plane/src/contracts.ts';
import { API_SCOPES, type ApiKeyRecord, type ApiScope } from '../../../packages/api-auth/src/contracts.ts';
import './api-keys-dialog.css';

const dateTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

const EXPIRY_OPTIONS: { label: string; seconds?: number }[] = [
  { label: '永不过期' },
  { label: '7 天', seconds: 7 * 24 * 60 * 60 },
  { label: '30 天', seconds: 30 * 24 * 60 * 60 },
  { label: '90 天', seconds: 90 * 24 * 60 * 60 },
  { label: '365 天', seconds: 365 * 24 * 60 * 60 },
];

const SCOPE_PRESETS: { label: string; scopes: ApiScope[] }[] = [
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
    scopes: ['sandboxes:read', 'sessions:read', 'agents:read'],
  },
];

function keyStatus(record: ApiKeyRecord): { label: string; inactive: boolean } {
  if (record.revokedAt) return { label: '已撤销', inactive: true };
  if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return { label: '已过期', inactive: true };
  return { label: '有效', inactive: false };
}

export function ApiKeysDialog({
  environment,
  onClose,
  onOpenGlobal,
}: {
  environment: EnvironmentRecord;
  onClose: () => void;
  onOpenGlobal?: () => void;
}): ReactNode {
  const [keys, setKeys] = useState<ApiKeyRecord[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState<string>('');
  const [scopes, setScopes] = useState<ApiScope[]>(SCOPE_PRESETS[0]!.scopes);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string>();
  const [createdToken, setCreatedToken] = useState<{ name: string; token: string }>();
  const [copied, setCopied] = useState(false);

  const basePath = `environments/${environment.id}/api-keys`;

  async function load(): Promise<void> {
    setLoading(true);
    setError('');
    try {
      const result = await api<{ keys: ApiKeyRecord[] }>(basePath);
      setKeys(result.keys);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 API Keys 失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [environment.id]);

  function toggleScope(scope: ApiScope): void {
    setScopes(current =>
      current.includes(scope)
        ? current.filter(item => item !== scope)
        : [...current, scope],
    );
  }

  async function handleCreate(): Promise<void> {
    if (creating || !name.trim() || scopes.length === 0) return;
    setCreating(true);
    setError('');
    setCopied(false);
    try {
      const expiresInSeconds = expiry ? Number(expiry) : undefined;
      const created = await post<{ key: ApiKeyRecord; token: string }>(basePath, {
        name: name.trim(),
        scopes,
        ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
      });
      setCreatedToken({ name: created.key.name, token: created.token });
      setKeys(current => [created.key, ...(current ?? [])]);
      setName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建 API Key 失败');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(keyId: string): Promise<void> {
    if (revokingId) return;
    setRevokingId(keyId);
    setError('');
    try {
      await api(`${basePath}/${keyId}`, { method: 'DELETE' });
      const nowIso = new Date().toISOString();
      setKeys(current => current?.map(item => (item.id === keyId ? { ...item, revokedAt: nowIso } : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销 API Key 失败');
    } finally {
      setRevokingId(undefined);
    }
  }

  const curlExample = createdToken
    ? `curl -sS ${location.origin}/api/v1/whoami \\\n  -H "Authorization: Bearer ${createdToken.token}"`
    : '';

  return (
    <Modal
      open
      title={`API Keys · ${environment.name}`}
      closeLabel="关闭"
      className="apikeys-dialog"
      onClose={() => { if (!creating && !revokingId) onClose(); }}
      footer={
        <>
          {onOpenGlobal && (
            <Button variant="ghost" disabled={creating || Boolean(revokingId)} onClick={onOpenGlobal}>
              打开全局 API 管理 →
            </Button>
          )}
          <Button variant="outline" disabled={creating || Boolean(revokingId)} onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="apikeys-body">
        <p className="apikeys-hint">
          用于通过 <code>/api/v1/*</code> 或 <code>@weft/sdk</code> 程序化调用当前环境的 Sandbox 与 Agent Runtime。浏览器 Cookie 不会生效；生产环境需为 <code>/api/v1/*</code> 配置 Access Bypass。
        </p>

        {createdToken && (
          <div className="apikeys-secret-box" role="status">
            <p><strong>已创建密钥「{createdToken.name}」</strong>：明文仅显示这一次，关闭弹窗后无法再次查看，请立即妥善保存。</p>
            <div className="apikeys-secret-actions">
              <Input
                aria-label="新建 API Key 明文"
                readOnly
                autoComplete="off"
                value={createdToken.token}
                onFocus={event => event.currentTarget.select()}
              />
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  void navigator.clipboard.writeText(createdToken.token)
                    .then(() => setCopied(true))
                    .catch(() => setError('无法自动复制，请手动选中并复制密钥。'));
                }}
              >
                {copied ? '已复制' : '复制密钥'}
              </Button>
            </div>
            <pre className="apikeys-snippet">{curlExample}</pre>
          </div>
        )}

        <section className="apikeys-section" aria-label="创建新 API Key">
          <div className="apikeys-section-head">
            <h3>新建 API Key</h3>
            <div className="apikeys-presets">
              {SCOPE_PRESETS.map(preset => (
                <Button key={preset.label} variant="ghost" size="sm" disabled={creating} onClick={() => setScopes([...preset.scopes])}>
                  {preset.label}
                </Button>
              ))}
            </div>
          </div>
          <div className="apikeys-row">
            <div className="apikeys-field">
              <label className="home-field-label" htmlFor="apikey-name">名称</label>
              <Input
                id="apikey-name"
                data-modal-autofocus
                placeholder="例如：backend-worker / ci-runner"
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
              <label className="home-field-label" htmlFor="apikey-expiry">有效期</label>
              <select
                id="apikey-expiry"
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
            <span className="home-field-label">权限范围（至少选择一项）</span>
            <div className="apikeys-scopes">
              {API_SCOPES.map(scope => (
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
          <div>
            <Button
              variant="primary"
              disabled={creating || !name.trim() || scopes.length === 0}
              onClick={() => void handleCreate()}
            >
              {creating ? '正在创建…' : '创建 API Key'}
            </Button>
          </div>
        </section>

        {error && <p className="home-error" role="alert">{error}</p>}

        <section className="apikeys-section" aria-label="已有 API Keys">
          <div className="apikeys-section-head">
            <h3>已有密钥{keys ? `（${keys.length}）` : ''}</h3>
            <Button variant="ghost" size="sm" disabled={loading} onClick={() => void load()}>刷新</Button>
          </div>
          {loading && !keys ? (
            <p className="apikeys-empty">正在加载…</p>
          ) : !keys || keys.length === 0 ? (
            <p className="apikeys-empty">当前环境尚未创建任何 API Key。</p>
          ) : (
            <div className="apikeys-list">
              {keys.map(item => {
                const status = keyStatus(item);
                return (
                  <div key={item.id} className="apikeys-item">
                    <div className="apikeys-item-top">
                      <div className="apikeys-item-title">
                        <strong>{item.name}</strong>
                        <Tag tone="outline">{status.label}</Tag>
                      </div>
                      {!status.inactive && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={revokingId === item.id}
                          onClick={() => void handleRevoke(item.id)}
                        >
                          {revokingId === item.id ? '正在撤销…' : '撤销'}
                        </Button>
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
        </section>
      </div>
    </Modal>
  );
}
