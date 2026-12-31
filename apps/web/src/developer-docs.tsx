import { useEffect, useState } from 'react';
import './environments.css';
import './developer-docs.css';

const baseUrl = location.origin;
const socketUrl = baseUrl.replace(/^http/, 'ws');
const sections = [
  ['auth', '准备与鉴权'],
  ['api', 'HTTP API'],
  ['sdk', 'TypeScript SDK'],
  ['sandbox', '沙箱'],
  ['ag-ui', 'AG-UI 客户端'],
  ['websocket', '浏览器接入'],
  ['tools', '工具与审批'],
  ['errors', '排查问题'],
] as const;

function Example({title, code}: {title: string; code: string}) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), 2500);
    return () => clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setStatus('已复制');
    } catch {
      setStatus('请手动复制');
    }
  }

  return <div className="docs-example">
    <div>
      <span>{title}</span>
      <button type="button" onClick={copy} aria-label={`复制${title}`} aria-live="polite">
        {status || '复制代码'}
      </button>
    </div>
    <pre tabIndex={0}><code>{code}</code></pre>
  </div>;
}

export function DeveloperDocs() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const updateHash = () => setHash(location.hash);
    window.addEventListener('hashchange', updateHash);
    return () => window.removeEventListener('hashchange', updateHash);
  }, []);
  useEffect(() => {
    document.title = 'Weft · 开发文档';
    // Deep links may load before the lazy route mounts its anchors.
    const id = location.hash.slice(1);
    if (id) document.getElementById(id)?.scrollIntoView();
  }, []);

  useEffect(() => {
    document.querySelector('.docs nav a[aria-current]')?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [hash]);

  return <div className="docs">
    <header className="home-bar">
      <a href="/" className="docs-brand">Weft <span>开发文档</span></a>
      <a className="home-docs-link" href="/">返回控制台</a>
    </header>
    <div className="docs-layout">
      <nav aria-label="文档目录">
        {sections.map(([id, title]) => <a key={id} href={`#${id}`} aria-current={hash === `#${id}` ? "location" : undefined}>{title}</a>)}
      </nav>
      <main>
        <h1>接入 Weft</h1>
        <p>用 HTTP API 或 TypeScript SDK 运行 Agent、管理沙箱，或用 AG-UI 将现有聊天客户端连接到 Weft。</p>
        <section id="auth">
          <h2>准备与鉴权</h2>
          <ol>
            <li>进入云端环境，在 Settings → Models 配置模型凭据。</li>
            <li>在 <a href="/#api-keys">API Keys</a> 创建密钥，选择目标环境。对话需要 <code>sessions:write</code> 和 <code>sessions:run</code>，查询历史需要 <code>sessions:read</code>。</li>
            <li>密钥明文只显示一次。将它保存在服务端环境变量 <code>WEFT_API_KEY</code> 中，使用 Bearer 鉴权。浏览器使用<a href="#websocket">短期令牌</a>。</li>
          </ol>
          <Example title="Shell · 验证身份" code={`export WEFT_URL="${baseUrl}"
curl -fsS "$WEFT_URL/api/v1/whoami" \\
  -H "Authorization: Bearer $WEFT_API_KEY"`} />
          <p>核对返回的 <code>environmentId</code> 和 <code>scopes</code>。全环境密钥默认访问 <code>default</code>，可用 <code>X-Weft-Environment</code> 指定环境。多用户服务可通过 <code>X-Weft-End-User</code> 区分终端用户，同一用户的请求应使用相同标识。</p>
        </section>

        <section id="api">
          <h2>HTTP API</h2>
          <p>先创建会话，再用返回的 <code>session.id</code> 提交消息。后续对话复用这个 ID。以下示例需要 curl 和 jq。</p>
          <Example title="Shell · 创建会话并接收流式回复" code={`SESSION_ID=$(curl -fsS "$WEFT_URL/api/v1/sessions" \\
  -H "Authorization: Bearer $WEFT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"title":"第一次对话"}' | jq -er '.session.id')

curl -fsSN "$WEFT_URL/api/v1/sessions/$SESSION_ID/runs" \\
  -H "Authorization: Bearer $WEFT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Accept: text/event-stream" \\
  -d '{"input":"请介绍一下你自己","stream":true}'`} />
          <p>按 SSE 帧解析 <code>data</code> 中的 JSON。拼接 <code>message.delta</code> 中 <code>channel</code> 为 <code>text</code> 的 <code>delta</code>，在 <code>run.completed</code> 时结束。异步任务可改用 <code>stream: false</code> 并去掉 SSE 请求头，保存 HTTP 202 返回的 <code>run.id</code>。</p>
          <dl>
            <dt>GET /api/v1/sessions</dt><dd>列出会话</dd>
            <dt>GET /api/v1/sessions/{'{sessionId}'}/events?afterSeq=0</dt><dd>按序号读取事件，下一页使用上次的 lastSeq</dd>
            <dt>GET /api/v1/runs/{'{runId}'}</dt><dd>查看状态和结果</dd>
            <dt>POST /api/v1/runs/{'{runId}'}/cancel</dt><dd>取消运行</dd>
            <dt>GET /api/v1/agents</dt><dd>列出 Agent，需 agents:read</dd>
          </dl>
        </section>

        <section id="sdk">
          <h2>TypeScript SDK</h2>
          <p>在 Weft 源码根目录使用 Node.js 22.19 或更高版本。SDK 位于 <code>packages/sdk</code>，示例直接引用仓库内的源码。</p>
          <Example title="TypeScript · chat.ts" code={`import { Weft } from './packages/sdk/src/index.ts'

const weft = new Weft({
  baseUrl: process.env.WEFT_URL!,
  apiKey: process.env.WEFT_API_KEY!,
})
const session = await weft.sessions.create({ title: 'SDK 对话' })
console.log('Session ID', session.id)

for await (const event of session.run('请介绍一下你自己')) {
  if (event.type === 'message.delta' && event.channel === 'text') {
    process.stdout.write(event.delta)
  }
  if (event.type === 'run.failed') throw new Error(event.message)
}`} />
          <Example title="Shell · 运行示例" code={`npm ci
npx tsx chat.ts`} />
          <p>续聊时用 <code>weft.sessions.get(sessionId)</code> 取回会话。后台运行用 <code>session.startRun(input)</code>，再用 <code>weft.runs.get(run.id)</code> 查询结果。<code>session.runAgUi(input)</code> 将同一会话的输出转换为 AG-UI 事件。</p>
        </section>

        <section id="sandbox">
          <h2>沙箱</h2>
          <p>在 <code>chat.ts</code> 中复用上面的 <code>weft</code> 客户端。创建和删除需要 <code>sandboxes:write</code>，执行命令需要 <code>sandboxes:exec</code>。</p>
          <Example title="TypeScript · 创建、执行与清理" code={`const sandbox = await weft.sandboxes.create({
  backend: 'worker',
  ttlSeconds: 3600,
})
try {
  const result = await sandbox.exec('pwd')
  console.log(result.stdout)
} finally {
  await sandbox.delete()
}`} />
          <p>对应接口为 <code>POST /api/v1/sandboxes</code>、<code>POST /api/v1/sandboxes/{'{id}'}/exec</code> 和 <code>DELETE /api/v1/sandboxes/{'{id}'}</code>。</p>
        </section>

        <section id="ag-ui">
          <h2>AG-UI 客户端</h2>
          <p>在第三方客户端选择 AG-UI 协议，填入完整地址和 Bearer 凭据。以下地址连接环境的默认 Agent。服务端可使用 API Key，浏览器使用会话令牌。通过 HTTP 发送 JSON，接收 SSE。WebSocket 使用 JSON 文本帧。</p>
          <dl>
            <dt>HTTP · POST</dt><dd><code>{baseUrl}/api/v1/ag-ui</code></dd>
            <dt>WebSocket · GET</dt><dd><code>{socketUrl}/api/v1/ag-ui/ws</code></dd>
          </dl>
          <p>要指定 Agent，将路径中的 <code>/ag-ui</code> 替换为 <code>/agents/{'{agentId}'}/ag-ui</code>。首次请求用新的 <code>threadId</code> 自动创建会话，或直接传已有的会话 ID。每轮复用线程 ID，生成新的 <code>runId</code> 和消息 ID。下例用 Node.js 生成 ID。</p>
          <Example title="Shell · 标准 RunAgentInput" code={`RUN_ID=$(node -p "crypto.randomUUID()")
MSG_ID=$(node -p "crypto.randomUUID()")
curl -fsSN "$WEFT_URL/api/v1/ag-ui" \\
  -H "Authorization: Bearer $WEFT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Accept: text/event-stream" \\
  -d '{
    "threadId": "demo-thread",
    "runId": "'"$RUN_ID"'",
    "messages": [{"id":"'"$MSG_ID"'","role":"user","content":"你好"}],
    "state": {}, "tools": [], "context": [], "forwardedProps": {}
  }'`} />
          <p>HTTP 响应头 <code>X-Weft-Session-Id</code> 和 <code>X-Weft-Run-Id</code> 可用于查询 Weft 会话和运行。客户端按 <code>messageId</code> 拼接 <code>TEXT_MESSAGE_CONTENT</code> 的 <code>delta</code>，收到 <code>RUN_FINISHED</code> 或 <code>RUN_ERROR</code> 后结束本轮。</p>
          <h3>使用 HttpAgent</h3>
          <p>在服务端项目中执行 <code>npm install @ag-ui/client</code>，将示例保存为 <code>agent.mjs</code>，用 <code>node agent.mjs</code> 运行。复用同一个 Agent 实例即可继续对话。</p>
          <Example title="JavaScript · @ag-ui/client" code={`import { HttpAgent } from '@ag-ui/client'
import { randomUUID } from 'node:crypto'

const agent = new HttpAgent({
  url: process.env.WEFT_URL + '/api/v1/ag-ui',
  headers: { Authorization: 'Bearer ' + process.env.WEFT_API_KEY },
  threadId: randomUUID(),
})
agent.addMessage({ id: randomUUID(), role: 'user', content: '你好' })
await agent.runAgent({}, {
  onTextMessageContentEvent: ({ event }) => process.stdout.write(event.delta),
})`} />
        </section>

        <section id="websocket">
          <h2>浏览器接入</h2>
          <p>业务后端先验证用户身份，再为该用户创建会话并签发仅限此会话的 Capability Token。签发需要 <code>tokens:mint</code> 和被授予的权限。令牌默认有效 15 分钟，最长 1 小时。</p>
          <Example title="TypeScript · 服务端签发令牌" code={`const session = await weft.sessions.create()
const { token } = await weft.tokens.mint({
  resource: { kind: 'session', id: session.id },
  scopes: ['sessions:run'],
  ttlSeconds: 900,
})
// 将 { sessionId: session.id, token } 返回给当前用户`} />
          <p>浏览器通过子协议传递令牌。也可用相同的令牌作为 HTTP Bearer 凭据。两种方式都使用授权的 <code>sessionId</code> 作为 <code>threadId</code>。</p>
          <Example title="JavaScript · 浏览器 WebSocket" code={`function connect({ sessionId, token }) {
  const ws = new WebSocket('${socketUrl}/api/v1/ag-ui/ws', ['ag-ui', token])
  ws.onmessage = ({ data }) => console.log(JSON.parse(data))
  ws.onopen = () => ws.send(JSON.stringify({
    threadId: sessionId,
    runId: crypto.randomUUID(),
    messages: [{ id: crypto.randomUUID(), role: 'user', content: '你好' }],
    state: {}, tools: [], context: [], forwardedProps: {},
  }))
  return ws
}`} />
          <p>同一连接串行提交多轮请求。发送 <code>{'{"type":"CANCEL_RUN"}'}</code> 或关闭连接可取消当前运行。服务端 WebSocket 客户端可以在握手时设置 Authorization 请求头。</p>
        </section>

        <section id="tools">
          <h2>工具与审批</h2>
          <p>内置 DSH Agent 支持客户端工具。在 <code>tools</code> 中声明工具名、描述和参数 JSON Schema。收到 <code>TOOL_CALL_START</code> 后按 <code>toolCallId</code> 收集 <code>TOOL_CALL_ARGS</code>，在 <code>TOOL_CALL_END</code> 后解析参数。</p>
          <p>当 <code>RUN_FINISHED.outcome.pendingToolCallIds</code> 列出待处理调用时，执行工具，保留原对话并追加每个调用的结果。用同一 <code>threadId</code>、新的 <code>runId</code> 和指向上一轮的 <code>parentRunId</code> 提交续轮。</p>
          <Example title="JSON · 追加到 messages 的工具结果" code={`{
  "id": "result-1",
  "role": "tool",
  "toolCallId": "替换为实际调用 ID",
  "content": "已选择订单"
}`} />
          <p>审批或问答会出现在 <code>RUN_FINISHED.outcome.interrupts</code> 中。在续轮的 <code>resume</code> 数组中填入 <code>interruptId</code>、<code>status</code> 和 <code>payload</code>。回答问题时用答案作为 payload，取消时用 <code>cancelled</code>。审批需要 <code>sessions:approve</code>。客户端工具等待窗口最长五分钟。</p>
          <Example title="JSON · 单次审批的 resume 数组" code={`[{
  "interruptId": "替换为实际中断 ID",
  "status": "resolved",
  "payload": { "decision": "allow", "scope": "once" }
}]`} />
        </section>

        <section id="errors">
          <h2>排查问题</h2>
          <dl>
            <dt>登录页或重定向</dt><dd>检查 Cloudflare Access 是否为 /api/v1/* 配置 Bypass。</dd>
            <dt>401</dt><dd>检查 Bearer 格式、密钥是否过期或已撤销。</dd>
            <dt>403</dt><dd>核对权限、环境和令牌绑定的资源 ID。</dd>
            <dt>409</dt><dd>检查环境是否已暂停，或会话是否已有运行。</dd>
            <dt>流式回复延迟</dt><dd>关闭反向代理的响应缓冲，确认支持 SSE 或 WebSocket Upgrade。</dd>
          </dl>
          <p><a href="https://github.com/lacia-hIE/Weft/blob/main/docs/architecture/standard-ag-ui.md">Weft AG-UI 接口说明</a> · <a href="https://docs.ag-ui.com/sdk/js/client/http-agent">HttpAgent 参考</a> · <a href="https://github.com/lacia-hIE/Weft/blob/main/docs/deployment.md">部署指南</a></p>
        </section>
      </main>
    </div>
  </div>;
}
