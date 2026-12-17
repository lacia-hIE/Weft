# Weft Runtime Platform — Phase 1 RFC（程序化鉴权、独立 Sandbox API 与 Headless Agent Run）

> 状态：Proposed · 目标定位：兼容 Cloudflare Workers 与自托管 `workerd`（如 Selvedge）的开源 Agent Runtime + Sandbox 基础设施。

## 1. 背景与目标

Weft 已在 Durable Objects、Dynamic Workers（`worker_loader`）与 Linux Containers 上跑通了完整的原生运行时，包括：

- **Actor 分层**：`TenantDO` / `EnvironmentDO` / `SessionDO` / `WorkspaceDO` / `ConnectionGatewayDO`；
- **混合沙箱计算**：`WorkspaceDO` 内置 `worker-shell`、`worker-javascript`、`container-shell`（`basic` / `standard-1` / `standard-2`）、`copySnapshot`/`copyAccept` 与乐观锁文件系统；
- **持久会话引擎**：`SessionDO` 内置 SQLite 事件日志、SSE 流式输出与 `Last-Event-ID` 断点续传、原生审批与 `user-questions`；
- **云端与自托管双平台部署**：可部署于 Cloudflare 账号或兼容 `/client/v4` 的自托管 `workerd` 平台（见 [部署文档](../deployment.md)）。

但目前 Weft 的对外入口强绑定 Cloudflare Access 浏览器登录（`packages/tenant/src/index.ts` 拒绝服务凭据）与同源写校验（`assertSameOrigin`），且外部只能通过 DSH 内部 `typert` Remote 协议或插件包交互。

**Phase 1 的目标**是在**不破坏现有浏览器工作台、不破坏上游 DSH 兼容边界、不引入 Cloudflare 独占绑定（如 Queues/Workflows）**的前提下，分三个独立 PR 将 Weft 演进为可编程的 **Agent Runtime + Sandbox 平台**：

1. **PR 1 — 程序化鉴权与 `/api/v1/*` 网关**：引入 API Key 与短效 Capability Token、D1 平台路由表与环境级密钥管理。
2. **PR 2 — 独立 Sandbox API（`/api/v1/sandboxes/*`）**：将 `WorkspaceDO` 的文件、命令执行、隔离 JS、TTL 生命周期与 R2 快照包装为类似 E2B 的独立原语。
3. **PR 3 — Headless Run API（`/api/v1/sessions`、`/api/v1/runs`）与 `@weft/sdk`**：提供独立于 DSH 内部事件结构的稳定 Wire Event v1 协议、异步审批/问答接口与零依赖 TypeScript SDK。

## 2. 核心设计约束

1. **零额外平台绑定，保持 Selvedge 100% 兼容**
   - 仅复用现有 `CONFIG_DB`（D1）、R2、Durable Objects（SQLite + Alarms）、`LOADER` 与可选 Containers。
   - 不强制依赖 Cloudflare Queues 或 Workflows；定时回收（TTL）与异步任务调度基于 DO SQLite + DO Alarms 实现。
2. **严格遵守数据归属边界**（见 [环境数据归属](environment-storage.md)）
   - **D1（平台目录）**只存放需要“在不唤醒任意 DO 前完成鉴权/路由/防分配攻击”的最小索引（`environments` 与新增的 `api_keys`）。
   - **EnvironmentDO SQLite** 存放环境级 Sandbox 注册表、Capability 签名密钥与运行时策略。
   - **WorkspaceDO SQLite** 存放沙箱 VFS、执行状态、容器实例选择与 TTL 到期时间。
   - **SessionDO SQLite** 存放会话事件日志、Run 元数据与审批/问答状态。
3. **人类身份与程序化身份彻底隔离**
   - 浏览器控制台路由（`/v1/tenants/*`、`/v1/me`、UI 静态资源）继续要求 Cloudflare Access 与 `assertSameOrigin`。
   - 程序化入口统一收敛在 `/api/v1/*`，位于主 Worker 的 Access 拦截逻辑之前（与 `/v1/plugin-hooks/*`、`/v1/local-hosts/*` 一致），**禁止读取或接受浏览器 Cookie / `cf-access-jwt-assertion`**，避免任何跨站凭据混用。
   - 部署者在 Cloudflare Access / 自托管网关上只需为 `/api/v1/*` 增加一条 Bypass 策略即可开放程序化调用；未配置 Bypass 时，外部访问仍被网关安全拦截。
4. **生命周期门禁一致**
   - 所有 `/api/v1/*` 请求同样受 `EnvironmentRecord.status === 'ready'` 与 `LifecycleGate` 约束；暂停（`paused`）或删除（`deleted`）的环境立即返回 `409` / `410`。

---

## 3. PR 1：程序化鉴权与 `/api/v1/*` 网关

### 3.1 凭据类型与格式

| 类型 | 前缀 | 校验方式 | 典型用途 |
|---|---|---|---|
| **API Key** | `weft_sk_<keyId>_<secret>` | 解析 `keyId` → 查 D1 `api_keys` → 常量时间比对 `SHA-256(secret)` → 检查 `revoked_at` / `expires_at` 与环境状态 | 后端服务、CI/CD、SDK 调用、自动化脚本 |
| **Capability Token** | `weft_cap_<payloadB64Url>.<sigB64Url>` | 解析 payload（`tenantId`, `environmentId`, `keyId`, `scopes`, `resource`, `endUserId?`, `exp`）→ 按 `keyId` 查 D1 确认签发 Key 未撤销 → 使用对应 EnvironmentDO 的签名密钥验签 HMAC-SHA256 | 授予前端/终端用户临时访问**单个** Sandbox（如 PTY/文件）或**单个** Session（如 SSE 订阅）的最小权限 |

> **安全边界**：
> - `weft_sk_` 明文仅在创建时返回一次，平台只持久化 `key_hash`（SHA-256 hex）与 `key_prefix`（用于展示）。
> - `weft_cap_` 有效期硬上限为 1 小时（默认 15 分钟），且不能用于签发新 Key 或跨资源访问。
> - `weft_sk_` 支持可选的 `allowed_end_users` 或透传 `X-Weft-End-User`（格式 `/^[a-zA-Z0-9_.:-]{1,128}$/`），用于多租户 SaaS 隔离终端用户资源。

### 3.2 权限 Scope 清单

采用 `<resource>:<action>` 细粒度白名单（默认最小授权，无隐式通配）：

- `sandboxes:read`、`sandboxes:write`、`sandboxes:exec`、`sandboxes:snapshot`
- `sessions:read`、`sessions:write`、`sessions:run`、`sessions:approve`
- `agents:read`、`agents:write`
- `tokens:mint`（允许用该 API Key 签发范围不大于自身的短效 `weft_cap_`）
- `keys:read`、`keys:write`（管理当前环境的 API Keys；默认仅控制台人类身份可签发含此 Scope 的 Key）

### 3.3 D1 迁移：`migrations/0008_api_keys.sql`

```sql
-- Programmatic API keys scoped to a single (tenant_id, environment_id).
-- Stored in the platform catalogue so unauthenticated requests are rejected
-- before addressing or allocating any Durable Object.
CREATE TABLE api_keys (
  key_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT
) STRICT;

CREATE INDEX idx_api_keys_env ON api_keys (tenant_id, environment_id, created_at DESC);
```

说明：
- 删除环境时，`TenantDO` 在平台目录清理阶段同步将该环境的 `api_keys` 标记为撤销或删除，确保已删除环境的 Key 立刻失效。
- `last_used_at` 采用节流更新（例如超过 5 分钟才异步 `ctx.waitUntil` 回写 D1），避免高频 API 请求放大 D1 写入。

### 3.4 密钥管理与 Token 签发端点

1. **人类控制台管理入口**（挂载于现有 Access 保护的 `/v1/tenants/:tenantId/environments/:envId/api-keys`，需 `assertSameOrigin`）：
   - `GET .../api-keys`：列出当前环境所有 Key 元数据（不含 `key_hash` 与明文）
   - `POST .../api-keys`：创建 Key，body 为 `{ name, scopes, expiresInSeconds? }`，返回 `{ key, token }`（`token` 仅此一次返回）
   - `DELETE .../api-keys/:keyId`：立即撤销 Key（设置 `revoked_at`）
2. **程序化入口**（`/api/v1/*`）：
   - `GET /api/v1/whoami`：返回当前凭据类型、`tenantId`、`environmentId`、`scopes`、`endUserId?`、`expiresAt?`
   - `POST /api/v1/tokens`（需 `tokens:mint`）：签发绑定单资源的短效 `weft_cap_` Token，body 为 `{ scopes, resource: { kind: 'sandbox' | 'session', id }, endUserId?, ttlSeconds? }`
   - `GET/POST/DELETE /api/v1/api-keys`（需 `keys:read` / `keys:write`）：供 CI/平台自动化轮换 Key

### 3.5 模块组织

新增独立包 `packages/api-auth/`：
- `contracts.ts`：`AuthContext`、`ApiScope`、Zod Schema 与标准错误码（`AUTH_MISSING` / `AUTH_INVALID` / `AUTH_REVOKED` / `AUTH_EXPIRED` / `SCOPE_DENIED` / `RESOURCE_DENIED`）
- `crypto.ts`：WebCrypto `SHA-256`、常量时间比较、`HMAC-SHA256` Capability Token 编解码
- `store.ts`：D1 `api_keys` 读写、撤销与节流 `touchLastUsed`
- `middleware.ts`：解析 `Authorization: Bearer ...`、剥离浏览器头、校验环境可用性，输出强类型 `ApiAuthContext`

新增入口路由 `apps/worker/src/api-v1.ts`：统一承接 `/api/v1/*`，与 `apps/worker/src/index.ts` 解耦。

---

## 4. PR 2：独立 Sandbox API（`/api/v1/sandboxes/*`）

### 4.1 资源模型与生命周期

在 `EnvironmentDO` SQLite 新增 `weft_sandboxes` 登记表（遵循环境本地持久化原则），每条记录对应一个独立的 `WorkspaceDO`（地址沿用 `workspaceAddress({ tenantId, environmentId, workspaceId: sandboxId })`）：

```ts
export interface SandboxRecord {
  id: string;                      // 如 sbx_<random>
  environmentId: string;
  endUserId?: string;
  backend: 'auto' | 'worker' | 'container';
  containerInstance: 'basic' | 'standard-1' | 'standard-2';
  status: 'ready' | 'deleting' | 'deleted';
  createdAt: string;
  expiresAt?: string;              // 可选 TTL；省略表示持久化沙箱
  sourceSnapshotId?: string;
  metadata?: Record<string, string>;
}
```

- **TTL 自动回收**：在 `WorkspaceDO` 内持久化 `weft:sandbox-expires-at`，与现有 `WorkspaceJavaScript` Alarm 共用统一的 `recomputeAlarm()` 调度器（取 `min(jsNextAlarm, expiresAt)`）。到期触发 `alarm()` 时自动停止容器、清理 VFS 并回调 `EnvironmentDO` 标记 `deleted`。
- **与默认工作区隔离**：独立 Sandbox 使用 `sbx_*` 命名空间，与浏览器工作台的 `default` 工作区互不干扰；同时允许在创建 Session 时通过 `sandboxId` 显式挂载给任意 Agent。

### 4.2 REST / Stream / WebSocket 接口规范

所有路径前缀为 `/api/v1/sandboxes`：

| 方法与路径 | Scope | 说明 |
|---|---|---|
| `POST /api/v1/sandboxes` | `sandboxes:write` | 创建沙箱：`{ id?, backend?, containerInstance?, ttlSeconds?, snapshotId?, metadata? }`，返回 `201 SandboxRecord` |
| `GET /api/v1/sandboxes` | `sandboxes:read` | 列出当前环境（或指定 `endUserId`）的活跃沙箱 |
| `GET /api/v1/sandboxes/:id` | `sandboxes:read` | 查看沙箱元数据与容器状态（复用 `WorkspaceDO.containerState`） |
| `DELETE /api/v1/sandboxes/:id` | `sandboxes:write` | 立即销毁沙箱（复用 `WorkspaceDO.nativeLifecycle(..., 'delete')`） |
| `POST /api/v1/sandboxes/:id/exec` | `sandboxes:exec` | 执行命令：`{ command, cwd?, env?, stdin?, timeoutMs?, backend?, sandboxMode?, stream? }`。<br>• `Accept: text/event-stream` 或 `stream: true`：将 `WorkspaceDO.exec` 的 NDJSON 帧实时转为 SSE（`stdout` / `stderr` / `exit`）<br>• 默认 JSON：聚合返回 `{ execId, exitCode, stdout, stderr, truncated, durationMs }` |
| `DELETE /api/v1/sandboxes/:id/exec/:execId` | `sandboxes:exec` | 强制终止正在运行的命令（复用 `WorkspaceDO.killExec`） |
| `POST /api/v1/sandboxes/:id/eval` | `sandboxes:exec` | 在隔离 Dynamic Worker 中运行 JS/TS 代码（复用 `WorkspaceDO.javascript`），支持传入 `code`、`timeoutMs`、文件读写策略 |
| `GET /api/v1/sandboxes/:id/files` | `sandboxes:read` | `?path=/workspace/...`：目录返回列表，文件返回内容与 `version`；`?format=raw` 返回二进制字节流（复用 `bytes` 操作） |
| `PUT /api/v1/sandboxes/:id/files` | `sandboxes:write` | 写入文本或二进制文件，支持可选乐观锁 `expectedVersion`（`null` 表示仅新建） |
| `PATCH /api/v1/sandboxes/:id/files` | `sandboxes:write` | 精确编辑或应用 `patch` hunks（复用 `edit`/`patch` 操作） |
| `DELETE /api/v1/sandboxes/:id/files` | `sandboxes:write` | 删除文件或目录（复用 `delete` 操作） |
| `GET /api/v1/sandboxes/:id/search` | `sandboxes:read` | 文本搜索（复用 `search` 操作） |
| `POST /api/v1/sandboxes/:id/snapshots` | `sandboxes:snapshot` | 将当前沙箱已提交 VFS 流式打包至私有 R2（`snapshots/<tenant>/<env>/<snapshotId>.tar.gz` 或分页 manifest，复用 `WorkspaceDO.copySnapshot`），返回 `{ snapshotId, fileCount, bytes, createdAt }` |
| `WS /api/v1/sandboxes/:id/pty` | `sandboxes:exec` | 交互式 PTY 终端升级（需容器可用），复用现有容器 `PROCESS_PATH` 桥接 |

### 4.3 `backend: 'auto'` 行为约定

- 默认从 `worker-shell` 启动以保持低延迟与零容器开销；
- 若调用方显式指定 `backend: 'container'`，或沙箱配置为 `container`，则直接路由至 `container-shell`（若部署未启用容器，返回 `501 CONTAINER_UNAVAILABLE`）；
- `read-only` 沙箱策略在 `worker-shell` 下由 `WorkspaceDO` 观察器逐操作强制拒绝写操作，在容器模式下由 `sandbox-local` Linux runner 执行。

---

## 5. PR 3：Headless Agent Run API 与 `@weft/sdk`

### 5.1 稳定 Wire Event v1 协议（隔离 DSH 上游变动）

外部应用不应解析 DSH 的内部 `SessionEvent` 或 `typert` 帧。在 `packages/runtime-protocol/` 定义版本化的稳定事件契约：

```ts
export type RuntimeEvent =
  | { type: 'run.started'; seq: number; runId: string; sessionId: string; timestamp: string; model?: { provider: string; model: string } }
  | { type: 'message.delta'; seq: number; runId: string; role: 'assistant'; channel: 'text' | 'reasoning'; delta: string }
  | { type: 'message.completed'; seq: number; runId: string; role: 'assistant'; text: string }
  | { type: 'tool.started'; seq: number; runId: string; toolCallId: string; name: string; input: unknown }
  | { type: 'tool.completed'; seq: number; runId: string; toolCallId: string; name: string; ok: boolean; output: unknown }
  | { type: 'approval.required'; seq: number; runId: string; approvalId: string; action: string; summary: string; details?: unknown }
  | { type: 'question.asked'; seq: number; runId: string; questionId: string; prompt: string; options?: string[] }
  | { type: 'run.completed'; seq: number; runId: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }; stopReason: string }
  | { type: 'run.failed'; seq: number; runId: string; code: string; message: string; retryable: boolean }
  | { type: 'run.cancelled'; seq: number; runId: string };
```

- 每个持久化事件携带单调递增 `seq`，SSE 帧头设置 `id: <seq>`；断线后调用 `GET /api/v1/sessions/:id/events` 携带 `Last-Event-ID: <seq>` 无缝续传。
- 由专用翻译器 `packages/runtime-protocol/src/dsh-adapter.ts` 将 DSH `SessionEvent` / `assistant-stream` 映射为 `RuntimeEvent`。未来升级 DSH 或接入其他 Engine 时，只需更新该适配层，外部 SDK 零破坏。

### 5.2 Session 与 Run 接口规范

| 方法与路径 | Scope | 说明 |
|---|---|---|
| `GET /api/v1/agents` | `agents:read` | 列出当前环境已发布的 Agent 预设与最新 Revision |
| `POST /api/v1/agents` | `agents:write` | 发布或更新 AgentSpec Revision（复用 `EnvironmentDO.publishAgent`） |
| `POST /api/v1/sessions` | `sessions:write` | 创建持久会话：`{ id?, agent?: { id, revision? }, sandboxId?, title?, endUserId?, metadata? }` |
| `GET /api/v1/sessions` | `sessions:read` | 分页列出会话（支持按 `endUserId` 过滤） |
| `GET /api/v1/sessions/:id` | `sessions:read` | 查询会话状态、当前活跃 Run、挂载的 `sandboxId` |
| `POST /api/v1/sessions/:id/runs` | `sessions:run` | 发起一次执行：`{ input, idempotencyKey?, sandboxId?, model?, maxSteps?, stream?, callbackUrl? }`。<br>• `stream: true`（或 `Accept: text/event-stream`）：返回 `RuntimeEvent` SSE 流，同时设置响应头 `X-Weft-Run-Id`<br>• `stream: false`（异步提交）：事件入队确认后立即返回 `202 { runId, status: 'running' }`，支持轮询或 `callbackUrl` 回调 |
| `GET /api/v1/sessions/:id/events` | `sessions:read` | JSON 分页（`?afterSeq=...&limit=...`）或 SSE 断点续传（`Last-Event-ID`） |
| `GET /api/v1/runs/:runId` | `sessions:read` | 查询单次 Run 状态、用量与错误摘要 |
| `POST /api/v1/runs/:runId/cancel` | `sessions:run` | 取消指定 Run（复用 `SessionDO.cancel`） |
| `POST /api/v1/runs/:runId/approve` | `sessions:approve` | 响应原生工具/权限审批（`{ approvalId, decision: 'allow' | 'deny', scope? }`） |
| `POST /api/v1/runs/:runId/reply` | `sessions:run` | 回答 `question.asked`（桥接现有 `user-questions` 协议） |

### 5.3 `callbackUrl` 安全与可靠性（基于 DO Outbox）

- `callbackUrl` 必须通过现有 SSRF 出口校验（仅允许公网 HTTPS 标准端口，复用 `packages/native-plugins/src/network.ts` 的地址检查规则），拒绝私网/环回/元数据地址。
- Run 到达终态（`completed` / `failed` / `cancelled`）或进入等待人工介入态（`approval.required` / `question.asked`）时，写入 `SessionDO` 本地 SQLite Outbox 表，通过 DO Alarm 执行指数退避投递（最多 5 次），并附带 `X-Weft-Signature: sha256=...` 签名头（基于环境级 Webhook Secret）。

### 5.4 TypeScript SDK（`packages/sdk` → `@weft/sdk`）

- **零第三方运行时依赖**：仅使用标准 Web `fetch`、`ReadableStream` 与 `WebSocket`，同时兼容 Node.js 22+、Cloudflare Workers、Deno、Bun 与浏览器。
- **核心类设计**：
  - `new Weft({ baseUrl, apiKey, endUserId? })`
  - `weft.sandboxes.{ create, get, list, delete }` → 返回 `Sandbox` 句柄（`.exec()`, `.eval()`, `.files.{ read, write, edit, delete, list, search }`, `.snapshot()`, `.pty()`）
  - `weft.sessions.{ create, get, list, events }` → 返回 `Session` 句柄（`.run(input, opts)` 返回 `AsyncIterable<RuntimeEvent>` 或异步 `RunHandle`）
  - `weft.runs.{ get, cancel, approve, reply }`
  - `weft.tokens.mint(...)`：用于后端为前端签发单资源 `weft_cap_`

---

## 6. 验证与测试策略

所有 PR 遵循 [CONTRIBUTING.md](../../CONTRIBUTING.md)，无需真实 Cloudflare 账号或模型密钥即可在普通 CI 完整运行：

1. **PR 1 验证（`tests/api-auth.test.ts`）**：
   - D1 迁移 `0008_api_keys.sql` 校验；
   - API Key 创建、哈希校验、撤销后立即 `401`、过期 `401`、跨环境/越权 Scope `403`；
   - Capability Token 单资源锁定（不能用 Sandbox A 的 Token 访问 Sandbox B）、父 Key 撤销后连带失效；
   - 验证 `/api/v1/*` 拒绝浏览器 Cookie 且不受 `Origin` 误杀，而 `/v1/tenants/*` 仍拒绝 Bearer Key。
2. **PR 2 验证（`tests/api-sandboxes.test.ts`）**：
   - 独立创建/列举/删除 Sandbox；
   - `files` CRUD + 乐观锁 `409` + 二进制上传下载；
   - `exec`（Worker Shell 同步 JSON + SSE 流式 + `killExec`）、`eval`（Dynamic Worker JS 隔离）；
   - `snapshots` 写入 R2 并在新 Sandbox 恢复文件一致性；
   - TTL 到期 Alarm 自动清理；
   - 容器测试复用 `WEFT_CONTAINER_TESTS=1` 路径验证 `container-shell` 与 PTY。
3. **PR 3 验证（`tests/api-runs.test.ts` + `tests/sdk.test.ts`）**：
   - 使用脚本化测试模型（`tests/helpers/native.ts`）跑通 `POST /api/v1/sessions/:id/runs` 的 SSE 流、异步提交、`Last-Event-ID` 断点续传、`idempotencyKey` 去重与取消；
   - 验证 `approval.required` → `POST /api/v1/runs/:runId/approve` 完整人工介入闭环；
   - 验证 `@weft/sdk` 针对 Miniflare 本地 Worker 的端到端调用；
   - 验证环境暂停/删除后 `/api/v1/*` 正确返回 `409`/`410`。

---

## 7. 明确的非目标（留待 Phase 2 / Phase 3）

以下能力在 Phase 1 保持接口预留，不在本阶段强行实现，避免范围膨胀：

- **Org / Team 多成员 RBAC**：Phase 1 沿用现有 `tenantId` + `environmentId`，通过 `endUserId` 与多 Key 满足多租户隔离；Phase 2 再引入 `orgs` / `memberships` 表。
- **Engine Adapter 拆包**：Phase 1 默认由 DSH Engine 执行 Run，通过 `RuntimeEvent` 先把外部契约稳定下来；Phase 2 再抽离 `AgentEngine` 接口接入 `weft-loop` 与容器 CLI Agent。
- **完整 Metering / 账单与 OTLP 导出**：Phase 1 在 `run.completed` 中透出基础 Token 用量，Phase 2 引入统一记账表、硬预算熔断与 OTLP HTTP Exporter。
- **自定义容器镜像构建与依赖缓存层**：Phase 2 基于现有 `PluginBuilderDO` 机制扩展。
- **OpenAI Responses / MCP Server 兼容层与 `weft` CLI**：Phase 3 在稳定 `/api/v1/*` 与 `@weft/sdk` 之上作为薄封装交付。
