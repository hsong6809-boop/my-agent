# 架构说明

## 一句话

Electron 负责桌面界面与可控 runtime，模型推理和工具执行仍来自本地 `opencode serve`（下称 sidecar）。主进程托管 sidecar、事件流、自主任务、记忆、工具平台和多 Agent 编排；渲染层是 React 应用，只跟 IPC 打交道。

## 分层

```
渲染进程 (React)                 主进程                          外部
┌────────────────────┐  IPC   ┌──────────────────────┐  HTTP  ┌──────────────┐
│ 组件 / zustand      │ ─────► │ sidecar 生命周期      │ ─────► │ opencode     │
│ 事件投影 adapter    │ ◄───── │ /event 长连接 + 转发  │ ◄───── │ serve        │
│                    │  推送   │ 请求代理 / 进程回收    │  SSE   │ (127.0.0.1)  │
└────────────────────┘        └──────────────────────┘        └──────────────┘
                                         │
                                         └─ 读取 opencode 自己的配置与凭证
                                            (~/.config/opencode, ~/.local/share/opencode)
```

| 目录 | 职责 |
| --- | --- |
| `src/main/index.js` | 入口：解析项目目录、单实例锁、建窗口、并行启 sidecar、就绪信号、起事件流、退出清理 |
| `src/main/sidecar.js` | 找空闲端口、spawn、轮询就绪、`request()` 代理、`stop()` |
| `src/main/events.js` | `EventStream`：持有 `GET /event` 长连接，解析 SSE，断线指数退避重连 |
| `src/main/ipc.js` | IPC 通道注册，渲染↔主进程的唯一契约出口 |
| `src/main/app-protocol.js` | 自定义 `app://` 协议（生产环境加载渲染层，见约定 1） |
| `src/main/window.js` | 窗口创建与外观（标题栏、尺寸、preload 绑定） |
| `src/preload/index.js` | `contextBridge` 暴露 `window.agent`，含事件订阅 `onEvent(cb)` |
| `src/renderer/src/store/adapter.ts` | **纯函数事件投影**：把引擎事件归约成消息模型 |
| `src/renderer/src/store/app-store.ts` | zustand store：状态、API 调用、动作 |
| `src/renderer/src/components/` | 界面组件：消息流、工具卡片、diff、待办、权限确认、输入条、侧栏、命令面板 |
| `src/renderer/src/components/tools/index.tsx` | **工具卡片注册表**：按 `part.tool` 分发到 bash / apply_patch / read / todowrite 专用渲染器，其余走兜底 |
| `src/renderer/src/components/DiffView.tsx` | 自写的 unified diff 渲染（行号、增删配色、hunk 头、超长折叠） |
| `src/renderer/src/lib/types.ts` | 引擎数据形状（按实测 payload 定义） |
| `src/shared/constants.js` | 主进程常量：IPC 通道名、opencode 路径、超时 |
| `scripts/probe-events.js` | 事件流探针：不启动界面也能观察引擎事件，排查用 |

## 关键约定

1. **生产环境用 `app://` 自定义协议，不用 `file://`。** Vite 产物是 `<script type="module">`，`file://` 下 ES module 会被 CORS 拦，症状是白屏但无报错。`app-protocol.js` 注册了一个 standard scheme，给渲染层一个正常 origin。CSP 也只在构建时注入（dev 下 Vite 需要内联脚本做 HMR），见 `vite.config.ts`。

2. **渲染进程不直连 sidecar。** `app://` 源请求 `http://127.0.0.1` 会被 CORS 挡，所以统一走 IPC，主进程用 `fetch` 代发。副作用是渲染层拿不到任意网络能力，边界更干净。IPC 侧对 method 和 path 做了白名单校验。

3. **流式只能靠 SSE，不能靠 POST 响应。** 实测 `POST /session/{id}/message` 会阻塞到整轮结束（3–4.7 秒）才返回。所以发送后不等它的响应来渲染，界面完全由 `/event` 驱动；POST 在后台 await，只用来拿最终结果做校准和报错。

4. **事件投影是纯函数。** `adapter.ts` 里 `applyEvent(state, event)` 不碰网络、不碰 React，输入输出都是普通对象。这样引擎接口变了只改这一层，也方便单测。

5. **zustand selector 里绝不能现造数组/对象。** zustand 默认用 `Object.is` 比较选择结果，每次返回新引用会触发无限重渲染（React #185，症状是白屏）。空态要用模块级的常量（见 `App.tsx` 的 `EMPTY_MESSAGES`）。

6. **先开窗，再启引擎。** opencode 冷启要 1–3 秒，主进程不再等它就绪才建窗口，而是并行启动，窗口立刻出现（实测 4.3s → 2.0s）。渲染层的 `boot()` 通过 `IPC.READY`（`window.agent.ready()`）等引擎就绪后才去拉模型列表，等的时候界面显示「正在连接引擎…」。引擎起不来时该 promise 立刻以 `{ok:false}` 返回，界面出红色横幅说明原因。

7. **单实例锁。** `app.requestSingleInstanceLock()` 让重复双击只聚焦已有窗口，不会起第二个 opencode 进程。未拿到锁的实例直接 `app.quit()`。

8. **`sidecar.start()` 必须处理 spawn 的 `error` 事件。** Node 的 ChildProcess 在没有 `error` 监听时会把它当未捕获事件抛出，直接把主进程打崩——opencode 路径写错就会踩到。现在监听后快速失败，并给出可读的错误信息。

9. **会话必须按 `directory` 过滤。** opencode 的 session 是全局存储的，`GET /session` 会返回所有项目的会话。`normPath` 把 `D:\a\b` 和 `D:/a/b` 归一后比较。

10. **模型来自 opencode 的凭证，不在这里配。** sidecar 读 `~/.config/opencode` 与 `~/.local/share/opencode/auth.json`。要加 provider、换 key，去 opencode 那边改。

11. **provider ID 以 `opencode` 开头时，引擎会自动带 `x-opencode-session` 等请求头。** OpenCode Go / Zen 网关依赖这个头，缺了返回 400 `MissingSessionID`。不要随便给这类 provider 改名。

12. **不要照官网文档写代码。** opencode 官网描述的是新版 `/api/*` 接口面，本地 1.3.13 并未实现——请求会悄悄落到 Web UI 的兜底页，返回 HTML 但状态码 200。以 `scripts/probe-events.js` / `probe-tools.js` 实测为准。

13. **工具实际叫 `apply_patch` / `bash` / `read` / `todowrite`，不是 `edit` / `write`。** 渲染信息都在 `part.state.metadata` 里：patch 带 `files[].diff`（标准 unified diff）与增删行数，bash 带 `exit` 和 `output`。新工具接进来只需在注册表里加一条映射。

14. **待办不会随历史重放。** `todo.updated` 只是事件，所以 `selectSession()` 必须额外 `GET /session/{id}/todo` 拉一次，否则切到老会话看不到待办。

15. **`POST /session/{id}/command` 的请求体是 `{ command, arguments }`**（已实测返回 200 并真的执行）。发消息带 `agent` 字段可以切换 agent（实测 assistant 消息的 `info.agent` 会变成 `plan`）。

16. **打包后不能拿 `process.cwd()` 当项目目录。** 打包版的 cwd 是安装目录，agent 会去改自己的安装文件。`resolveProjectDir()` 的优先级是：`--project` > `MY_AGENT_PROJECT` > 上次记住的目录（`userData/last-project.txt`）> 家目录（仅打包版）/ 当前目录（开发）。

17. **主题切换要同时改主进程。** 窗口底色和 `titleBarOverlay` 的颜色归主进程管，只切 CSS 类会出现标题栏按钮看不清。渲染层切主题时通过 `IPC.SET_THEME` 同步过去。

18. **强调色必须给两套。** 绿/红/蓝/琥珀在亮色下用 600–700 阶，暗色下必须降到 300–400 阶并加深底色，否则对比度不够看不清。所有状态色都写成 `text-emerald-700 dark:text-emerald-400` 这种双写形式。

19. **`permission.asked` 的 `properties` 本身就是请求体，`permission` 是字符串。** 实测形状：
   ```
   { id, permission: "bash", patterns: ["echo x"], always: ["echo *"],
     metadata, sessionID, tool: { messageID, callID } }
   ```
   早期实现误当成 `properties.permission` 里嵌着对象，导致权限请求永远存不进 store、弹窗不出现。应答用 `POST /session/{id}/permissions/{id}` body `{ response: "once" | "always" | "reject" }`（已实测 200 且工具继续执行）。`permission.replied` 事件里字段叫 `requestID` 和 `reply`。

20. **换项目要重启 sidecar。** 引擎的会话归属由启动目录决定，`switchProject()` 会停掉旧进程、改 `cwd`、重启、重连事件流，所以这个操作有几秒延迟，UI 要给出"正在切换"的提示。

21. **断线重连后必须全量重同步。** SSE 断开期间引擎可能已经跑完几轮，本地 store 不可信。`handleEvent` 检测到 `connected` 由 false 变 true 时触发 `resync()`，重拉会话列表和当前会话的消息/待办/改动。

22. **附件用 data URL 形式的 `file` part，已实测。** 发消息时带上
    ```json
    { "type": "file", "mime": "image/png", "filename": "red.png",
      "url": "data:image/png;base64,..." }
    ```
    引擎接收并在历史里原样回显，模型确实能看到图片内容。渲染层用 `FileReader.readAsDataURL` 读文件即可，不需要走 IPC。opencode 自身也只支持图片 / PDF / 文本三类，所以前端限制在 `image/*,application/pdf,text/*`，并限制单文件 6 MB（base64 会膨胀约 1/3）。

23. **消息列表是虚拟滚动的，定位消息要走中转站。** `MessageList` 用 `@tanstack/react-virtual`，只有视口附近的行在 DOM 里。Cmd+K 要跳到某条消息时不能直接用 `getElementById().scrollIntoView()`（目标行可能没渲染），要通过 `lib/message-scroll.ts` 的 `requestScrollToMessage(id)`，由持有 `MessageListHandle` 的 `App.tsx` 调 `scrollToMessage(id)`——内部会先把该行渲染出来再居中。

24. **多 tab 只有一个真相源。** `store/tabs.ts` 只记「打开了哪些 sessionId」，当前激活哪个一律以 `app-store.sessionId` 为准。切 tab 必须走 `selectSession()`。不要在 tabs 里另存一份激活状态，否则两套状态会打架。`engine.sessions` 只在事件到达时写入，判断「会话是否还存在」必须用 `sessionList`。

25. **内容区靠四种视觉处理分级，别再统一成灰卡片。** 这是界面显得"平"的根因：
    | 层 | 处理 |
    | --- | --- |
    | 对话正文 | 无容器、最大字号（14.5px / 1.82）、最高对比 |
    | 用户发言 | 品牌色左轨 + 浅底块，`w-fit` 贴内容宽 |
    | 思考 | 左侧 2px 竖线 + 缩进 + 灰色 12.5px，不用卡片 |
    | 工具调用 | 灰底卡片 + 状态色左轨（蓝跑/绿成/红败）+ 等宽 12px |
    | 命令输出 | 终端底（`bg-terminal`），跟正文形成强对比，一眼分出"机器在跑" |

26. **顶部别堆通栏横条。** 待办和改动文件合成一条 `SessionBadges`，用可展开的 chip，正文区上方只留一行。之前两条通栏灰条把界面切得很碎。

## 扩展点

| 要做的事 | 落点 |
| --- | --- |
| 客户端平滑打字机效果 | 引擎侧 delta 可能是攒批下发（实测同毫秒内全到），需要渲染层自己按速率揭示 |
| Diff 视图 | `tool` part 的 edit/write 输入 + `session.diff` 事件，组件用 `@git-diff-view/react` |
| 待办面板 | `todo.updated` 事件与 `GET /session/{id}/todo`，adapter 已有 `todos` 槽位 |
| @ 文件引用 | `GET /find/file?query=`，接入 `prompt-input` 的补全 |
| 斜杠命令 | `GET /command` → `POST /session/{id}/command` |
| Agent 切换（build/plan） | `GET /agent`，发消息时带 `agent` 字段 |
| 多项目切换 | `Sidecar` 支持换 cwd 重启（或每个项目起一个 sidecar），`meta.projectDir` 改成可写 |
| 引擎状态面板 | sidecar 端口/健康、`GET /mcp`、事件连接状态 |
| 打包成 exe | 已做：`npm run dist`，配置在 `package.json` 的 `build` 字段；未配图标（用 Electron 默认）、未签名 |
27. **运行态指标的取数口径（`UsageBar`）。** 全部来自 assistant 消息自带的 `tokens` / `cost` / `time`，不额外发请求：
    - **上下文占用** = 最近一条 assistant 消息的 `input + cache.read`，分母取 `/config/providers` 里该模型的 `limit.context`（实测存在，如 1M / 256k）
    - **缓存命中率** = `cache.read / (input + cache.read)`
    - **输出速度** = `tokens.output / ((time.completed ?? now) - time.created)`，生成中靠 500ms 滴答刷新；短于 400ms 的回合不显示，避免除出荒谬值
    - 生成过程中 `message.updated` 会持续刷新该消息的 `tokens`，所以速度是实时的

28. **窗口尺寸会记忆。** `window.js` 把 bounds 写到 `userData/window-state.json`，重启沿用；换过显示器导致旧坐标落在屏幕外时自动丢弃坐标、只保留尺寸。默认 1440×920（原先是 1180×800，太小显得不大气）。
29. **大窗口下控件尺寸要同步放大。** 侧栏 280px、命令面板 720px、标题栏 44px、消息阅读区 920px。之前侧栏 240 / 面板 560 / 标题栏 38 是 1180px 窗口时代的尺度，窗口放大后仍沿用就显得小气。`Ctrl+K` 打开命令面板，`Ctrl+P` 选择项目；顶栏把状态和命令面板收进「更多」，只保留模型、主题、连接点和更多。
## 项目管理架构（2026-11-27 重构）

项目不再是一个散落的路径字符串，而是注册表里的一等实体。

| 模块 | 职责 |
| --- | --- |
| `main/projects.js` | `ProjectStore`：`userData/projects.json`，稳定 ID（canonical path 的 SHA1 前 12 位）、名称、固定、最近打开、上次会话；列表实时计算 `exists` |
| `main/sidecar-pool.js` | `SidecarPool`：每个项目一个 sidecar，最多 3 个，LRU 淘汰，非活跃项目空闲 10 分钟回收 |
| `main/project-manager.js` | 协调器：活跃项目路由、事件流按项目打标、项目切换、会话记忆 |
| `renderer/store/app-store.ts` | `projects / projectId / projectSwitcherOpen`，API 请求始终走当前活跃项目 |
| `renderer/store/tabs.ts` | tab 按项目隔离持久化到 localStorage；当前激活项仍以 app-store 的 sessionId 为唯一真相源 |
| `components/ProjectSwitcher.tsx` | `Ctrl+P` 打开，固定/最近分组、搜索、固定/取消固定、移除失效项目、打开目录 |

**关键不变量：**

1. **API 请求和事件流都必须绑定 projectId。** 主进程只把活跃项目的 `/event` 流转发给渲染层，包装成 `engine.event { projectId, event }`；渲染层丢弃不属于当前项目的事件，避免切换瞬间串数据。
2. **切换项目不重启全局。** `ProjectManager.activate()` 只停止旧事件流，从池里取/建新 sidecar；热项目直接复用。实测两个项目来回切换，sidecar 数量始终为 2，各自 tab 正确恢复。
3. **项目 ID 由 canonical path 派生。** 与 opencode 的 directory 归属保持一致；移动目录会被当成新项目。
4. **目录失效要点名，不要等点击才报 ENOENT。** `ProjectStore.list()` 实时计算 `exists`，搜索器显示「目录不存在」并禁用激活；主进程也再校验一次。
5. **渲染层订阅事件后再等引擎就绪。** 初始 `project.changed` 可能早于订阅，`boot()` 会主动拉项目列表和引擎数据补齐。
## 主界面布局（2026-11-27 落地融合稿）

三栏结构，全部使用语义 token，亮/暗主题共用：

```
┌ 标题栏 44px：品牌 · 项目路径 · 模型 · 主题 · 更多 ─────────────┐
├ 侧栏 250px ─┬ 主区（时间线）────────────────┬ 检查器 280px ─┤
│ 新建 / 切换  │ TabBar（会话标签）              │ 本次任务进度环 │
│ 项目         │ MessageList（gutter 时间线）    │ 待办清单       │
│ 会话分组     │ PermissionPrompts              │ 改动文件       │
│             │ Composer（760px 大圆角）        │ 运行指标       │
│             │ StatusBar 28px                 │ 连接/项目      │
└─────────────┴───────────────────────────────┴──────────────┘
```

要点：

1. **消息行左侧有 gutter 时间线**。每行一个节点（用户/助手）+ 贯穿竖线，行内 `py-4` 由内容容器承担，保证竖线在虚拟滚动的相邻行之间连续。
2. **待办和改动文件从消息流上方移到了右侧检查器**，主线只保留对话和工具执行，减少顶部横条。
3. **输入框常驻主区底部**，宽 760px、圆角 2xl，内部 agent 选择 / 附件 / 发送，下面紧跟会话指标。
4. **底部状态栏**显示 sidecar 连接、Git 分支、编码、会话与项目归属。
5. **连接状态不能只靠事件**：初次连接可能早于渲染层订阅，所以 `projects:list` 同时返回 `connected`，`refreshProjects()` 会把它同步进 store。

## 可控 Runtime（2026-11-27 新增）

```text
Renderer views / zustand
        │ typed IPC
        ▼
AppServices ────────────────┬─────────────────────────────────────┐
  │                         │                                     │
  ├─ TaskRunner/Scheduler    ├─ MemoryStore/EmbeddingService       ├─ Orchestrator
  │   计划、预算、checkpoint  │   FTS5/向量、ACL、来源、revision    │   子任务、子会话、成本
  │                         │                                     │
  └─ ToolRegistry/MCP       ┴─ RemoteGateway/UpdateService        ┘
        │ OPENCODE_CONFIG_CONTENT + loopback MCP
        ▼
ProjectManager → SidecarPool → opencode serve 1.x
```

关键契约：

1. **引擎版本锁定**：启动时读取 `opencode --version`，仅允许 1.x，并探测 `/provider`、`/config/providers`、`/agent`、`/mcp`。
2. **inline 配置**：每个 sidecar 通过 `OPENCODE_CONFIG_CONTENT` 接收 MCP、权限和 compaction 配置；1.x 使用 `mcp.<服务器名>`，不是新版的 `mcp.servers`。
3. **原生 MCP**：主进程启动仅监听 loopback 的 Streamable HTTP MCP，暴露 task/memory/http/diagnostics 工具；sidecar 通过随机 Bearer token 访问。
4. **任务恢复**：任务、计划和 checkpoint 原子写入 userData；Scheduler 重启后恢复 queued/running 任务，非幂等步骤要求确认。
5. **记忆隔离**：owner/tenant/project/agent/ACL 过滤在 SQL 查询前执行；embedding 运行在独立 utility process，失败自动降级 FTS5。
6. **安全边界**：IPC 只接受精确端点与合法 senderFrame；sidecar 使用 Basic Auth；renderer 启用 sandbox；HTTP 工具禁止私网、loopback、云元数据和重定向绕过。
7. **事件双通道**：引擎事件既推送 renderer，也进入 runtime EventEmitter；任务领域事件通过 `runtime.event` 推送，renderer 按 eventId 去重。

## 数据位置

| 数据 | 位置 |
| --- | --- |
| 应用配置 | `userData/config.json` |
| 项目注册表 | `userData/projects.json` |
| 任务与调度 | `userData/runtime/tasks.json`、`schedules.json`、`subagents.json` |
| 记忆与来源 | `userData/memory/memory.db` |
| embedding 模型 | `userData/models/transformers/` |
| MCP/Skills/插件 | `userData/tools/` |
| 日志 | `userData/logs/main.jsonl` |
| 远程访问令牌 | `userData/config.json` 的 `remoteAccess.token`，仅本机存储 |