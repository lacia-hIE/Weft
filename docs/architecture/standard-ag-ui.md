# 标准 AG-UI 接入

Weft 提供基于 [`RunAgentInput`](https://docs.ag-ui.com/sdk/js/core/types) 的 HTTP/SSE 和 WebSocket 接口。现有 SDK 运行接口仍可使用。

| 传输 | 默认 Agent | 指定 Agent |
| --- | --- | --- |
| HTTP/SSE | `POST /api/v1/ag-ui` | `POST /api/v1/agents/{agentId}/ag-ui` |
| WebSocket | `GET /api/v1/ag-ui/ws` | `GET /api/v1/agents/{agentId}/ag-ui/ws` |

## HTTP

标准 [`HttpAgent`](https://docs.ag-ui.com/sdk/js/client/http-agent) 可以直接连接。

```ts
import { HttpAgent } from '@ag-ui/client';

const agent = new HttpAgent({
  url: 'https://weft.example.com/api/v1/ag-ui',
  headers: { Authorization: `Bearer ${token}` },
  threadId: 'my-thread',
});
```

HTTP 请求使用 `application/json`，响应为 `text/event-stream`，每个 `data:` 包含一个标准 AG-UI Event。输入由 `@ag-ui/core` 校验，`RUN_STARTED` 携带客户端提供的 `threadId`、`runId`、`parentRunId` 和原始输入；`STATE_SNAPSHOT` 返回客户端共享状态。Weft 的运行状态通过 `CUSTOM` 事件 `weft.runtime.state` 提供。

任意客户端 `threadId` 会在当前环境和终端用户下映射到一个持久化 SDK 会话，首次运行自动创建。也可以直接将已有 SDK 会话 ID 用作 `threadId`（包括 ACP 会话）。响应头 `X-Weft-Session-Id` 和 `X-Weft-Run-Id` 提供对应的 Weft 会话及物理运行 ID。后续请求继续使用原始 `threadId`，每次提交使用新的 `runId`。

鉴权沿用 `/api/v1` 的 Bearer API Key 或 Capability Token。创建新线程需要 `sessions:write`，执行需要 `sessions:run`，审批需要 `sessions:approve`。全环境 Key 可以使用 `X-Weft-Environment`，按用户隔离可以使用 `X-Weft-End-User`。浏览器 HTTP 跨域请求支持 CORS。已有会话的 Capability Token 只能访问其授权会话。

## WebSocket

WebSocket 发送 JSON 文本帧，每个请求帧为完整 `RunAgentInput`，服务端每帧返回一个标准 AG-UI Event。一次连接可串行进行多轮运行。等待 `RUN_FINISHED` 或 `RUN_ERROR` 后发送下一个输入。

服务端客户端可在握手时发送 `Authorization: Bearer ...`。浏览器使用授权到既有会话的短期 Capability Token。

```ts
const ws = new WebSocket('wss://weft.example.com/api/v1/ag-ui/ws', ['ag-ui', capabilityToken]);
ws.onmessage = ({ data }) => console.log(JSON.parse(data));
ws.onopen = () => ws.send(JSON.stringify({
  threadId: sessionId,
  runId: crypto.randomUUID(),
  messages: [{ id: crypto.randomUUID(), role: 'user', content: '你好' }],
  state: {}, tools: [], context: [], forwardedProps: {},
}));
```

正在流式运行时，关闭连接或发送 `{ "type": "CANCEL_RUN" }` 可取消运行。HTTP 使用流取消或现有 Weft Run API 取消。

## 客户端工具与人工交互

在 DSH Agent 输入的 `tools` 中声明前端工具，例如：

```json
{
  "name": "select_order",
  "description": "Select an order in the client",
  "parameters": {
    "type": "object",
    "properties": { "orderId": { "type": "string" } },
    "required": ["orderId"]
  }
}
```

DSH 使用原有的工具注册、参数和执行策略调用此工具。客户端收到 `TOOL_CALL_START`、`TOOL_CALL_ARGS`、`TOOL_CALL_END`，以及 `RUN_FINISHED.outcome` 中的 `pendingToolCallIds`。客户端执行工具后，以新的 `runId` 提交同一线程，`parentRunId` 指向刚结束的运行；在 `messages` 中保留对话并附上工具结果。

```json
{
  "id": "result-1",
  "role": "tool",
  "toolCallId": "<TOOL_CALL_START.toolCallId>",
  "content": "Order selected"
}
```

工具失败时可通过 `ToolMessage.error` 传递失败信息。后端将结果交给原来的 DSH 工具执行，继续推理并发送后续事件。工具名不得与已有后端工具冲突。客户端工具定义在一次物理运行中保持稳定。

审批和问答使用标准 [`RUN_FINISHED.outcome.interrupts` 和 `RunAgentInput.resume`](https://docs.ag-ui.com/concepts/interrupts)。审批的 `payload` 为 `{ "decision": "allow", "scope": "once" }` 或 `{ "decision": "deny" }`，问答的 `payload` 是答案，`status` 为 `resolved` 或 `cancelled`。

当前实现使用实时 DSH/ACP 执行恢复，客户端工具等待窗口最多五分钟，并受 Agent 的运行超时约束。执行实例重启后，尚未返回的工具或中断无法恢复。消息历史由 Weft 会话持久化，客户端携带的新历史、共享状态、context 和 forwardedProps 作为模型的调用上下文。对话内容支持文本和文本块，其他媒体内容仅作为结构化引用传给模型，媒体解码取决于 Agent。ACP 支持标准对话、事件及审批恢复，客户端工具仅支持内置 DSH。
