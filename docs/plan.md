# 全面方案：从"能跑的原型"到"好用的桌面 agent"

> 本文档基于对本地 `opencode-cli 1.3.13` 的实测，以及 2026-11 对开源社区的核实调研。
> 所有 API 结论来自实际请求，未经实测的都标注了「待验证」。

**已确认的决策（2026-11-26）**

| 决策项 | 结论 |
| --- | --- |
| 实施范围 | 全量做到 P2（约 3 周） |
| 视觉默认 | **亮色为默认**，暗色作为可选主题 |
| 技术栈 | Vite + React 19 + TS + Tailwind v4 + shadcn/ui |
| 组件层 | 照搬 shadcn/ui AI Elements + prompt-kit 补缺 |
| 数据层 | 自写 SSE adapter（参考 assistant-ui 实现） |

---

## 一、结论先行

**做三件事，按顺序：**

1. **换掉前端技术栈**。vanilla JS + 自写 CSS 无法"照搬"任何开源设计，这是当前界面难看的根因，不是 CSS 写得不够多。改成 **Vite + React 19 + TypeScript + Tailwind v4 + shadcn/ui**。
2. **组件层直接抄 shadcn/ui 的 AI Elements**。它是唯一同时满足「有源码可复制 / MIT / 活跃 / 不绑定特定 AI runtime」的一档，且组件覆盖正好命中 coding agent 场景（tool 卡片、terminal、reasoning、plan、file-tree）。
3. **自己写数据层**，把 opencode 的 SSE 事件流投影成消息模型。这是本方案里唯一必须手写的核心部分，也是所有体验差异的来源。

**关于"能不能更省事"**：opencode 自带一套完成度很高的 Web UI（`opencode web`）。把它塞进 Electron 窗口一天就能用，但完全没有定制空间。**建议把它当参考基线和兜底方案，不当最终形态**——理由见 §3.4。

---

## 二、引擎的真实能力边界（实测）

起点是 `opencode serve`。以下全部在 `1.3.13` 上实际请求验证过。

### 2.1 可用的端点

| 能力 | 端点 | 状态 |
| --- | --- | --- |
| 事件流（SSE） | `GET /event` | ✅ 长期连接 |
| 会话列表 / 新建 | `GET/POST /session` | ✅ |
| 会话读 / 改 / 删 | `GET/PATCH/DELETE /session/{id}` | ✅ |
| 消息历史 / 发消息 | `GET/POST /session/{id}/message` | ✅ |
| 中断生成 | `POST /session/{id}/abort` | ✅ |
| 权限应答 | `POST /session/{id}/permissions/{permissionID}` | ✅ |
| 待办 | `GET /session/{id}/todo` | ✅ |
| 文件改动 | `GET /session/{id}/diff` | ✅ |
| 子会话 | `GET /session/{id}/children` | ✅ |
| 会话状态（忙/闲） | `GET /session/status` | ✅ |
| 模型清单 | `GET /provider`、`GET /config/providers` | ✅ 见 §2.4 |
| 凭据状态 | `GET /provider/auth` | ✅ |
| Agent 清单（build/plan…） | `GET /agent` | ✅ |
| 斜杠命令清单 | `GET /command` | ✅ |
| 文件读取 | `GET /file/content?path=` | ✅ |
| 模糊找文件 | `GET /find/file?query=` | ✅ |
| 符号搜索 | `GET /find/symbol` | ✅ |
| MCP 状态 | `GET /mcp` | ✅ |
| VCS 信息 | `GET /vcs` | ✅ `{"branch":"master"}` |
| LSP / 格式化器 | `GET /lsp`、`GET /formatter` | ✅ |

### 2.2 不可用的（别浪费时间去接）

- **`/api/*` 新接口面不存在**。opencode 官网文档描述的是新版 `HTTP API`（190 个操作），但本地 1.3.13 没有实现，所有 `/api/*` 请求都落到 Web UI 的 SPA 兜底页。**必须以实测为准，不能照官网文档写代码。**
- `/app`、`/tool/ids`、`/openapi.json` 同样是 SPA 兜底（返回 HTML 而非 JSON），不要误判为可用。
- `/session/{id}/permissions` 的 GET 不存在（SPA 兜底），权限只能从事件流拿、用 POST 回。

### 2.3 SSE 事件类型（从产物中提取的真实清单）

```
连接      server.connected
消息      message.updated  message.removed  message.error
分片      message.part.updated  message.part.delta
          message.part.removed
会话      session.created  session.updated  session.deleted
          session.status  session.idle  session.error  session.diff
权限      permission.asked  permission.replied
待办      todo.updated
其它      file.watcher.updated  lsp.updated  mcp.status.*
          project.updated
```

三个关键点：

- **`message.part.delta` 是流式的通行证**。实测一条回复产生 **49–57 条 delta**，逐片给出文本增量。字段：`{ sessionID, messageID, partID, field, delta }`——`field` 目前只见到 `"text"`，追加到对应 part 的同名字段上。
- **但引擎侧并不保证逐步下发**。实测 `opencode-go/gpt-5.6-luna`：49 条 delta 全部在**同一毫秒内**抵达（`+0ms #1 … +0ms #46`），说明是攒批一次性 flush，而非真正的逐 token 推送。**结论：不要指望靠服务端事件天然获得打字机效果。** 若要稳定观感，需在渲染层做客户端平滑（按字符/单词匀速揭示，再用快照校准）。这个行为是否与具体 provider 有关，需要在多个模型上复测。
- **`POST /session/{id}/message` 会阻塞到整轮结束**。实测耗时 3.0–4.7 秒、返回体 `time.completed` 已置位、parts 完整（`step-start / text / step-finish`）。**结论：不能用它的响应做首屏渲染**，必须靠 SSE 流式绘制；POST 放后台 await，只用来拿最终结果做校准。
- **`session.idle` 是一轮结束的信号**。不要用 HTTP 响应来判断回合结束。
- **`permission.asked` 必须在有人应答前被消费**，否则 agent 会一直挂着。这就是当前"改文件会卡死"的根因。

实测的事件 payload 形状（写 adapter 时照这个来）：

```
message.updated       { sessionID, info }                     // info 是完整消息头
message.part.updated  { sessionID, part, time }               // part 是整快照
message.part.delta    { sessionID, messageID, partID, field, delta }
session.status        { sessionID, status: { type: "busy" } }
session.diff          { sessionID, diff: [] }
session.idle          { sessionID }
```

### 2.4 顺手发现的一个性能问题

现有 `src/renderer/js/models.js` 启动时拉 `GET /provider`——**这个响应 7.6MB**。同样信息用 `GET /config/providers` 只有 **36KB**，差 200 倍。两者数据结构不同，需要一层映射，但这是启动速度上一笔免费的钱。

---

## 三、技术选型

### 3.1 前端框架：迁移到 React

| 方案 | 判断 |
| --- | --- |
| 保持 vanilla JS | ❌ 无法复用开源组件，越做越难维护 |
| Vue 3 | ⚪ 可行，但 AI 组件生态几乎全是 React |
| **React 19 + Vite + TS** | ✅ 生态唯一选择 |

**推荐：Vite + React 19 + TypeScript + Tailwind v4 + shadcn/ui**

工程上要加的一步：Electron 主进程在开发模式加载 Vite dev server，生产模式加载 `dist/index.html`。这是标准做法，改动集中在 `window.js`。

### 3.2 组件层：抄 shadcn/ui 的 AI Elements

**重要事实**：原 `vercel/ai-elements` 仓库已宣布弃用（2026 年 11 月底），全部迁入 **shadcn/ui 作为 "AI Elements Patterns"**。不再有 npm 包，改为 `npx shadcn@latest add <组件>` 或直接复制源码进项目。

**它不绑定 AI SDK runtime**——`useChat()` 只出现在可选的附加说明里，组件本身是纯展示件。这点对我们是决定性的：我们用的是 opencode 自己的 HTTP 接口，不打算引入 AI SDK。

照搬清单（只列我们真正需要的）：

| 界面元素 | 来源组件 | 用途 |
| --- | --- | --- |
| 消息流容器 | `conversation` | 自动吸底、滚动锚定、"回到底部"按钮 |
| 消息气泡 | `message` | 角色区分、附件、操作条 |
| 正文渲染 | `message` → **Streamdown** | 流式 markdown（解决未闭合 `**`、残缺代码块闪烁） |
| 思考块 | `reasoning` | 折叠 + 流式展开 + 耗时 |
| 工具卡片 | `tool` | 可折叠：标题=工具名+关键参数，展开=输出 |
| 代码高亮 | `code-block`（底层 **shiki**） | 语法高亮 + 复制 |
| 命令输出 | `terminal` | bash 工具的执行结果，终端样式 |
| 待办清单 | `plan` / `task` | 对应 `todowrite` 工具与 `todo.updated` |
| 步骤追踪 | `trace` | agent 多步执行可视化 |
| 错误堆栈 | `stack-trace` | 工具失败时 |
| 文件树 | `file-tree` | 会话改动文件 |
| 输入框 | `prompt-input` | 附件、工具栏、快捷键 |
| 基础控件 | shadcn/ui | button / dialog / dropdown / command / tabs / tooltip / scroll-area / sonner |

补充来源：

- **prompt-kit**（MIT）：`Text Shimmer`（思考中文字流光）、`Thinking Bar`、`Prompt Suggestion`、`Scroll Button`。只用来补边角，别和 AI Elements 大规模混用（风格不完全统一）。
- **Streamdown** 许可证是 **Apache-2.0**（不是 MIT），商用分发时注意保留声明。

**修订（实现时推翻了原计划）**：diff 视图没有用 `@git-diff-view/react`。理由：它是 0.x 版本，主题集成不可控；而 opencode 给的 `metadata.files[].diff` 已经是标准 unified diff，自己解析渲染只要 60 行，样式能完全对齐设计，也不用背一个半成品依赖。原定依赖已移除。

被否决的：

- **Aceternity UI**——自有商用许可，非开源，且是营销落地页动效，与聊天界面无关。
- **react-diff-viewer**（dawnlabs）——2020 年最后一次发布，已死。
- **`@assistant-ui/react-opencode`**——见下。

### 3.3 数据层：自己写，但参考 assistant-ui

调研中发现 assistant-ui 有官方 `@assistant-ui/react-opencode` runtime，直接对接 `opencode serve` 的 session + event SSE，还处理权限流、fork/revert、子会话嵌套。**这是市面上唯一开箱即用的方案。**

但两个风险让它不适合当底座：官方标注 experimental（API 会无预警变更）、周下载量仅 3000、且拿不到组件源码（只能改主题和插槽）。

**推荐：自己写 adapter（一个 `opencode → store` 的事件投影层），但把它当作实现参考。** 因为你后面要定制，底座必须是自己能改的。

adapter 的职责（约 300-500 行）：

1. 维护 `sessions: Map<id, Session>` 和 `messages: Map<sessionId, Message[]>`
2. 订阅 `/event`，按事件类型做增量更新：
   - `message.updated` → upsert 消息壳
   - `message.part.updated` → upsert part（整快照覆盖）
   - `message.part.delta` → append 文本增量（这是流式关键）
   - `session.idle` → 结束本轮，清 busy 状态
   - `permission.asked` → 推入待应答队列
   - `todo.updated` → 更新待办面板
3. 把 opencode 的 part 结构映射成 UI 需要的形状（尤其 `tool` part 的 `state.status`：pending/running/completed/error）

**架构上必须改的一处**：当前 `ipc.js` 是 request/response 模型，装不下 SSE。需要：

```
主进程：持有一条 GET /event 长连接（掉线重连 + Last-Event-ID）
        → 解析后 webContents.send("oc:event", payload)
preload：暴露 window.agent.onEvent(cb)（订阅）与 offEvent
渲染层：adapter 消费事件
```

这一层不做，后面的流式和权限都没法谈。

### 3.4 关于"直接包 opencode 自带 Web UI"

实测它确实做得好：左侧图标栏 + 项目列表、中间会话区、右侧 Review 面板（文件改动）、底部输入条（Agent 切换 Build/Plan、模型选择、权限开关）、Cmd+K 全局搜索。视觉是克制的浅色极简风。

| | 包自带 UI | 自建前端 |
| --- | --- | --- |
| 上手时间 | 1 天 | 2-3 周 |
| 基础能力完整度 | 立刻 100% | 分期达成 |
| 定制空间 | **零** | 完全 |
| 升级风险 | 跟着 opencode 变 | 自己控 |

**建议**：先花半天把自带 UI 跑起来当**基线**——用来对照"基础能力应该是什么样"，也当兜底。但最终形态必须自建，否则这个项目就没有存在意义。

### 3.5 许可证红线（必须知道）

调研的桌面客户端里，**抄代码**和**学设计**要分开看：

| 项目 | 许可证 | 能动的是什么 |
| --- | --- | --- |
| Cherry Studio | **AGPL-3.0** | ⚠️ 只能学信息架构与交互，**代码不能抄** |
| opcode | **AGPL-3.0** | ⚠️ 同上 |
| Jan | Apache-2.0 | 可参考，仍需保留声明 |
| LobeHub | Apache-2.0 | 图标集与设计 token 可用 |
| shadcn/ui + AI Elements / prompt-kit / Streamdown / shiki | MIT / Apache-2.0 | ✅ **直接复制源码进项目** |

AGPL 是传染性协议：自用无碍，一旦分发（哪怕打包 exe 给别人）就可能被要求开源整个项目。**所以：可抄的只有 MIT / Apache 那一档，AGPL 项目当文档看。**

---

## 四、前端设计

### 4.1 布局

借 opcode 的结构，借 Cherry Studio 的信息架构，视觉向 LobeHub 靠。

```
┌──────────────────────────────────────────────────────────────┐
│ 标题栏  项目名 · 分支 · 引擎状态灯    [Cmd+K]   [模型▾] [⚙]   │
├─────────┬────────────────────────────────────┬───────────────┤
│ 侧栏     │ 会话头：标题(可编辑) · 成本/Token   │ 右面板(抽屉)   │
│ + 新会话 │────────────────────────────────────│  待办 /       │
│ ─────── │                                    │  改动文件 /    │
│ 今天     │  消息流                             │  时间线        │
│  会话 A  │   ├ 用户消息                        │               │
│  昨天    │   ├ 助手消息                        │               │
│  会话 B  │   │   ├ 思考块（折叠·流式）          │               │
│         │   │   ├ 工具卡片（按工具注册 widget） │               │
│ ─────── │   │   │    bash → 终端样式           │               │
│ 待办 3  │   │   │    edit → diff               │               │
│ 文件 2  │   │   ├ 正文（Streamdown）           │               │
│         │   │   └ 操作条（复制/重试/分支/耗时） │               │
│         │   └ 权限确认条（内联，非弹窗）        │               │
│         │────────────────────────────────────│               │
│         │ 输入条  [+] 输入…  [/命令] [@文件]  [↑]│               │
│         │ 运行中：状态条 + 中断按钮            │               │
└─────────┴────────────────────────────────────┴───────────────┘
```

### 4.2 几个必须做对的交互

**工具卡片用"注册表"模式**（这是把事件流变成好 UI 的关键抽象，opcode 就是这么做的）：

```
工具名 → 组件映射
  bash / shell      → TerminalOutput
  edit / write      → DiffView
  read              → FilePreview（带行号、可折叠）
  grep / glob       → MatchList（命中行高亮）
  todowrite         → TodoList
  task              → SubSessionCard（可点进去看子会话）
  其它              → 通用兜底：标题 + JSON 折叠
```

一个工具一张**默认折叠**的卡片：折叠态显示「工具名 + 最关键的一个参数 + 状态徽标（运行中 / 成功 / 失败 + 耗时）」，展开看完整输入输出。

**权限确认做成内联条，不是全屏弹窗**。全屏 modal 会打断阅读，而 agent 一轮里可能连续请求好几次。放在消息流里、紧贴触发它的那条工具卡片下方：`[允许一次] [总是允许] [拒绝]`，一次应答 POST 回去。

**流式渲染的三层细节**：

1. 文本用 `message.part.delta` 增量追加，`message.part.updated` 做定期校准（防丢包漂移）
2. 自动吸底要**只在用户已在底部时生效**，用户往上翻时不强制拉回，改成显示「回到底部」按钮
3. 断线重连后先全量拉一次 `GET /session/{id}/message` 对齐状态，再续流

**等宽与不等宽混排**：正文用无衬线，代码/终端/文件路径用等宽。这是 agent 客户端和普通聊天客户端的最大视觉差异点——内容里到处都是路径和命令。

### 4.3 视觉规范

- **默认亮色**（与 opencode 自带 Web UI 观感一致），提供暗色切换
- 中性灰阶为主色，**单一强调色**（不搞多色系）
- 亮色下注意层级：页面底 `#ffffff`，卡片 `#fafafa`，边框 `#e5e5e5`，避免纯灰一片糊
- 圆角：卡片 12px，输入条 16px，按钮 8px
- 字体：UI 用系统字体栈（Inter 兜底），代码用 JetBrains Mono / Cascadia Code
- 动效克制：只有流式文字、折叠展开、面板滑入三类，时长 150-200ms

---

## 五、基础能力清单

「基础 agent 该有的能力」拆成三档。**P0 不做完，这个产品不可用**。

### P0 — 能干活，不卡死

| # | 能力 | 依赖 | 验收标准 |
| --- | --- | --- | --- |
| 1 | 技术栈迁移 | Vite + React + TS + Tailwind + shadcn | `npm run dev` 热更新，Electron 正常加载 |
| 2 | SSE 长连接打通 | 主进程持有 `/event` → IPC 推送 | 渲染层能实时收到事件，断线自动重连 |
| 3 | 事件投影层 | adapter | 事件流能稳定还原成消息数组 |
| 4 | 流式渲染 | `message.part.delta` | 文字逐字出现，不再等整段 |
| 5 | **权限确认** | `permission.asked` → POST 应答 | agent 请求改文件/跑命令时能放行或拒绝，**不再卡死** |
| 6 | 中断生成 | `POST /session/{id}/abort` | 运行中可随时停 |
| 7 | 会话 CRUD | PATCH / DELETE | 新建、改名、删除、切换都可用 |
| 8 | Markdown + 代码高亮 | Streamdown + shiki | 代码块正确渲染、可复制 |
| 9 | 消息历史正确加载 | `GET /session/{id}/message` | 切换会话后内容完整、顺序正确 |
| 10 | 错误可见 | `session.error` / `message.error` | 报错有明确提示，不是静默失败 |

### P1 — 变成好用的 agent 客户端

| # | 能力 | 依赖 | 状态 |
| --- | --- | --- | --- |
| 11 | 工具卡片注册表（bash/patch/read/todowrite） | tool part | ✅ 已做 |
| 12 | Diff 视图 | `metadata.files[].diff` | ✅ 已做（自写统一 diff 渲染器） |
| 13 | 待办面板 | `todo.updated` + `GET /todo` | ✅ 已做 |
| 14 | 文件 @ 引用 | `GET /find/file` | ✅ 已做 |
| 15 | 斜杠命令 | `GET /command` → `POST /session/{id}/command` | ✅ 已做 |
| 16 | Agent 切换（build/plan） | `GET /agent` + 消息带 `agent` | ✅ 已做 |
| 17 | 模型选择 + 记住上次 | `GET /config/providers` | ✅ 已做 |
| 18 | Token / 成本显示 | assistant message 的 `tokens` / `cost` | ✅ 已做 |
| 19 | 消息操作：复制、重发 | — | ✅ 已做（编辑重发未做） |
| 20 | 改动文件汇总 | `session.diff` | ⬜ 未做 |
| 21 | 命令面板 Cmd+K | — | ✅ 已做 |
| 22 | 滚动策略（吸底 / 回到底部） | — | ✅ 已做 |

### P2 — 桌面化与打磨

| # | 能力 | 状态 |
| --- | --- | --- |
| 23 | 多 tab / 多会话并行 | ✅ 已做（tabs store 只存列表，激活态以 app-store 为准） |
| 24 | 引擎状态面板（端口、分支、MCP、会话数、用量） | ✅ 已做 |
| 25 | 明暗主题切换（亮/暗/跟随系统） | ✅ 已做 |
| 26 | 会话导出 JSON | ✅ 已做 |
| 27 | 全局快捷键唤起（Ctrl+Alt+A） | ✅ 已做 |
| 28 | 打包 exe（electron-builder + NSIS） | ✅ 已做 |
| 29 | 自动更新 | ⬜ 未做（要先有发布渠道） |

### P3 — 补齐基础能力（2026-11-26 追加）

| 能力 | 状态 |
| --- | --- |
| 会话重命名 / 删除 | ✅ |
| 项目切换（重启 sidecar） | ✅ |
| 撤销 agent 改动（revert / unrevert） | ✅ |
| 断线重连后全量重同步 | ✅ |
| 渲染 file / subtask / agent / patch part | ✅ |
| `session.error` 错误横幅 | ✅ |
| 工具卡片覆盖 grep/glob/list/webfetch/task | ✅ |
| 权限确认（实测修正 + 验证） | ✅ |
| 编辑消息后重发（先 revert 再发） | ✅ |
| 思考中动画 | ✅ |
| Cmd+K 搜当前会话消息内容 | ✅ |
| 上下文压缩入口 | ✅ |
| 会话用量汇总 | ✅ |
| 附件上传 | ✅ 已做（拖拽 / 粘贴 / 选择，data URL file part） |
| 长会话虚拟滚动 | ✅ 已做（`@tanstack/react-virtual`，实测 120 条只渲染 14 条 DOM） |

---

## 六、分阶段实施

### 阶段 0：基线（0.5 天）

跑 `opencode web`，逐个功能点走一遍，记录"基础能力应该是什么样"。产出：一份对照清单。

### 阶段 1：地基（3-4 天）→ 对应 P0 1-3

- Vite + React + TS + Tailwind + shadcn 初始化，Electron 双模式加载
- 主进程 `/event` 长连接 + IPC 事件通道 + preload 订阅接口
- adapter 事件投影层 + zustand store

**验收**：发一条消息，控制台能看到完整事件序列，store 里能还原出消息。

### 阶段 2：可用（4-5 天）→ 对应 P0 4-10

- 照搬 AI Elements 的 conversation / message / reasoning / code-block / prompt-input
- 流式渲染 + 吸底策略
- 权限确认内联条（**阶段目标里优先级最高的一项**）
- 中断、会话 CRUD、错误展示

**验收**：让 agent 改一个真文件，全程无卡死，能看到 diff 和流式输出。**这一步做完，"基础 agent"就成立了。**

### 阶段 3：好用（5-7 天）→ 对应 P1

工具卡片注册表、diff、待办、@ 文件、斜杠命令、Agent 切换、token/成本、Cmd+K。

**验收**：完整跑一个多步任务（读文件 → 改代码 → 跑测试），全程界面可读、可中断、可追溯。

### 阶段 4：桌面化（3-4 天）→ 对应 P2

多 tab、引擎状态面板、主题、导出、打包。

**总计约 3 周**（单人不被打断）。阶段 2 结束是一个**可交付里程碑**。

---

## 七、风险与取舍

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| **数据层低估** | 最容易超时的部分，事件投影的边界情况多 | 阶段 1 单独验收，不通不往下走；参考 assistant-ui 的 opencode runtime 实现 |
| opencode 版本漂移 | 升级后接口/事件变化 | 把 adapter 做成唯一接触引擎的地方，其余代码不感知 opencode；固定版本，升级前跑回归 |
| `POST /message` 阻塞行为待验证 | 若真会挂住整轮，中断和并发逻辑要重设计 | 实施第一步就实测；必要时改用先 POST 后台 await、渲染完全走 SSE 的模式 |
| AI Elements 迁移期 | 网上教程多是旧仓库版本 | 以 `npx shadcn@latest add` 拉到的新版为准，旧文档只做参考 |
| 许可证踩坑 | AGPL 项目抄代码，将来分发有法律风险 | 只抄 MIT / Apache；AGPL 项目只当参考文档 |
| 范围蔓延 | 3 周变成 3 个月 | 严格按 P0 → P1 → P2，P0 不完不碰 P1 |

### 当前边界

- 多模型并排对比仍未实现；任务模型 fallback 已接入 runtime。
- 知识库/RAG 已接入本地 SQLite + FTS5 + 可选 sqlite-vec；本地 embedding 模型需要预置。
- 本地模型管理仅负责 embedding 模型路径，不管理聊天模型 provider。
- 远程任务查看已实现；移动端 App 和公网 TLS/VPN 仍需外部基础设施。
- 插件配置、审计门禁和本地加载已实现；公共插件市场未实现。

这些都属于"个性化需求"，等基线跑起来再说。
