# Changelog / 更新记录

Application versions use `vX.Y.Z`; local connector versions are independent. See [release policy](docs/releases.md). Entries describe released behavior; planned work does not imply availability.

## [0.3.0-rc.5](https://github.com/lacia-hIE/Weft/releases/tag/v0.3.0-rc.5) — Unreleased / 未发布

- Targets DSH `0.3.0-rc.5` (`42235f1263a2e7bd2e07617d27f498dcbb77a261`). Session, persistence, tool, and Loader contracts stay compatible with `0.3.0-rc.4` and `0.3.0-rc.2`, so Sessions from both releases continue running on `0.3.0-rc.5`; `0.2.2` and `0.2.1` Sessions remain read-only. Inherits upstream `ui-tool` backgrounded shell card rendering and `tool-pwsh` optional runtime `description`. Both container image tags change; publish them before deploying.
- 适配 DSH `0.3.0-rc.5`（`42235f1263a2e7bd2e07617d27f498dcbb77a261`）。会话、持久化、工具与 Loader 契约与 `0.3.0-rc.4`、`0.3.0-rc.2` 兼容，两个版本的已有会话在 `0.3.0-rc.5` 上继续运行；`0.2.2` 与 `0.2.1` 会话仍为只读。继承上游 `ui-tool` 后台 shell 卡片展示与 `tool-pwsh` 运行时可选 `description` 修复。两份容器镜像标签均有变化，部署前需发布。

- Fixes a cross-colo RPC race in `SessionDO.nativeCreate` by awaiting `trackSession` before `nativeSyncSessionSummaries`, and updates built-in `@weft/dsh-im` (`0.11.8`) to log session creation errors. Local connector `0.6.2` supports DSH `0.3.0-rc.2`, `0.3.0-rc.4`, and `0.3.0-rc.5` (Node `^24.22.3 || >=26.13.1`).
- 修复 `SessionDO.nativeCreate` 中 `trackSession` 与 `nativeSyncSessionSummaries` 并行的跨机房竞态；内置 `@weft/dsh-im`（`0.11.8`）补充建会话失败告警日志。本地连接插件 `0.6.2` 支持 DSH `0.3.0-rc.2`、`0.3.0-rc.4` 与 `0.3.0-rc.5`（Node `^24.22.3 || >=26.13.1`）。

## [0.3.0-rc.4](https://github.com/lacia-hIE/Weft/releases/tag/v0.3.0-rc.4) — 2026-12-23

- Targets DSH `0.3.0-rc.4` (`22a53e17f6b4c38096bfa655da76c46f2f9887b3`). Session, persistence, tool, and Loader contracts stay compatible with `0.3.0-rc.2`, so `0.3.0-rc.2` Sessions continue running on `0.3.0-rc.4`; `0.2.2` and `0.2.1` Sessions remain read-only. Adopts upstream `chat` preset tool/context filtering (`tool-registry-native`, `optional-working-directory-context`), blocking user-question timeout endpoints (`userQuestions/watchTimeout`, `userQuestions/holdTimeout`), and optional runtime bash `description`. Both container image tags change; publish them before deploying.
- 适配 DSH `0.3.0-rc.4`（`22a53e17f6b4c38096bfa655da76c46f2f9887b3`）。会话、持久化、工具与 Loader 契约与 `0.3.0-rc.2` 兼容，因此 `0.3.0-rc.2` 时期创建的会话在 `0.3.0-rc.4` 上继续运行；`0.2.2` 与 `0.2.1` 会话仍为只读。同步上游 `chat` 预设工具/目录过滤（`tool-registry-native`、`optional-working-directory-context`）、阻塞式提问超时端点（`userQuestions/watchTimeout`、`userQuestions/holdTimeout`）及 `tool-bash` 运行时可选 `description`。两份容器镜像标签均有变化，部署前需发布。

- Built-in `@weft/dsh-im` (`0.11.7`) uses lightweight turn-only Session follow (`view: 'turns'`, `afterSeq`) alongside $O(N)$ SSE decoding (8 MiB cap) and a 2000 ms environment plugin CPU budget to prevent delivery failures on large Sessions, and adds activity-adaptive WeChat polling (5s active → 30s → 90s → idle interval). Local connector `0.6.1` supports DSH `0.3.0-rc.2` and `0.3.0-rc.4` (Node `^24.22.3 || >=26.13.1`).
- 内置 `@weft/dsh-im`（`0.11.7`）启用轻量回合流过滤（`view: 'turns'`、`afterSeq`），配合 $O(N)$ SSE 解码（8 MiB 上限）与 2000 ms 环境插件 CPU 预算根治大历史会话回传失败，并新增微信按活跃度动态轮询（活跃 5 秒 → 30 秒 → 90 秒 → 空闲间隔）。本地连接插件 `0.6.1` 支持 DSH `0.3.0-rc.2` 与 `0.3.0-rc.4`（Node `^24.22.3 || >=26.13.1`）。

## [0.3.0-rc.2](https://github.com/lacia-hIE/Weft/releases/tag/v0.3.0-rc.2) — 2026-12-16

- Targets DSH `0.3.0-rc.2` (`3c8592f5417a5cb74e52832ac656260f3a3b58ee`). 0.3.0 changes Session storage wiring, Remote namespaces (`models/*`, `desktopFiles/*`, `fileReferences/*`), tool registries (`tool-registry-native` / `tool-registry-ptc`), React 19 client modules, and preset rows, so Sessions created under 0.2.2 (and 0.2.1) keep readable history but no longer execute. Custom presets automatically migrate `tool-executor-ptc` → `tool-registry-ptc` and `tool-office` → `tool-document`. Both container image tags change; publish them before deploying.
- 适配 DSH `0.3.0-rc.2`（`3c8592f5417a5cb74e52832ac656260f3a3b58ee`）。0.3.0 调整了会话存储装配、Remote 命名空间（`models/*`、`desktopFiles/*`、`fileReferences/*`）、工具注册表（`tool-registry-native` / `tool-registry-ptc`）、React 19 客户端模块与预设行，因此 0.2.2（及 0.2.1）时期创建的会话保留可读历史但不再继续运行。自定义预设自动将 `tool-executor-ptc` 迁移为 `tool-registry-ptc`、将 `tool-office` 迁移为 `tool-document`。两份容器镜像标签均有变化，部署前需发布。

- Adds the official **Chat mode** (`chat`) preset (`standard`, `chat`, `ptc`, `minimal`, `cordis`), adopts automatic Web search routing (DeepSeek server-side Messages search by default on DeepSeek routes, with DeepSeek Search API selectable), upgrades Web to React 19.3.1 + CodeMirror 6, and aligns image byte caps (`maxImageBytes` / `imageTargetBytes`) and structured PTC output with upstream 0.3.0.
- 新增官方「聊天模式」（`chat`）预设（共 `standard`、`chat`、`ptc`、`minimal`、`cordis` 五个预设），Web 搜索默认改为自动路由（DeepSeek 模型默认走服务端搜索，仍可选择 DeepSeek Search API），前端升级至 React 19.3.1 与 CodeMirror 6，并同步上游 0.3.0 的图片硬上限（`maxImageBytes` / `imageTargetBytes`）与结构化 PTC 输出。

- Local connector `0.6.0` supports DSH `0.3.0-rc.2` (Node `^24.22.3 || >=26.13.1`); `0.5.x` and earlier accept 0.2.2 only. Upgrade the connector before upgrading local DSH. Built-in `@weft/dsh-im` (`0.11.6`) adapts sidebar channel logos to DSH 0.3.0 `MarqueeText`, and `@weft/dsh-superagent` (`0.4.3`) updates its 0.3.0 type imports and local executor docs.
- 本地连接插件 `0.6.0` 支持 DSH `0.3.0-rc.2`（Node `^24.22.3 || >=26.13.1`）；`0.5.x` 及更早版本只接受 0.2.2。升级本机 DSH 前先升级连接插件。内置 `@weft/dsh-im`（`0.11.6`）适配 DSH 0.3.0 侧栏 `MarqueeText` 渠道图标，`@weft/dsh-superagent`（`0.4.3`）同步 0.3.0 类型导入与本地执行器支持版本说明。

## [0.2.2-rc.4](https://github.com/lacia-hIE/Weft/releases/tag/v0.2.2-rc.4) — 2026-11-17

- Targets DSH `0.2.2-rc.4`. rc.4 only adds the `CONTENT_REFUSED` model failure code, so Sessions created under Weft 0.2.2-rc.3, rc.2 or rc.1 keep running on their saved composition. Presets are republished for the new runtime with unchanged rows; 0.2.1 Sessions still do not run. Both container image tags change; publish them before deploying.
- 适配 DSH `0.2.2-rc.4`。rc.4 只新增模型失败码 `CONTENT_REFUSED`，因此 Weft 0.2.2-rc.3、rc.2 与 rc.1 时期创建的会话按保存的配置继续运行；预设以新运行时重新发布，行内容不变；0.2.1 时期的会话仍不能运行。两份容器镜像标签均有变化，部署前需发布。

- When DeepSeek refuses a request under its content safety review, the turn fails once with `CONTENT_REFUSED` and the message "Model provider refused to answer under its content safety review" instead of reporting an invalid stream (`MALFORMED_RESPONSE`). It is not retried, and the Web client withdraws the streamed reply. The provider's explanation is not stored or shown, like other provider-supplied failure text.
- DeepSeek 因内容安全审查拒答时，本轮以 `CONTENT_REFUSED` 失败一次，提示 “Model provider refused to answer under its content safety review”，不再报告为无效流（`MALFORMED_RESPONSE`）。拒答不会重试，Web 撤回已流式显示的回复。与其他由提供方给出的失败文本一样，提供方说明不保存也不显示。

- Local connector `0.5.2` also accepts DSH `0.2.2-rc.4`.
- 本地连接插件 `0.5.2` 同时接受 DSH `0.2.2-rc.4`。

## 0.2.2-rc.3 — Not released separately; included in 0.2.2-rc.4 / 未单独发布，并入 0.2.2-rc.4

- Targets DSH `0.2.2-rc.3`. rc.3 changes no Session, persistence, tool or preset contract, so Sessions created under Weft 0.2.2-rc.2 or 0.2.2-rc.1 keep running on their saved composition. Presets are republished for the new runtime with unchanged rows; 0.2.1 Sessions still do not run. Both container image tags change; publish them before deploying.
- 适配 DSH `0.2.2-rc.3`。rc.3 未改动会话、持久化、工具或预设契约，因此 Weft 0.2.2-rc.2 与 0.2.2-rc.1 时期创建的会话按保存的配置继续运行；预设以新运行时重新发布，行内容不变；0.2.1 时期的会话仍不能运行。两份容器镜像标签均有变化，部署前需发布。

- Session log export follows upstream: a missing attachment is listed in `attachments-missing.txt` instead of failing the whole export. The sidebar New-session row and the workspace picker follow the upstream redesign.
- 会话日志导出随上游调整：缺失的附件列入 `attachments-missing.txt`，不再使整个导出失败。侧栏「新会话」行与工作区选择器随上游改版。

- Upstream's experimental DeepSeek chat import bundle (`@deepseek-ai/dsh-deepseek-chat-import`) is not offered: it buffers exports of up to 512 MiB in memory and writes many Sessions through one Host-wide Session store, which Weft's per-Session Durable Objects and 128 MB Worker memory do not provide. See [official bundles](docs/validation/official-bundles.md).
- 上游实验性组合包 DeepSeek 对话导入（`@deepseek-ai/dsh-deepseek-chat-import`）暂不提供：它在内存中缓存最大 512 MiB 的导出文件，并通过 Host 级的单一会话存储写入多个会话；Weft 的会话各自保存在 Durable Object 中，Worker 内存上限为 128 MB。见[官方组合包](docs/validation/official-bundles.md)。

- Local connector `0.5.2` supports DSH `0.2.2-rc.1`, `0.2.2-rc.2` and `0.2.2-rc.3` (and rc.4, see above); `0.5.1` supports rc.1 and rc.2 only. Upgrade the connector before upgrading local DSH.
- 本地连接插件 `0.5.2` 支持 DSH `0.2.2-rc.1`、`0.2.2-rc.2` 与 `0.2.2-rc.3`（以及 rc.4，见上）；`0.5.1` 只支持 rc.1 与 rc.2。升级本机 DSH 前先升级连接插件。

## [0.2.2-rc.2](https://github.com/lacia-hIE/Weft/releases/tag/v0.2.2-rc.2) — 2026-11-12

- Targets DSH `0.2.2-rc.2`. rc.2 reads 0.2.2-rc.1 Session logs in place, so Sessions created under Weft 0.2.2-rc.1 keep running on their saved composition. Presets are republished for the new runtime; 0.2.1 Sessions still do not run. Both container images change; publish them before deploying.
- 适配 DSH `0.2.2-rc.2`。rc.2 可原地读取 0.2.2-rc.1 的会话日志，因此 Weft 0.2.2-rc.1 时期创建的会话按保存的配置继续运行；预设会以新运行时重新发布；0.2.1 时期的会话仍不能运行。两份容器镜像均有变化，部署前需发布。

- Agent Teams is now built in, following upstream, which moved it from the optional `@deepseek-ai/dsh-experimental-agent-team-profile` bundle into the base bundle. Team mode is a per-conversation switch in the original conversation menu, off by default. Teammates are named subagents, and the shared task board is kept when Team mode is turned off. An environment's former bundle selection is removed automatically.
- Agent Teams 改为内置能力：上游把它从可选组合包 `@deepseek-ai/dsh-experimental-agent-team-profile` 并入 base bundle，Weft 随之调整。团队模式是原版会话菜单中按会话保存的开关，默认关闭；队友即具名子代理，关闭团队模式时共享任务板保留。环境里原有的组合包选择会自动移除。

- The default Web search provider follows upstream to the DeepSeek Search API (`deepseek-search-api`), sent to the configured DeepSeek endpoint's `/v1/tools`. Legacy Messages search (`deepseek-official`) stays selectable in Web search settings for endpoints that do not serve the Search API.
- Web 搜索默认 provider 随上游改为 DeepSeek Search API（`deepseek-search-api`），请求发往所配置 DeepSeek 端点的 `/v1/tools`。端点不提供 Search API 时，可在 Web 搜索设置中改回旧版 Messages 搜索（`deepseek-official`）。

- Upstream's Office toolkit (`office-kit`, which replaces `office-to-pdf`, with `tool-office` and `skill-office`) needs a LibreOffice Container that Weft does not provide yet. `tool-office` stays listed but disabled in the standard and PTC presets; Office/PDF text extraction through Workers AI is unchanged.
- 上游 Office 工具包（取代 `office-to-pdf` 的 `office-kit`，以及 `tool-office`、`skill-office`）需要 Weft 尚未提供的 LibreOffice Container。`tool-office` 在标准与 PTC 预设中列出但停用；经 Workers AI 的 Office/PDF 文本提取不受影响。

- Local connector `0.5.1` supports DSH `0.2.2-rc.1` and `0.2.2-rc.2`; `0.5.0` supports rc.1 only. Upgrade the connector before upgrading local DSH.
- 本地连接插件 `0.5.1` 支持 DSH `0.2.2-rc.1` 与 `0.2.2-rc.2`；`0.5.0` 只支持 rc.1。升级本机 DSH 前先升级连接插件。

- Passive browser feeds use hibernatable WebSockets for native events, history, session control, workspaces, access and job rosters. Cold wakes restore original DSH stream generations without reloading the page. Agent execution, terminals and IM keep their existing lifetimes; actual savings depend on activity and other open resources.
- 网页的原生事件、会话历史、状态、工作区、访问权限和任务列表订阅改用可休眠 WebSocket；唤醒时沿用 DSH 的流恢复机制，无须刷新页面。Agent、终端和 IM 保持原有运行生命周期，实际节省取决于活跃任务及其他打开的资源。见 [DO 空闲订阅设计](docs/architecture/durable-object-idle.md)。

- IM `0.11.0` forwards native questions to their originating chat and accepts numbered, custom and sequential batch answers. Web and IM share native settlement; timed questions use the original late-answer path. Generic Worker Host question reads, answers and durable watches use the existing Sessions grant. Permission approvals remain separate.
- IM `0.11.0` 将原生提问及时发送到来源聊天，支持编号、自定义文字和多题逐项回答。网页与 IM 共用原生回答状态，超时提问沿用原版补答机制；Worker Host 的查询、回答和持久订阅使用既有会话授权。权限审批仍走独立流程。

- Superagent `0.4.2` and local connector `0.5.1` add owner-verified local Session navigation, the original DSH directory chooser for task roots, and advisory dispatch hints over the existing outbound relay. Devices authenticate and fetch commands as before; lost hints and older servers fall back to polling. The cloud plugin requests the existing connections capability.
- Superagent `0.4.2` 与本地连接插件 `0.5.1` 增加本地任务会话直达、原版任务根目录选择器及经现有出站中继发送的派工提示。本机仍凭原凭据取任务，提示丢失或服务端为旧版本时保留轮询兜底；云端插件使用原有连接授权。

- Local connector `0.5.1` allows opening completed or stopped Superagent task Sessions without reactivating their Assignment or rolling native Session activation back. Task workspaces and Files remain visible after selection and reload; Retry/Stop on a browser-owned native Agent releases only connector-owned Assignment effects.
- 本地连接插件 `0.5.1` 修复打开已完成或停止的 Superagent 任务时，会话恢复被拒绝、侧栏条目消失及文件栏提示没有目录的问题。浏览历史不会重新派工；对已打开会话重试、停止任务时，仅清理连接插件登记的派工工具和限制，保留原生浏览器持有的 Agent。

## [0.2.2-rc.1](https://github.com/lacia-hIE/Weft/releases/tag/v0.2.2-rc.1) — 2026-11-05

- Targets DSH `0.2.2-rc.1` and is compatible with that release only. 0.2.2 changes the Loader, tool executor, Session history, Schedule and preset contracts, so Sessions created under 0.2.1 keep their history but no longer run; the environment's own presets are migrated and republished. The project version now follows the targeted DSH release. Both container images change; publish them before deploying.
- 适配 DSH `0.2.2-rc.1`，且仅兼容该版本。0.2.2 改变了 Loader、工具执行器、会话历史、Schedule 与预设契约，0.2.1 时期创建的会话保留历史但不能继续运行；环境自己的预设会迁移后重新发布。项目版本改为与所适配的 DSH 版本一致。两份容器镜像均有变化，部署前需发布。
- Local connector `0.5.0` supports DSH `0.2.2-rc.1` only (Node 24.9 or newer); connector `0.4.0` and earlier accept only 0.2.1. Upgrade DSH and the connector together.
- 本地连接插件 `0.5.0` 只支持 DSH `0.2.2-rc.1`（Node 24.9 及以上）；`0.4.0` 及更早版本只接受 0.2.1，需同时升级 DSH 与连接插件。

- New built-in plugin `@weft/dsh-superagent`, adapted from the dsh-superagent research prototype: a proactive agent for one GitHub repository that works without a container. Environment plugins gain `weftSql` and `weftManagedSessions`, and may import the Host's `zod`, which changes the plugin builder image; publish the new image before deploying.
- 新增内置插件 `@weft/dsh-superagent`，由 dsh-superagent 研究原型适配而来：面向单个 GitHub 仓库的主动 Agent，不要求容器。环境插件新增 `weftSql`、`weftManagedSessions` 服务，并可导入宿主的 `zod`，因此插件构建镜像有变化，部署前需发布新镜像。

- Local connector `0.2.6` uses carrier protocol 3: HTTP bodies and native Mux messages keep 16 chunks in flight per stream, and text responses are gzip compressed between the device and the relay. Remote pages through a local Host load several times faster. The relay accepts protocol 3 only; upgrade the connector together with Weft.
- 本地连接插件 `0.2.6` 使用传输协议 3：HTTP 正文与原版 Mux 消息每条流最多 16 块在途，文本响应在设备与中继之间以 gzip 传输，远程打开本地 Host 页面明显更快。中继只接受协议 3，插件需与 Weft 同步升级。

- Local connector `0.2.5` supports DSH `0.2.1-rc.4` and DeepSeek Harness Desktop, whose Host runs the same release with its Desktop profile; CI validates that launch.
- 本地连接插件 `0.2.5` 支持 DSH `0.2.1-rc.4` 与 DeepSeek Harness 桌面 App（其 Host 以 desktop profile 运行同一发布版），CI 验证该启动方式。

- Shared outbound connection gateway: plugin WebSockets and long polls live in fill-first gateway shards, so environments sleep between messages. IM 0.6.0 uses it for QR Feishu/QQ bots and WeChat.
- 共享出站长连接网关：插件的 WebSocket 与长轮询由按需填满的网关分片持有，环境在消息之间休眠；IM 0.6.0 的飞书／QQ 扫码机器人与微信长轮询改用网关。

- Session turn notifications let environment plugins follow root Session turns without open streams; IM sends schedule results, and optionally Web turns, to bound chats.
- 会话回合通知：环境插件无需常开流即可获知根会话回合结束；IM 将定时任务结果（可选 Web 回合）发回绑定的聊天。

- Worker Host bundles share background activations with Agent tools and support native Webhook rules with the official GitHub adapter.
- Worker Host 同包支持后台服务与 Agent 工具，适配原版 Webhook 规则和官方 GitHub 入口。

- Environment-owned Worker Host plugins with native domain persistence, durable callbacks, approved HTTPS egress, scoped session operations, credential resolution and plugin-authenticated Webhook routes. Node Host is not included.
- 环境级 Worker Host：原版 domain 持久状态、后台唤醒、受控 HTTPS、会话操作、凭据解析与插件验签的 Webhook 路由；不包含 Node Host。

[Full English / 中文 release notes](docs/releases/v0.2.2-rc.1.md).

## [0.1.0](https://github.com/lacia-hIE/Weft/releases/tag/v0.1.0) — 2026-10-26

First versioned application release: native DSH on Cloudflare, persistent environments and workspaces, real Linux terminals, reviewed Cordis bundles, Worker tasks/documents and local Host connections. Adds bilingual open-source documentation and CI-verified release tags.

首个项目版本：原版 DSH 云端适配、持久环境与工作区、真实终端、插件审核、Worker 任务和文档处理、本地 Host 接入；补齐中英文开源文档与通过 CI 才可发布的 Tag 流程。

[Full English / 中文 release notes](docs/releases/v0.1.0.md).

## Earlier development / 早期开发

Earlier application commits were not assigned project releases; consult Git history and `docs/validation/` for historical implementation records. The independently published local connector reached `0.2.4` before application versioning; its npm versions do not represent Weft application releases.
