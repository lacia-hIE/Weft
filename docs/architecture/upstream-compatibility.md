# Harness 兼容性与维护

当前目标为 **DSH `0.3.0-rc.5`**，提交 `42235f1263a2e7bd2e07617d27f498dcbb77a261`。这是固定的适配基线，不随 npm `latest` 或上游分支自动更新；云端内核、原版前端和 Remote ABI 一起升级。

0.3.0 相对 0.2.2 含破坏性变化（会话存储与持久化拆分、`models/*` 与 `desktopFiles/*` Remote 命名空间、`tool-registry-native` / `tool-registry-ptc`、React 19 客户端模块与预设定义），云端运行时不执行 0.2.2 及 0.2.1 来源的修订，旧会话保留可读的 V4 历史；0.3.0-rc.2 与 0.3.0-rc.4 来源的修订在 0.3.0-rc.5 上继续执行。本地 Host 连接插件 0.6.2 接受 `0.3.0-rc.2`、`0.3.0-rc.4` 与 `0.3.0-rc.5`，连接协议仍为 3。CI 启动 npm 发布的原版 Web Host，并以 `desktop` profile 验证桌面 Host 启动方式、原生文件、Git、PTY 与刷新恢复；它要求 Node `^24.22.3 || >=26.13.1`。`engines.dsh` 仍是安装器、Host、中继及 UI 共用的精确清单，不接受未经审查的后续版本。

upstream.lock.json 固定 commit。服务端插件、模型协议、浏览器内核、UI 控件与样式从同一份源码构建。prepare-upstream.mjs 保留用户现有 checkout，必要时使用独立固定副本；所有公共及内部导入均指向同一副本。管理的副本若版本不匹配或有 tracked 修改则停止。升级需显式审查兼容契约。

| 适配边界 | 职责 |
| --- | --- |
| `packages/harness-runtime`、`apps/worker/src/native-session-host.ts` | 原生 Agent 创建、恢复、turn 生命周期与会话所有权 |
| `packages/native-profile`、`packages/harness-profile` | 原版配置、插件分类、workerd Loader 与装配顺序 |
| `packages/environment-storage`、`packages/control-plane` | 环境本地持久化、预设发布、Session 索引及平台目录 |
| `packages/native-plugins`、`packages/package-install` | 隔离 Host 插件、标准 `dsh.bundle.patch` 安装、版本审批与生命周期 |
| `packages/native-composition` | 原版预设、插件清单、可选 bundle 与平台配置装配 |
| `apps/web/src/official`、`apps/web/src/runtime` | 原版浏览器入口、Weft 环境插件与共享 ESM 导出面 |
| `scripts/generate-official-remotes.mjs` | 从同一份源码生成并校验官方 Remote ABI |
| `scripts/build-official-ui.mjs`、`scripts/prepare-official-boot.mjs` | 使用上游构建预设生成 Client 模块，并用原版解析器验证 Boot Graph |

Weft 实现 Access、DO 存储、Workspace FileSystem、凭据、HTTP/SSE 和发布；上游实现 AgentLoop、Tools、Session、投影、Cordis、Slots、Store 和 UI 原子组件。

浏览器使用原版 Client 装配和工作台，通过生成的 Remote 契约访问所属环境。Weft 以普通插件增加环境入口及平台能力。Host 插件在隔离 Dynamic Worker 中运行，通过明确桥接的服务访问所属会话；未实现能力在插件清单中说明，不因升级自动获得本机或系统访问权限。

升级验收：

1. 审查 Session/Tools/FileSystem/Config/Slot/Store/Renderer 接口及内部 UI 引用路径。
2. 审查构建中版本加载与 provider fetch 两个适配锚点；锚点变化会使构建失败。
3. 执行严格类型检查、workerd 和浏览器生命周期测试，检查 runtime-audit.json 的 Node imports、插件包、UI 与执行依赖。
4. 在 CI 使用脚本模型验证原版工具与插件的真实 workerd 执行、浏览器交互、手机与深色模式。真实模型验证需单独配置凭据，不能把无密钥 CI 当作实模验收。
5. 审查旧发布及持久事件。revision 保留来源 upstream commit；仅允许当前提交及下方列出的已审查来源继续执行，其他版本仍拒绝。旧日志读取不等于允许旧版本运行。

vendor 使用独立声明；上游 repeat-tool-reminder 的 broad-union 类型问题、仅类型引用的 Node Gateway 也通过声明边界消费。生产仍打包原始模块，Weft 核心代码保持严格检查，相关行为由 workerd 测试覆盖。

Cordis 兼容不自动提供浏览器、Node 主机、进程或真实 Shell 能力。扩展任意生态包时先判定宿主需求，建立适配与验收后加入目录。

## 0.3.0-rc.4 → 0.3.0-rc.5 的兼容范围

0.3.0-rc.4（`22a53e17f6b4c38096bfa655da76c46f2f9887b3`）→ 0.3.0-rc.5（`42235f1263a2e7bd2e07617d27f498dcbb77a261`）保持 V4 会话日志、持久化、预设、工具执行与 Loader 契约完全兼容，`packages/harness-runtime/src/revision.ts` 将 rc.4 与 rc.2 均列为已审查来源，已有 rc.2 / rc.4 会话在 rc.5 运行时继续执行。

| 上游变化 | Weft 适配 |
| --- | --- |
| `ui-tool` 转为后台作业的 shell 结果保持通用卡片展示，不再误报为已完成 | 随原版前端构建直接生效 |
| `tool-pwsh` 执行与回放允许省略 `description`（模型 schema 仍要求） | 云端 Linux 不运行 Windows PowerShell；本地 DSH 通过 `@laciaproject/dsh-local-host` `0.6.2` 支持 `0.3.0-rc.5` |

依赖没有变化。两份容器镜像标签因固定提交变化而更新。

## 0.3.0-rc.2 → 0.3.0-rc.4 的兼容范围

0.3.0-rc.2（`3c8592f5417a5cb74e52832ac656260f3a3b58ee`）→ 0.3.0-rc.4（`22a53e17f6b4c38096bfa655da76c46f2f9887b3`）保持 V4 会话日志、持久化、工具执行与 Loader 契约兼容，`packages/harness-runtime/src/revision.ts` 将 rc.2 列为已审查来源，已有 rc.2 会话在 rc.4 运行时继续执行。

| 上游变化 | Weft 适配 |
| --- | --- |
| `chat` 预设新增 `optional-working-directory-context`（`required: false`）与 `tool-registry-native`（`allow: [web_search, web_fetch]`） | `packages/plugin-runtime/src/catalog.ts` 注册上述两行预置插件模块与原版 Config 校验，聊天模式按上游规则省略工作目录行并限定为网页工具 |
| `user-questions` 新增阻塞式超时端点 `userQuestions/watchTimeout`、`userQuestions/holdTimeout` 及提问事件 `timeout` 句柄 | 现有 `agentRemoteFor` / `openRemoteStream` / `invokeAgentRemote` 与瀑布流转发直接承接，不需特例代码 |
| `tool-bash` 执行与回放允许省略 `description`（模型 schema 仍要求） | 随原版包直接生效 |
| 桌面端 `cua` / `app-cast` / `cua-animations` / `cua-windows` 默认启用与体验改进 | 云端 Linux 环境不运行桌面 CUA；本地 DSH 通过 `@laciaproject/dsh-local-host` `0.6.1` 支持 `0.3.0-rc.4` |

依赖没有变化。两份容器镜像标签因固定提交变化而更新。

## 0.2.2-rc.4 → 0.3.0-rc.2 的兼容范围

0.2.2-rc.4（`3f321d32bfe382212a8ed8785c1d47a5a300aa23`）→ 0.3.0-rc.2（`3c8592f5417a5cb74e52832ac656260f3a3b58ee`）包含跨大版本的接口与前端重构。`packages/harness-runtime/src/revision.ts` 清空 `reviewedSources`，0.2.2 与 0.2.1 时期发布的修订保留可读 V4 历史但不再继续执行；官方预设与环境自定义预设自动迁移并重新发布。

| 上游变化 | Weft 适配 |
| --- | --- |
| `dsh-session-store` 与 `dsh-session-data-persisted` 拆分；`working-directory-context` 拆出独立插件；`buildForkSeed` 移回 `@deepseek-ai/dsh-session` | 读侧与工作区/文件/权限/查询世界同步挂载 `SessionDataPersisted`；会话世界通过 overlay 加载 `working-directory-context`；`session-reference` metadata 与 `buildForkSeed` 对齐新导出 |
| 模型目录与凭据错误迁至 `models/*` Remote（`models/catalog`、`models/provider-credentials-unavailable`）；新增 `@deepseek-ai/dsh-deepseek-auth` | `native-models` 与 `web-providers` 自动挂载 `DeepSeekAuth`；`ModelController` 与 `settingsRemote` 承接 `models/catalog`；`superagent` 改从 `@deepseek-ai/dsh-api-settings-controller/types` 导入 `ModelCatalog` |
| 桌面打开接口迁至 `desktopFiles/*`；`fileReferences/list` 移至独立 `file-reference` Remote | `native-http.ts` 在 `sessionRemote` 之前处理 `desktopFiles/canOpen` 与 `desktopFiles/applications`；`agent-remotes.ts` 经 `file-reference` Remote 路由；`workspace/changes.ts` 提供 `desktopFiles` stub |
| 工具注册表改名为 `tool-registry-native` / `tool-registry-ptc`，移除 `tools.schemas()` 与 `tools.view()`；预设新增 `chat` 模式（`latest-reminder`），`tool-office` 改名为 `tool-document` | `native-plugins`、`package-install`、`client-plugins` 与 `local-host-connector` 改为 `tools.getAll()` + `projectToolSchema`；目录加入 `latest-reminder` 与 `tool-registry-ptc`；`preset-migration.ts` 将 0.2.2 自定义预设的 `tool-executor-ptc` 与 `tool-office` 自动迁移 |
| 图片投影 `ImageRequestTarget` 改为 `maxImageBytes`（硬上限，1×1 仍超限时抛 `IMAGE_REQUEST_TOO_LARGE`）+ `imageTargetBytes`（软目标）；PTC 结果改为 `output` + `outputTruncated` | `native-attachments` 实现硬上限缩图循环与新缓存键；`native-ptc` 适配 `RESERVED_BINDING_WORDS` 与结构化输出截断 |
| Web 升级 React 19.3.1；`ui-react` / `ui-slots` / `ui-primitives` / `ui-dockkit` 改为 `immediately: true` 动态模块；`dsh-client-store` 要求 `staticLinked` 清单；移除「设置 → 内置插件」页；`directory-picker-auto` 读取 `__DSH_DIRECTORY_PICKER_BACKEND__` | `apps/web/src/runtime` 与 `apps/web/src/official` 切换至 React 19 与 `/client` 导出；`build.mjs` 为 `dsh-client-store` 注入 `__$dsh_client_module_manifest`；`entry.ts` 声明 `{kind: 'browse'}`；移除 `plugin-inventory-platform.mjs` 废弃分支，插件清单由「插件 → 基础插件」查看 |
| Web 搜索在未显式配置时按模型路由自动选择（DeepSeek 模型默认走服务端搜索 `deepseek-official`，其他路由走 `deepseek-search-api`） | 沿用原版路由与设置页；`ui-agent-team` 开关迁入模型菜单子面板；`deepseek-chat-import` 随 `web-app` 禁用列表屏蔽 |
| 构建链：`office-kit/remote` 依赖可选原生 `@deepseek-ai/libreoffice-kit` 类型；`ui-sidebar-documentpreview` 依赖 CodeMirror 6 与 `dsh-util-code-language` 源码导出 | `generate-official-remotes.mjs` 提供环境类型 stub 并保留 tsconfig `references`；`build-official-ui.mjs` 注册 `@deepseek-ai/*` 源码解析 hook；安装 CodeMirror 6、React 19.3.1、`@earendil-works/pi-ai@1.9.0` 等依赖 |

依赖与固定提交均有变化，两份容器镜像标签同步更新。

## 0.2.2-rc.3 → 0.2.2-rc.4 的兼容范围

rc.3（`38a6a5c965aa99ab525161efb7cc5cf1fe62fced`）→ rc.4 的审查覆盖完整 Git diff 与上游 `docs/upgrade-guide/v0.2.2-rc.3/deepseek-refusal-code`。除版本号外只有两处源码变化；Session V4 存储格式、工具、预设与 Loader 均未改动。`CONTENT_REFUSED` 只会出现在 rc.4 之后写入的失败记录中，旧日志不含该值，`packages/harness-runtime/src/revision.ts` 因此把 rc.3、rc.2 与 rc.1 都列为已审查来源，它们的修订与会话在 rc.4 运行时继续执行，不重新发布。

| 上游变化 | Weft 适配 |
| --- | --- |
| `llm-deepseek` 收到 `stop_reason: "refusal"` 时先报告已计费用量，再以新增的 `CONTENT_REFUSED` 失败（此前为 `MALFORMED_RESPONSE`），错误消息附带提供方说明（如被拦截的图片）。默认重试策略不重试；Web 撤回已流式显示的回复，Session 在 `assistant/attempt` 中保留它，模型历史不含这段回复 | `packages/native-models` 的失败脱敏表新增 `CONTENT_REFUSED`，固定文案为 “Model provider refused to answer under its content safety review”。提供方说明属于提供方控制的文本，与其他失败一样不持久化、不返回；失败码保留，重试与 Web 行为随原版。`tests/model.test.ts` 覆盖只请求一次、失败码与脱敏 |
| `llm` 的 `LLM_FAILURE_CODES` 新增 `CONTENT_REFUSED`（无 `retryChoice`） | 类型随原版；Weft 不另设重试规则 |
| 实验性 `liveshare` 隧道 Worker 继承 Host 的 `ELECTRON_RUN_AS_NODE` | Weft 不组合 liveshare，无需适配 |

依赖没有变化。两份容器镜像标签因固定提交变化而更新。

## 0.2.2-rc.2 → 0.2.2-rc.3 的兼容范围

rc.2（`ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c`）→ rc.3 的审查覆盖完整 Git diff。上游只有一个功能提交（实验性组合包 DeepSeek 对话导入）和 CI 修复；Session、持久化、工具、预设、模型协议与 Loader 均未改动，Session V4 存储格式不变。`packages/harness-runtime/src/revision.ts` 因此把 rc.2 与 rc.1 都列为已审查来源，两者的修订与会话在 rc.3 运行时继续执行，不重新发布。

| 上游变化 | Weft 适配 |
| --- | --- |
| 新增实验性可选组合包 `@deepseek-ai/dsh-deepseek-chat-import`（进入 `OPTIONAL_BUNDLES`、`MORE_BUNDLES` 与 `EXPERIMENTAL_BUNDLES`，官方 profile 不含）：上传 DeepSeek 官网导出的 zip，Host 在内存中解压后把每段对话写成会话 | 不进入可选组合包目录。它依赖 Host 级 `sessionPersistence` / `workspaceRegistry` 一次写入多个会话，并在内存中缓存最大 512 MiB 的归档；Weft 的会话各自由 SessionDO 持久化，Worker 内存上限为 128 MB。见[官方组合包](../validation/official-bundles.md#deepseek-对话导入dsh-022-rc3未提供) |
| 侧栏新增 `sidebar.session.action` HOC 插槽，包住「新会话」行 | 原版 `ui-sidebar` 随 Boot Graph 加载；Weft 不占用该插槽，无占用者时按原版直接渲染 |
| 工作区选择器发布为可复用的 `workspace.picker` Component Factory，新增 `workspace.picker.directoryFlow` 子插槽，两个目录选择器都填入 | Weft 组合的原版 `ui-directory-picker-browse` 一并填入新插槽，经 `NativeWorkspaces` 浏览与新建目录，不需额外适配 |
| `session-log-export` 导出遇到 `ATTACHMENT_NOT_FOUND` / `INVALID_ATTACHMENT_REF` 时跳过该附件，在归档中写入 `attachments-missing.txt`；文件流在写入条目前先读取首块 | 沿用原版实现。Weft 附件存储对缺失对象抛出原版 `AttachmentError` 与 `ATTACHMENT_NOT_FOUND`，因此缺失附件不再使整个导出失败 |
| `tool-cordis` API 目录新增 `deepseekChatImport` 条目；新增上传图标 | 仅文档与图标，随原版构建 |

依赖方面上游只为该组合包新增 `fflate`，Weft 不打包该组合包，依赖不变。两份容器镜像标签因固定提交变化而更新。

## 0.2.2-rc.1 → 0.2.2-rc.2 的兼容范围

rc.1（`66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db`）→ rc.2 的审查覆盖完整 Git diff 与上游 `docs/upgrade-guide` 中 0.2.2-rc.1 之后的契约说明。Session V4 存储格式未变；rc.2 新增的 `team/mode` 选择、重试与结算归属、具名子代理目录都可从旧记录读取，`packages/harness-runtime/src/revision.ts` 因此把 rc.1 列为已审查来源：rc.1 时期的修订与会话在 rc.2 运行时继续执行，不重新发布。

| 上游变化 | Weft 适配 |
| --- | --- |
| Agent Teams 从实验性可选 bundle（`agent-team-profile`）并入 base 与 web-app bundle；团队模式改为每个根会话保存的开关（`agentTeams/setEnabled`），默认关闭；队友即具名子代理，消息按名称投递，根代理名为 `lead` | 每个会话的原生根世界都挂载 `agent-team`（`maxTasks: 256`）与 `tool-agent-team`；`agentTeams` Remote 按 Agent 路由到所属 SessionDO；原版 `ui-agent-team` 进入 Boot Graph，不再按环境筛选。环境里已登记的旧 bundle 在注册表打开时移除；旧修订与环境预设里残留的 Team 行在装配和迁移时丢弃 |
| `office-to-pdf` 改为 `office-kit`（渲染、转换、重算），新增 `tool-office` 与 `skill-office`；`tool-office` 进入 standard 与 ptc 预设 | 三者都等待 LibreOffice Container：`office-kit`、`skill-office` 列为外部服务；`tool-office` 列入 `PRESET_PENDING`，在预设中显示但停用。它的工具只在 Office 技能加载后才出现，所以停用不影响其他工具 |
| 新增 `mcp-manager`，按设置启动 stdio MCP 服务器 | 由环境的 `mcp-servers` 设置为每个会话挂载原版 `dsh-mcp-client`（远程服务器），不挂载 `mcp-manager` |
| `workspace-dependencies` 管理桌面版主 Python 运行时 | 列为不适用 |
| Web search：`deepseek-official` 搜索 provider 改名为 `deepseek-search-api`，凭据改为有序来源；移除 Exa 与 Perplexity 搜索插件 | 预设检查世界使用新 provider 名；Weft 未接入被移除的搜索插件 |
| 子代理用户控制改为只指明目标会话（`subagents/interruptByUser`、`subagents/prompt` 不再带父会话）；`waitForChildren` 改为 `waitForTreeWork` | 入口按子会话找到所属树的根 SessionDO，并在其中校验目标确属该树 |
| 内置预设给 `tool-subagent-control` 加上 `interrupt: false`，子代理与团队模式默认不提供 `interrupt_agent` | 目录改用该插件的原版 Config 校验并带配置挂载，复制官方预设发布的自定义预设也能通过校验 |
| Web 搜索设置页改为按 `web/listProviders` 列出的 provider 选择，并按能力分设计费、端点与密钥（`searchBaseURL` / `searchApiKeyEnv`、`fetch*`） | 入口在临时世界中挂载原版 `web` 与三个固定的 provider 行后回答 `web/listProviders`；该世界不搜索也不抓取 |
| DeepSeek Search / Fetch API 按入口 id 与包名（`@deepseek-ai/dsh-llm-deepseek-api-key`）寻找 API-key 模型路由，找不到时退回官方地址并发送 `DEEPSEEK_API_KEY` | Weft 的模型入口改用原版包名注册，Search / Fetch 跟随环境所配 DeepSeek 端点的 origin（`/v1/tools`），不会把自定义端点的密钥发往官方地址 |
| 侧栏终端以 `terminal/watch` 流订阅会话终端列表 | 与 `job/list` 一样走可休眠 WebSocket；未改时这条常开 HTTP 流会让 SessionDO 无法休眠 |
| `BundleInfo.updatable` 改为 `update` | 各插件清单不再输出该字段 |
| `workspaceFiles/search` 新增；ripgrep 路径解析移入 `dsh-util-ripgrep` | 原生文件 Host 转发搜索；构建时在新位置替换 ripgrep 路径解析，仍使用容器镜像里的 `rg` |
| 插件市场导入 `dsh-plugin-manager` 的 `pinnedGitOrigin` | 构建时只引入纯函数 `install-spec.ts`，不把 Node 插件管理器打进 Worker |
| 账号通知（`ui-account-notifications`）取代账号控制器 | 与账号登录一样依赖 DeepSeek 平台 OAuth，列为不可用 |
| 内置 LLM 失败码不再含 `PROVIDER_ERROR` | 未列出的失败统一以 `UNKNOWN` 和固定文案记录，不保留 provider 原文 |

依赖方面只有 `zod` 随上游从 4.4.3 升到 4.6.6。两份容器镜像标签均有变化。

## 0.2.1 → 0.2.2-rc.1 的兼容范围

rc.5（`b830ec950faba0a46dda564be3e2d854afed94f1`）→ rc.1 的审查覆盖完整 Git diff。Session V4 存储格式版本未变，但以下契约改变，Weft 已按原版接口适配：

| 上游变化 | Weft 适配 |
| --- | --- |
| Loader 的 `EntryTree.write()` 改为 `commit(change)`；浏览器 Loader 新增文件系统解析器 | workerd 与安装包 Loader 实现空 `commit`；浏览器构建与上游 Vite 一样把该解析器的 Node 导入替换为不可调用的存根 |
| 工具执行拆为 `tool-executor-native` / `tool-executor-ptc`，`tools.execute` 变为批量接口 | 根世界加载原版 native 执行器；PTC 预设的 `tool-executor-ptc` 行使用每次运行独立的 Dynamic Worker 运行时；单次调用经 `executeToolCall` 走同一执行器 |
| 模型选择归 Agent 所有（`agent.model`），投影由 Agent Loop 注册 | 移除 Weft 自己的选择引用，切换通知在 Agent 未发布的 setup 作用域安装 |
| 会话历史改由 `HistoryController` / `WebController` 提供；`session/control` 投影帧改为每个事件一帧、`changes: [{key, val}]` | 读侧使用原版控制器；环境控制流按新帧格式发出摘要变化 |
| `session/attachment` 携带完整图片引用，不再扫描会话历史 | 从环境附件存储按引用读取；仍要求目标会话存在 |
| Schedule 改为 Host 级任务（`create/list/view/edit/history/run`，RRULE 计时，`active/paused/ended`），存储写 v2、读 v1 | 每个会话 DO 保存其投递目标的任务；入口 Worker 聚合读取并按任务 id 路由操作；DO KV 后端支持 `compatibleVersions`，首次写入时原子更新版本戳。会话 DO 不创建其他会话，`new` / `new_once` 目标按原版文案拒绝 |
| `FileSystem` 新增 `patchText`、`deleteFile`、`moveFile`；`fs-observation-policy` 默认关闭 | 工作区存储在一个 SQL 事务内应用原版 `applyHunks`、删除与移动；跟随原版不再挂载读前写策略 |
| 插件管理页、插件市场详情页与 Web 抓取 | 管理页仍显示 base / web-app；市场详情的局部克隆在 workerd 报告原版 `git-unavailable`；Web 抓取改用平台 `fetch`（Workers 拒绝 IP 地址主机名） |
| `tool-subagent-control/list-agents` 合入主插件；预设改用 `modelSelection` / `modelDiscovery` | 目录随原版移除该行，预设直接取用原版配置 |

`packages/harness-runtime/src/revision.ts` 因此不再列出任何旧来源。0.2.1 时期发布的修订（含 `0.2.1-alpha.4`、`rc.2`–`rc.5`）保留来源记录与可读历史，但不能在 0.2.2-rc.1 运行时继续执行或创建会话；原版预设按种子归属规则以新上游重新发布；环境自己的预设（含改过的原版预设）在激活时去掉已合并的 `tool-subagent-list-agents` 行、把 `modelSelectionSettings` 改为 `modelSelection` 与 `modelDiscovery`，校验通过后以新上游重新发布，校验失败的保持原样且不能运行。已有会话仍绑定创建时的修订。CI 覆盖旧来源拒绝、历史保留、预设迁移和未知版本拒绝。

上游对 `pi-ai`、`lexical` 等依赖的补丁仍不进入 Weft 构建，与此前一致。

rc.3 的插件「更多」菜单与草稿复用使用原版实现。API Key 模型目录也使用原版 `/models` 跟随逻辑；workerd 仅把该请求的 `redirect: error` 替换为 `manual`，原版非 2xx 分支继续拒绝重定向，避免转发密钥。CI 验证模型目录请求、重定向拒绝、插件入口与未发送草稿恢复。

本次同时接通原版 `web-deepseek-api` 插件：Web search 配置页可以选择新版 Search / Fetch API，密钥由环境凭据服务解析；默认仍使用原版 Messages 搜索与 HTTP 抓取。workerd 适配仅把不支持的 `redirect: error` 改为 `manual`，原版错误处理拒绝 3xx，不跟随携带凭据的跳转。旧 Messages 搜索、新 Search / Fetch、Code Mode、终端、插件安装、环境生命周期与浏览器界面均由 `ci` 工作流验证。

上游固定提交也是两份容器镜像内容标签的输入。升级需从通过 CI 的同一提交下载镜像制品，发布到自己的账号并更新私有部署配置，再部署 Worker；不得沿用旧标签绕过镜像一致性检查。
