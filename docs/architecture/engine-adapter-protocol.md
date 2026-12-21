# Weft Engine Adapter 交互协议设计（RFC）

> 状态：Proposed · 参考标准：**AG-UI**（Agent-User Interaction Protocol）、**ACP**（Agent Client Protocol, JSON-RPC 2.0）、**MCP**（Model Context Protocol）。

## 1. 设计目标与协议定位

Weft Phase 1 已建立独立的程序化入口（`/api/v1/*`）、独立 Sandbox 原语（`WorkspaceDO`）与持久会话控制面（`SessionDO`），但底层执行引擎仍直接耦合在 DeepSeek Harness（DSH）上。

Phase 2 的核心目标是引入 **Engine Adapter 抽象层**，实现：
1. **Runtime 与 Engine 解耦**：`SessionDO` 持有权威事件日志、中断/审批状态、预算与 Sandbox 绑定；Agent 执行逻辑作为可插拔 Engine 接入，DSH 退化为默认内置引擎 `engine: "dsh"`。
2. **协议各司其职，不重复造轮子**：
   - **北向（Runtime ↔ 前端 / SDK / 业务应用）对齐 AG-UI**：标准事件流、推理块、工具参数流式拼装、JSON Patch 状态同步（`STATE_SNAPSHOT` / `STATE_DELTA`）与一等公民 `Interrupt / Resume`。
   - **南向（SessionDO ↔ 外部/容器 Agent 进程）对齐 ACP（JSON-RPC 2.0）**：利用 ACP 的双向通信，把 Weft 的 `WorkspaceDO`（文件系统 + 命令/PTY）与审批网关作为 **Host Capability** 注入任意 Coding Agent（Claude Code、Codex、Gemini CLI、OpenCode、自定义 Python/TS Agent）。
   - **工具层复用 MCP**：沿用环境已有的 `packages/native-mcp` 配置，在初始化会话时统一透传给所有 Engine。

| 边界 | 参考标准 | 传输载体 | 解决的核心问题 |
|---|---|---|---|
| **北向：Runtime → 客户端** | **AG-UI** | SSE / WebSocket | 前端实时流式渲染、状态增量同步（Plan/Diff/Usage）、人工审批中断与恢复 |
| **南向：Runtime ↔ Engine** | **ACP**（进程内用 TS SPI，跨进程用 JSON-RPC 2.0） | 进程内函数调用 / `processd` stdio / WebSocket | 统一驱动任意 Agent，并让 Agent 反向调用宿主 FS、Terminal 与权限审批 |
| **工具侧：Engine ↔ 工具** | **MCP** | Streamable HTTP / SSE | 统一外部工具发现与调用（跨 Engine 共享环境级 MCP 配置） |
| **横向：Agent ↔ Agent** | **A2A**（Phase 3 预留） | HTTP + Agent Card | 跨平台、跨组织多 Agent 互操作 |

---

## 2. 总体架构

```mermaid
flowchart LR
  subgraph North["北向接入层 (AG-UI / Weft SDK)"]
    SDK["@weft/sdk / 业务后端"]
    AGUI_UI["AG-UI 兼容前端<br/>(SSE / WS + JSON Patch)"]
    ACP_IDE["IDE 客户端 (可选 Phase 3)<br/>Zed / JetBrains via ACP"]
  end

  subgraph Kernel["SessionDO — Durable Runtime Kernel"]
    CODEC["Northbound Codec<br/>Weft Wire v1 ↔ AG-UI v1"]
    JOURNAL["Canonical Event Journal (SQLite)<br/>+ State Store + Interrupt Table"]
    HOST["HostCapabilityBroker<br/>FS / Exec / Terminal / Secrets / MCP / Permission"]
    SPI["AgentEngine SPI"]
  end

  subgraph Engines["可插拔 Agent Engines (packages/engine-*)"]
    DSH["engine: dsh<br/>(DeepSeek Harness 适配器)"]
    LOOP["engine: weft-loop<br/>(轻量纯 Workerd 循环, pi-ai)"]
    ACP["engine: acp<br/>(容器内 ACP 进程:<br/>Claude Code / Codex / 自定义)"]
    REMOTE["engine: remote-acp<br/>(外部 HTTPS/WS 远程 Engine)"]
  end

  SDK & AGUI_UI & ACP_IDE <--> CODEC
  CODEC <--> JOURNAL
  JOURNAL <--> SPI
  SPI <--> HOST
  SPI --> DSH & LOOP & ACP & REMOTE
  ACP -.->|"ACP 双向回调 (fs/*, terminal/*, session/request_permission)"| HOST
  HOST <--> WDO["WorkspaceDO + Container / Dynamic Worker"]
```

---

## 3. 核心内部契约：`AgentEngine` SPI（`packages/engine-core`）

无论底层是进程内 JS（`dsh`、`weft-loop`）还是容器内子进程（`acp`），对 `SessionDO` 统一暴露同一个最小、强类型的 TypeScript SPI：

### 3.1 能力协商（借鉴 ACP `initialize`）

```ts
export interface EngineCapabilities {
  streamingText: boolean;
  streamingReasoning: boolean;
  streamingToolArgs: boolean;
  stateDelta: boolean;             // 是否支持 AG-UI STATE_SNAPSHOT / STATE_DELTA
  durableInterruptResume: boolean; // 审批/提问等待期间是否支持 DO 彻底休眠并在恢复后续跑
  hostFilesystem: boolean;         // 是否通过宿主 WorkspaceDO 读写文件
  hostTerminal: boolean;           // 是否通过宿主 WorkspaceDO/Container 执行命令
  mcpServers: boolean;             // 是否接受环境透传的 MCP 服务器清单
  sessionResume: boolean;          // 是否支持跨进程/冷重启加载历史上下文
}
```

### 3.2 宿主能力回调（借鉴 ACP Client Methods）

Engine 不直接持有 Cloudflare `env`、密钥或未受限 DO Stub，只能通过 `HostCapabilityBroker` 访问授权资源：

```ts
export interface HostCapabilityBroker {
  readonly tenantId: string;
  readonly environmentId: string;
  readonly sessionId: string;
  readonly sandboxId?: string;

  /** 文件系统桥接（对应 ACP fs/read_text_file, fs/write_text_file → WorkspaceDO） */
  fs: {
    readText(path: string, range?: { line?: number; limit?: number }): Promise<{ content: string; version: string }>;
    writeText(path: string, content: string, expectedVersion?: string | null): Promise<{ version: string }>;
    list(path: string): Promise<{ path: string; type: 'file' | 'directory'; size: number }[]>;
    stat(path: string): Promise<{ type: 'file' | 'directory'; size: number; version: string } | null>;
  };

  /** 命令与终端桥接（对应 ACP terminal/create, output, wait_for_exit, kill → WorkspaceDO） */
  terminal: {
    create(input: { command: string; cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{ terminalId: string }>;
    output(terminalId: string): Promise<{ output: string; truncated: boolean; exitCode?: number }>;
    waitForExit(terminalId: string): Promise<{ exitCode: number; signal?: string }>;
    kill(terminalId: string): Promise<void>;
    release(terminalId: string): Promise<void>;
  };

  /** 人工审批与提问门禁（对应 ACP session/request_permission → AG-UI Interrupt） */
  requestInterrupt(input: InterruptRequest): Promise<InterruptResolution>;

  /** 环境级 MCP 清单与受控凭据解析 */
  listMcpServers(): Promise<readonly McpServerDescriptor[]>;
  resolveSecret(ref: string): Promise<string | undefined>;

  /** 统一预算检查与用量上报（Phase 2 Metering 接入点） */
  meterUsage(delta: UsageDelta): Promise<{ budgetExceeded: boolean; remainingUsd?: number }>;
}
```

### 3.3 Engine 执行生命周期

```ts
export interface EngineRunInput {
  runId: string;
  sessionId: string;
  input: ContentBlock[];           // 支持 text / image / resource（兼容 ACP ContentBlock）
  history?: CanonicalMessage[];    // 供无状态或冷重启引擎恢复上下文
  model?: { provider: string; model: string; maxTokens?: number };
  systemPrompt?: string;
  state?: Record<string, unknown>; // AG-UI 共享应用状态初始快照
  resume?: InterruptResolution[];  // 从 Interrupt 恢复时传入（对应 AG-UI ResumeEntry）
  signal: AbortSignal;
}

export interface AgentEngine {
  readonly id: string;             // 'dsh' | 'weft-loop' | 'acp' | 'remote-acp'
  initialize(host: HostCapabilityBroker, config: Record<string, unknown>): Promise<EngineCapabilities>;
  run(input: EngineRunInput, emit: (event: CanonicalEvent) => void): Promise<EngineRunResult>;
  cancel(runId: string): Promise<void>;
  dispose(): Promise<void>;
}
```

---

## 4. 北向事件协议：对齐 AG-UI v1

Phase 1 已定义 `packages/runtime-protocol` 中的 `RuntimeEvent`。在 Phase 2 中，我们把规范内部事件（`CanonicalEvent`）扩展为 **AG-UI 完整超集**，并在 `/api/v1/sessions/:id/runs` 支持通过 `?protocol=ag-ui`（或 `Accept: application/vnd.ag-ui+event-stream`）直接输出标准 AG-UI 事件流，同时 100% 向后兼容 Phase 1 的默认 `weft-v1` 格式。

标准客户端也可直接提交 `RunAgentInput`，通过 HTTP/SSE 或 WebSocket 连接，内置 DSH 支持客户端工具。参见 [标准 AG-UI 接入](./standard-ag-ui.md)。

### 4.1 完整事件映射表（Canonical ↔ AG-UI ↔ ACP）

| 分类 | AG-UI 标准事件 | Weft `weft-v1`（向后兼容） | ACP `session/update` 来源 | 说明 |
|---|---|---|---|---|
| **生命周期** | `RUN_STARTED` | `run.started` | `session/prompt` 受理 | 携带 `threadId`(=`sessionId`), `runId`, `timestamp` |
| | `STEP_STARTED` / `STEP_FINISHED` | `step.started` / `step.completed` | 内部推理/工具轮次 | 标识 Agent Loop 的每个 Step 边界 |
| | `RUN_FINISHED` | `run.completed` / `run.cancelled` | `session/prompt` 响应 | 携带 `outcome: 'success' \| 'interrupt' \| 'cancelled'`、`usage`、`interrupt` |
| | `RUN_ERROR` | `run.failed` | JSON-RPC Error | 携带 `code`, `message`, `retryable` |
| **推理过程** | `REASONING_START` / `REASONING_MESSAGE_CONTENT` / `REASONING_END` | `message.delta (channel: 'reasoning')` | `agent_thought_chunk` | 思考过程流，独立于正文消息，前端可折叠展示 |
| **正文消息** | `TEXT_MESSAGE_START` / `TEXT_MESSAGE_CONTENT` / `TEXT_MESSAGE_END` | `message.delta (channel: 'text')` + `message.completed` | `agent_message_chunk` | 按 `messageId` 组织流式增量；持久化时合并完整消息 |
| **工具调用** | `TOOL_CALL_START` / `TOOL_CALL_ARGS` / `TOOL_CALL_END` | `tool.started` | `tool_call` (`status: 'pending' \| 'in_progress'`) | 支持流式输出 JSON 参数增量 |
| | `TOOL_CALL_RESULT` | `tool.completed` | `tool_call_update` (`status: 'completed' \| 'failed'`) | 携带 `toolCallId`, `content`, `ok` |
| **共享状态** | `STATE_SNAPSHOT` | `state.snapshot` | `plan` / `available_commands_update` | 全量状态快照（Plan、Todo、工作区 Diff 摘要、预算余量） |
| | `STATE_DELTA` | `state.delta` | 增量更新 | RFC 6902 **JSON Patch** 增量数组，极低带宽同步复杂 UI |
| **人工介入** | `RUN_FINISHED (outcome: 'interrupt')` + `CUSTOM (weft.interrupt)` | `approval.required` / `question.asked` | `session/request_permission` | 统一的审批/提问挂起语义 |
| **扩展事件** | `CUSTOM` | `custom` | `_meta` / 自定义通知 | 如 `weft.usage`、`weft.workspace.diff`、`weft.subagent.*` |

### 4.2 统一的 Interrupt / Resume 状态机（适配 DO 休眠）

把审批（工具写文件、执行危险命令、联网请求）和提问（`ask_user_question`）抽象为同一种 **Interrupt** 机制：

```text
RUNNING ──(requestInterrupt)──▶ INTERRUPTED (持久化至 SessionDO SQLite)
   ▲                                  │
   │                                  ├─ 向 SSE/Webhook 发送 approval.required / RUN_FINISHED(interrupt)
   │                                  ├─ 若引擎支持 durableInterruptResume：释放内存，DO 休眠零计费
   │                                  ├─ 若为容器内 ACP 进程：挂起 JSON-RPC 响应（受超时保护）
   │                                  ▼
   └─── POST /api/v1/runs/:id/resume (或 /approve, /reply) ───┘
```

- 客户端通过统一的 `POST /api/v1/runs/:runId/resume` 提交 `{ interruptId, decision / answer }`（Phase 1 已预留的 `/approve` 与 `/reply` 作为其语义别名保留）。
- 如果等待超时或用户取消，自动以 `denied` / `cancelled` 结束 Run 并写入审计日志。

---

## 5. 南向 ACP 适配设计：`engine: "acp"`（托管任意容器 Coding Agent）

Weft 的容器运行时（[apps/workspace-container/process-service.mjs](file:///home/ubuntu/github/Weft/apps/workspace-container/process-service.mjs)）已经通过 WebSocket 暴露了流式 `stdin / stdout / stderr` 子进程接口。因此接入 ACP 引擎**无需改造容器底层协议**，只需在 `SessionDO` 侧运行一个轻量的 **ACP JSON-RPC 2.0 Client**（`packages/engine-acp`）：

### 5.1 启动与握手流程

1. `SessionDO` 通过 `WorkspaceDO` 的 `PROCESS_PATH` 启动容器内指定的 ACP Agent 命令（如 `claude-agent-acp`、`codex-acp`、`gemini --acp` 或用户自定义脚本），以换行分隔的 JSON-RPC 2.0 读写 `stdin / stdout`（`stderr` 归集为诊断日志）。
2. `SessionDO` 发送 `initialize`：
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "initialize",
     "params": {
       "protocolVersion": 1,
       "clientCapabilities": {
         "fs": { "readTextFile": true, "writeTextFile": true },
         "terminal": true
       },
       "clientInfo": { "name": "weft-runtime", "version": "0.4.0" }
     }
   }
   ```
3. 发送 `session/new`（或冷重启恢复时发送 `session/load`），传入：
   - `cwd`: `/workspace`（挂载同一个 `WorkspaceDO` FUSE 卷）
   - `mcpServers`: 从 `EnvironmentDO` 解析的已授权远程 MCP 列表
4. 发送 `session/prompt`，持续消费 Agent 发回的 `session/update` 通知，实时翻译为 `CanonicalEvent`（进而输出为 AG-UI 或 `weft-v1` SSE），并在收到 `session/prompt` 的 JSON-RPC Response 时结束本次 Run。

### 5.2 双向宿主回调桥接

当容器内的 ACP Agent 反向发起 JSON-RPC Request 时，`packages/engine-acp` 按以下规则路由回 `HostCapabilityBroker`：

| ACP Agent → Client 请求 | Weft 内部路由 | 安全与一致性保障 |
|---|---|---|
| `fs/read_text_file` | `WorkspaceDO.call(scope, { type: 'read', ... })` | 强校验 `/workspace` 边界，隔离 `/.weft` 私有附件区 |
| `fs/write_text_file` | `WorkspaceDO.call(scope, { type: 'write', ... })` | 自动推进 `WorkspaceDO` 单调文件版本并触发变更通知 |
| `terminal/create` | `WorkspaceDO.exec(scope, ...)` | 统一走环境 `sandboxMode`、容器规格与超时控制 |
| `terminal/output` / `wait_for_exit` / `kill` / `release` | 对应 `execId` 缓冲区与 `WorkspaceDO.killExec` | 有界输出截断（防爆内存），Run 结束自动回收孤儿进程 |
| `session/request_permission` | `host.requestInterrupt(...)` | 转换为 AG-UI Interrupt / `approval.required`；支持环境策略自动放行或人工审批 |

### 5.3 安全边界与失败恢复

- **凭据不裸露进容器环境（可选代理模式）**：敏感模型 Key 可通过受控的本地代理或按会话短期 Token 注入，避免任意命令 `env` 一把打印全部环境密钥。
- **单行消息上限与背压**：JSON-RPC 单帧限制 4 MiB；超过限制或解析失败时终止进程并产生 `RUN_ERROR(ENGINE_PROTOCOL_ERROR)`。
- **容器休眠与重启恢复**：容器空闲 10 分钟休眠后 ACP 子进程退出；下一次 `session/prompt` 到来时，若引擎声明 `sessionResume: true`，自动拉起进程并调用 `session/load`；否则以 `SessionDO` 持久化的 `CanonicalMessage[]` 重建上下文。

---

## 6. Agent 配置声明（选择 Engine）

在 `AgentSpec` 与 `POST /api/v1/sessions` 中引入可选 `engine` 字段（缺省为 `dsh`，100% 向后兼容）：

```json
{
  "engine": {
    "type": "acp",
    "command": ["npx", "-y", "@example/my-acp-agent"],
    "envSecretRefs": { "OPENAI_API_KEY": "openai" },
    "permissionPolicy": "ask"
  }
}
```

三种内置引擎定位清晰互补：

| Engine | 运行位置 | 适用场景 | 优势 |
|---|---|---|---|
| `dsh`（默认） | `SessionDO`（workerd） | 完整工作台、Cordis 插件生态、PTC、Agent Teams | 与现有 Web UI 100% 兼容 |
| `weft-loop` | `SessionDO`（workerd，基于 `@earendil-works/pi-ai`） | 轻量 API Agent、高并发无容器、极速冷启动、完全可休眠 HITL | 零 DSH 耦合、体积极小、天然支持 AG-UI `STATE_DELTA` |
| `acp` | `WorkspaceContainerDO`（Linux 容器） | 托管 Claude Code / Codex / Gemini CLI / 自研 Python/Go/Rust Agent | 标准协议零改造成本接入生态全部 Coding Agent |

---

## 7. 实施状态

1. **已完成 — 北向 AG-UI v1 + 内置 Cordis 桥接插件（零修改 DSH 内核）**
   - [ag-ui.ts](file:///home/ubuntu/github/Weft/packages/runtime-protocol/src/ag-ui.ts)（`AgUiRunEncoder`）、[interrupts.ts](file:///home/ubuntu/github/Weft/packages/runtime-protocol/src/interrupts.ts)（`InterruptRegistry`）、[bridge-plugin.ts](file:///home/ubuntu/github/Weft/packages/runtime-protocol/src/bridge-plugin.ts)（`WeftRuntimeEventBridge`）；
   - `/api/v1/sessions/:id/runs` 支持 `?protocol=ag-ui` 与 `Accept: application/vnd.ag-ui+event-stream`，`GET /api/v1/runs/:id` 返回 `pendingInterrupts`，`POST /api/v1/runs/:id/(resume|approve|reply)` 实时解除挂起。
2. **已完成 — 南向 ACP JSON-RPC 2.0 引擎（`packages/engine-acp`）**
   - [contracts.ts](file:///home/ubuntu/github/Weft/packages/engine-acp/src/contracts.ts)、[transport.ts](file:///home/ubuntu/github/Weft/packages/engine-acp/src/transport.ts)（`ProcessServiceAcpTransport` 复用 `WorkspaceDO` `PROCESS_PATH`）、[host.ts](file:///home/ubuntu/github/Weft/packages/engine-acp/src/host.ts)（`fs/*`、`terminal/*`、`session/request_permission` 宿主回调）、[client.ts](file:///home/ubuntu/github/Weft/packages/engine-acp/src/client.ts)（`AcpClient` + `runAcpTurn`）；
   - `POST /api/v1/sessions` 与 `@weft/sdk` 支持 `engine: { type: 'acp', command, cwd?, env?, envSecretRefs?, containerInstance?, permissionPolicy?, timeoutMs? }`，事件无缝输出为 AG-UI v1 或 `weft-v1`。
3. **后续规划 — `packages/engine-weft-loop`（轻量纯 Workerd 引擎）与控制台 Engine 选择器**
   - 基于 `@earendil-works/pi-ai` 实现零 DSH 依赖的纯 Workerd 轻量循环与 DO 休眠级 Interrupt/Resume；
   - 控制台 UI 支持配置 ACP/DSH 引擎。
