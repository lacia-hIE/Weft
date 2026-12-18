# Weft 后续架构设计：统一 Agent 注册中心、本地 CLI Runner 与 Code Mode 增强

- **状态**：Proposed（设计草案，作为 Phase 2B / Phase 3 实施蓝图）
- **前置基线**：已完成并上线至 `main`（commit `9e0a388`）
  - [runtime-platform-phase1.md](file:///home/ubuntu/github/Weft/docs/architecture/runtime-platform-phase1.md)：统一 API Key（`*` 全环境/单环境）、Capability Token、独立 Sandbox + R2 快照、DO Alarm TTL & Webhook Outbox、Web 控制台 API Center
  - [engine-adapter-protocol.md](file:///home/ubuntu/github/Weft/docs/architecture/engine-adapter-protocol.md)：北向 **AG-UI v1** + 内置 Cordis 桥接插件（零修改 DSH 内核）+ 统一 `InterruptRegistry` / `/resume`、南向 **ACP 容器引擎**（含 `session/load` 多轮恢复与 `weft_acp_events` 持久化）、全套 SDK 配置中心（`/api/v1/plugins`、`/api/v1/config/*`）、`@cloudflare/computer@0.11.6`（`CodemodeBackend` + `computerd 0.11.6`）

---

## 1. 领域模型与持久化边界（总纲）

为确保后续扩展（本地 CLI、外部 HTTP Agent、Code Mode、自托管 Selvedge）不引入概念混乱，平台严格遵守以下四层边界：

| 领域对象 | 角色定位 | 存储位置 | 持久化内容 | 明确不存什么 |
|---|---|---|---|---|
| **Environment** | 多租户共享控制面 | `EnvironmentDO` SQLite | 模型提供商、只写不读凭据、远程 MCP Servers、运行时策略、已安装插件包、Agent 蓝图、Runner 注册表与索引 | 业务代码文件、会话对话明细 |
| **Agent** | 版本化不可变蓝图 | `EnvironmentDO` SQLite | `id`、`revision`、`persona`、`plugins[]`（Cordis 插件组合清单与配置）、`model`、运行目标（`runtime` / `engine`） | 对话历史、文件本体、运行态中断 |
| **Session** | 单条对话与执行轨迹 | 独立 `SessionDO` SQLite | 首次执行锁定的 `agent_document` 快照与 `workspace_id`、Append-only 事件流（DSH 事件 / `weft_acp_events`）、`acp_session_id`、Webhook 重试队列 | 工作区代码文件本体 |
| **Sandbox** | 隔离文件系统与算力 | 独立 `WorkspaceDO` SQLite + R2 | `/workspace/**` 文件树与版本号、私有附件、TTL 过期时间、独立 R2 快照 | 对话历史、平台密钥、Agent 配置 |

### 关键不变量
1. **定义态解耦、运行态绑定**：
   - `AgentSpec` 与 `Sandbox` 可独立创建、1 对 N / N 对 1 组合；
   - 一旦某条 **Session** 发起首轮执行，该 Session 内部永久锁定其绑定的执行环境（切换 `sandboxId` 返回 `409 WORKSPACE_MISMATCH`），不影响同一 Agent 新建的其他 Session。
2. **零上游入侵与平台可移植性**：
   - 不修改 `deepseek-harness/` 上游源码；
   - 所有状态、队列与调度严格基于 DO SQLite + DO Alarms + Hibernatable WebSockets，不强依赖 Cloudflare 专属 Queues / Workflows，保持对自托管 `workerd`（如 Selvedge）的完整兼容。

---

## 2. Part 1：统一 Agent 注册中心与本地 CLI Runner（`weft-runner`）

### 2.1 目标
让 Weft 不只托管运行在 Cloudflare Workers / Containers 上的云端 Agent，还能把**用户本机电脑、内网开发机、私有 GPU 服务器上的任意 CLI Agent**（Claude Code、Codex、Gemini CLI、Aider、自研 Python/Go/Rust 脚本）或**外部自建 HTTP Agent** 统一注册成 Weft 里的在线 Agent，对外统一暴露为标准 **AG-UI v1 / `weft-v1` API** 与 **Interrupt/Resume 审批流**。

### 2.2 整体拓扑

```text
  Web Console / Mobile / @weft/sdk / IM (统一消费 AG-UI v1 & POST /runs/:id/resume)
                                      │
                                      ▼
                     Weft Control Plane (EnvironmentDO)
            ┌──────────────────────────────────────────────────┐
            │            Unified Agent Registry                │
            │  • cloud-dsh     -> SessionDO (workerd)          │
            │  • cloud-acp     -> WorkspaceContainerDO         │
            │  • runner-acp    -> RunnerGatewayDO (反向 WS)     │
            │  • remote-agui   -> 外部 HTTPS AG-UI 服务端       │
            └───────────────┬──────────────────┬───────────────┘
                            │                  │
                            ▼                  ▼
                   [Cloud Execution]    [RunnerGatewayDO (Hibernatable WS)]
                                               ▲
                                               │ Outbound TLS WebSocket (零入站端口)
                                               │
                                      [weft-runner CLI (用户本机 / GPU 机器)]
                                        ├─ 本地目录 --cwd (本地主权)
                                        ├─ 本地 OAuth / .env 凭据 (不出本机)
                                        └─ 托管 ACP 子进程 (claude-agent-acp / codex / python...)
```

### 2.3 统一 Agent 运行目标声明（`AgentRuntimeTarget`）

在 `AgentSpec` 与 `POST /api/v1/sessions` 中统一 `engine` / `runtime` 声明（向后兼容缺省 `dsh`）：

```ts
export type AgentRuntimeTarget =
  | { type: 'dsh' }
  | {
      type: 'acp'; // 云端容器 ACP（已实现）
      command: string[];
      cwd?: string;
      env?: Record<string, string>;
      envSecretRefs?: Record<string, string>;
      containerInstance?: 'basic' | 'standard-1' | 'standard-2';
      permissionPolicy?: 'ask' | 'allow' | 'deny';
      timeoutMs?: number;
    }
  | {
      type: 'runner-acp'; // 远程/本地 CLI Runner 托管的 ACP Agent
      /** 精确绑定某台 Runner，或按标签池自动调度空闲在线节点（二选一） */
      runnerId?: string;
      selector?: { tags: string[] };
      /** Runner 本地白名单中注册的逻辑 Agent ID */
      remoteAgentId: string;
      permissionPolicy?: 'ask' | 'allow' | 'deny';
      timeoutMs?: number;
    }
  | {
      type: 'remote-agui'; // 外部自建 AG-UI HTTP/SSE 服务
      url: string; // 强制公网 HTTPS（走现有 SSRF destination() 校验）
      credentialRef?: string;
      timeoutMs?: number;
    };
```

### 2.4 `RunnerGatewayDO`（Hibernatable WebSocket 反向隧道）

在每个 `Environment` 内（或按 `runnerId` 独立寻址）引入 **`RunnerGatewayDO`**，利用 Cloudflare / `workerd` 原生 **WebSocket Hibernation** 实现空闲零计费：

1. **连接与鉴权**：
   - 新增 API Key Scope：`runners:connect`（允许接入 Runner 隧道，归入 `NON_DELEGABLE_CAPABILITY_SCOPES`）与 `runners:read`；
   - 后续补充一次性设备配对码流程（类似现有 `local-host`，扫码/复制配对码换取仅绑定单个 `runnerId` 的设备 Token，支持控制台一键踢下线并吊销）；
   - 连接端点：`GET wss://<domain>/api/v1/runners/connect`（带 `Authorization: Bearer weft_sk_...` 与可选 `X-Weft-Environment`）。
2. **注册握手与在线状态表（`weft_runners` in `EnvironmentDO`）**：
   - Runner 建连后发送 `runner.hello`：
     ```json
     {
       "type": "runner.hello",
       "runnerId": "macbook-pro",
       "name": "Alice's MacBook Pro",
       "tags": ["mac", "arm64", "claude-code"],
       "maxConcurrency": 2,
       "agents": [
         {
           "id": "claude-local",
           "title": "Local Claude Code",
           "protocol": "acp",
           "cwd": "/Users/alice/projects/weft",
           "capabilities": { "loadSession": true, "fs": true, "terminal": true }
         }
       ]
     }
     ```
   - `RunnerGatewayDO` 同步登记到 `EnvironmentDO.weft_runners`，并自动在 `/api/v1/runners` 与统一 Agent 列表中可见（带 `status: 'online' | 'offline'`、`activeRuns`、`lastHeartbeatAt`）。
3. **按 `runId` 多路复用帧协议（一条 WS 承载多个并发 Run）**：
   - Cloud → Runner：`run.open`（`runId`, `remoteAgentId`, `sessionId`, `resumeSessionId?`, `mcpServers?`）、`run.acp`（`runId`, `line: string`）、`run.cancel`（`runId`）、`ping`；
   - Runner → Cloud：`run.ready`（`runId`）、`run.acp`（`runId`, `line: string`）、`run.stderr`（`runId`, `chunk`）、`run.exit`（`runId`, `exitCode`, `signal?`, `error?`）、`pong`；
   - **零重复实现协议层**：在 `packages/engine-acp` 中新增 **`TunnelAcpTransport`**（实现现有 `AcpLineTransport` 接口），直接喂给现有 `AcpClient` + `runAcpTurn` + `AgUiRunEncoder` + `InterruptRegistry` + `weft_acp_events`。
4. **掉线与容错**：
   - WebSocket 断开时，`RunnerGatewayDO` 立即将 Runner 标记 `offline`，并向该 Runner 上所有活跃的 `TunnelAcpTransport` 触发 `onClose({ error: 'RUNNER_DISCONNECTED' })`，使进行中的 Run 干净落盘 `failed(RUNNER_DISCONNECTED)` 并触发 Webhook 回调。

### 2.5 本地 CLI：`packages/runner-cli`（`@weft/runner`）

提供极简零重依赖 Node.js CLI（可 `npx @weft/runner` 运行）：

```bash
# 单命令快速接入任意本地 ACP Agent
npx @weft/runner connect \
  --url https://weft.luxuncang.com \
  --token weft_sk_... \
  --runner-id macbook-pro \
  --agent-id my-mac-claude \
  --cwd ~/projects/my-app \
  --tags mac,local-repo \
  --permission-policy ask \
  -- claude-agent-acp

# 多 Agent 配置文件模式
npx @weft/runner up --config ./weft-agents.json
```

### 2.6 本地主权与安全边界（强约束）
- **零入站端口**：永远由本机 CLI 主动 Outbound TLS WebSocket 连接云端，兼容家庭宽带、公司内网与 NAT；
- **本地凭据绝不上云**：本机已登录的 Claude Code / Codex / Gemini OAuth 或 `.env` 密钥只存在于本机子进程环境，云端完全不可见；
- **命令白名单与目录锁定**：云端只能调用 Runner 启动时**显式注册的 `remoteAgentId`**，禁止云端下发任意未注册命令；`--cwd` 目录边界、读写权限与 `--permission-policy` 由本机进程强制锁定，云端只能收紧、不可提权；
- **双向审批一致**：本机设置 `--permission-policy ask` 时，Agent 发出的 `session/request_permission` 沿隧道回传 Weft `InterruptRegistry`，用户从 Web/SDK/IM 点击确认后才继续执行。

### 2.7 新增 REST API 与 `@weft/sdk` 接口
- `GET /api/v1/runners`（`runners:read`）：列出环境内已注册 Runner（在线状态、标签、暴露的 Agent 列表、当前并发数）
- `GET /api/v1/runners/:runnerId`（`runners:read`）：查看单个 Runner 详情
- `DELETE /api/v1/runners/:runnerId`（`runners:connect` 或 `environments:write`）：踢下线并移除注册记录
- `GET /api/v1/runners/connect`（WebSocket Upgrade，`runners:connect`）：Runner 隧道入口
- SDK：`weft.runners.{list, get, disconnect}`，调用侧无缝复用 `weft.sessions.create({ engine: { type: 'runner-acp', runnerId, remoteAgentId } })` + `session.runAgUi(...)`。

---

## 3. Part 2：`@cloudflare/computer@0.11.6` 能力深度释放

基于刚升级完成的 `@cloudflare/computer@0.11.6`，低成本解锁以下高价值能力：

### 3.1 `CodemodeBackend` 能力扩展
目前 [packages/workspace/src/javascript.ts](file:///home/ubuntu/github/Weft/packages/workspace/src/javascript.ts) 仅挂载了 `codemode:approval` 且 `/api/v1/sandboxes/:id/eval` 为同步阻塞模式。后续增强：
1. **可选宿主模块配置**（在 `weft-javascript` 命名空间与 `/api/v1/config/runtime` 中可控）：
   - `codemode:git`（`@cloudflare/computer/modules/git`）：无需启动 Linux 容器，毫秒级 JS 内直接操作工作区 Git；
   - `codemode:tools`（`@cloudflare/computer/modules/tools`）：允许模型在单次 Code Mode 执行中循环组合调用工具，降低多步 Tool Call 延迟与 Token 消耗；
   - `codemode:browser`（`@cloudflare/computer/modules/browser`，可选）：当部署启用浏览器渲染服务时，提供带会话锁的 `browser.*` 能力；
   - 可配置 `egress` 策略（默认完全断网 `null`，可选开启受控公网 `CodemodeEgressPolicy`）。
2. **异步 Eval 任务与审批恢复 API**：
   - `POST /api/v1/sandboxes/:id/eval` 支持 `async: true`（立即返回 `202` + `taskId`）；
   - 新增 `GET /api/v1/sandboxes/:id/eval/:taskId`、`POST .../cancel`、`POST .../approve`（响应 `codemode:approval` 挂起请求），与 [javascript.ts](file:///home/ubuntu/github/Weft/packages/workspace/src/javascript.ts) 已有持久化重放能力完全打通。
3. **Headless `cloud-dsh` 按需挂载 `javascript_task`**：
   - 当 `AgentSpec.plugins` 或环境配置启用 `weft-javascript` 时，在 [runtime-options.ts](file:///home/ubuntu/github/Weft/apps/worker/src/runtime-options.ts) 的 `!presentation` 路径下同样挂载 `mountComputerJavaScript`，让 Headless API 会话与 Web 工作台能力一致。

### 3.2 Worker Shell 扩展命令组（零容器强化）
目前 `WorkspaceDO` 给 `WorkerShellBackend` 仅挂载了 `curlCommands`。`@cloudflare/computer@0.11.6` 内置了以下零容器命令组：
- `@cloudflare/computer/shell/jq`、`yq`、`sqlite`、`python`、`js-exec`、`xan`、`file`、`html-to-markdown`

设计在 `workspace-runtime` 命名空间中新增可选字段：
```ts
workerShellCommands?: Array<'curl' | 'jq' | 'yq' | 'sqlite' | 'python' | 'js-exec' | 'html-to-markdown' | 'file' | 'xan'>;
```
默认开启高频轻量集（`['curl', 'jq', 'file', 'html-to-markdown']`），其余按需勾选，大幅提升「仅 Worker」无容器模式的实用性并避免不必要地冷启容器。

---

## 4. Part 3：轻量纯 Workerd 引擎（`weft-loop`）与 DO 休眠级 HITL

针对高并发 API Agent、轻量自动化工作流和超长等待审批场景，新增零 DSH 依赖的纯 Workerd 引擎 `packages/engine-weft-loop`：
- 直接基于仓库已有的 `@earendil-works/pi-ai` + `WorkspaceDO` 工具 + 远程 MCP 客户端实现极简 Agent 循环；
- **DO 休眠级 Durable Interrupt/Resume**：
  - 遇到审批或人类提问时，将完整推理上下文（messages + pendingToolCall + stepCount）Checkpoint 落盘到 `SessionDO` SQLite，发送 AG-UI `RUN_FINISHED (outcome: 'interrupt')` 后**立即结束当前请求并释放内存**（DO 进入休眠零计费，即使人类 24 小时后再确认也没问题）；
  - 收到 `POST /api/v1/runs/:runId/resume` 时自动唤醒 `SessionDO`、读回 Checkpoint、注入审批结果并续跑后续步骤。

---

## 5. Part 4：控制台编排 UI、线上实测与 `@weft/sdk` 独立发包

1. **Web 控制台增强**：
   - 顶栏与设置页补齐 **「Runners / Agents」视图**：实时显示在线本地 CLI 节点、复制一键接入命令、一键踢下线/吊销、查看运行统计；
   - **「工作区运行环境」页增强**：增加 Worker Shell 扩展命令组与 Codemode 宿主模块开关；
   - **AG-UI 调试面板**：支持在控制台直接选择 `cloud-dsh` / `cloud-acp` / `runner-acp` 创建测试会话，实时观察 AG-UI 事件流与交互式审批恢复。
2. **`@weft/sdk` 与 `@weft/runner` 独立发包**：
   - 为 `packages/sdk` 与 `packages/runner-cli` 配置独立 `package.json`、构建产物（ESM + `.d.ts`）与 Quickstart 示例；
   - 同步更新 `README.md`、`README.zh-CN.md` 与 `docs/deployment.md`。
3. **生产端到端验收清单**：
   - 在已启用 Cloudflare Containers 的 `weft.luxuncang.com` 上，用真实 API Key 执行：
     - `weft.config.*` 配置模型/凭据/MCP；
     - `weft.sandboxes` 跑 `worker` / `container` / `eval`（Codemode）与 R2 快照克隆；
     - 容器内真实 ACP 脚本（`node` / `python3`）端到端 AG-UI 流 + 多轮 `session/load` + 审批恢复；
     - 本机 `weft-runner` 隧道接入线上 `weft.luxuncang.com` 跑通本地 CLI 驱动与审批恢复。

---

## 6. 建议实施顺序与里程碑

| 阶段 | 交付内容 | 核心验收指标 |
|---|---|---|
| **Phase 2B**（1–2 个 PR） | **Code Mode & Worker Shell 增强**（`codemode:git`/`tools`、异步 Eval + 审批 API、Worker Shell 命令组配置化、Headless `javascript_task`） | Miniflare 单测覆盖 `codemode:git`、异步 Eval 审批恢复与 Worker Shell `jq`/`sqlite` |
| **Phase 2C**（2 个 PR） | **统一 Agent 注册中心 + 本地 CLI Runner**（`RunnerGatewayDO`、`TunnelAcpTransport`、`/api/v1/runners*`、`packages/runner-cli`） | 本地子进程经真实 WS 隧道连 Miniflare/线上 Weft，完整跑通 AG-UI 流、`session/load`、审批恢复与断线容错 |
| **Phase 3A**（1–2 个 PR） | **控制台 Runners/Agents 编排 UI + `@weft/sdk` & `@weft/runner` 独立打包文档** | Playwright 浏览器回归全绿，外部项目可直接安装 `@weft/sdk` 与 `@weft/runner` 接入 |
| **Phase 3B**（按需） | **`packages/engine-weft-loop`（纯 Workerd 轻量循环 + DO 休眠级 Interrupt/Resume）** | DO 模拟冷重启后通过 `POST /runs/:id/resume` 完整续跑中断任务 |
