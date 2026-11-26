# 架构说明

## 一句话

Electron 只负责界面，agent 能力全部来自本地 `opencode serve` 进程（下称 sidecar）。主进程托管 sidecar 并把 HTTP 包成 IPC，渲染进程只跟 IPC 打交道。

## 分层

```
渲染进程 (src/renderer)          主进程 (src/main)               外部
┌──────────────────────┐        ┌──────────────────────┐       ┌───────────────┐
│ 界面 / DOM / 状态      │  IPC   │ sidecar 生命周期      │ HTTP  │ opencode      │
│ App.state, App.els    │ ─────► │ 端口分配 / 健康检查    │ ────► │ serve         │
│ App.api.{get,post}    │        │ 请求代理 / 进程回收    │       │ (127.0.0.1)   │
└──────────────────────┘        └──────────────────────┘       └───────────────┘
                                          │
                                          └─ 读取 opencode 自己的配置与凭证
                                             (~/.config/opencode, ~/.local/share/opencode)
```

| 目录 | 职责 |
| --- | --- |
| `src/main/index.js` | 应用入口：解析项目目录、启动 sidecar、注册 IPC、建窗口、退出清理 |
| `src/main/sidecar.js` | sidecar 类：找空闲端口、spawn、轮询就绪、`request()` 代理、`stop()` |
| `src/main/window.js` | 窗口创建与外观（标题栏、尺寸、preload 绑定） |
| `src/main/ipc.js` | IPC 通道注册，唯一的渲染↔主进程契约出口 |
| `src/preload/index.js` | 用 `contextBridge` 暴露 `window.agent`，渲染层不碰 Node |
| `src/renderer/js/core.js` | 全局 `App` 命名空间：状态、DOM 工具、路径规范化 |
| `src/renderer/js/api.js` | 对 `window.agent` 的薄封装 |
| `src/renderer/js/models.js` | 拉 `/provider`，按 connected 过滤，渲染模型下拉，记住上次选择 |
| `src/renderer/js/sessions.js` | 会话列表（按项目目录过滤）、打开、新建 |
| `src/renderer/js/messages.js` | 消息卡片渲染（text / reasoning / tool / error） |
| `src/renderer/js/composer.js` | 输入框与发送主流程 |
| `src/renderer/js/main.js` | 启动顺序（boot） |
| `src/shared/constants.js` | 主进程侧常量：IPC 通道名、opencode 路径、超时 |
| `docs/architecture.md` | 本文档 |

## 关键约定

1. **渲染进程不直连 sidecar。** `file://` 源请求 `http://127.0.0.1` 会被 CORS 挡，所以统一走 IPC，主进程用 `fetch` 代发。副作用是渲染层拿不到任意网络能力，边界更干净。

2. **会话必须按 `directory` 过滤。** opencode 的 session 是全局存储的，`GET /session` 会返回所有项目的会话。`App.normPath` 把 `D:\a\b` 和 `D:/a/b` 归一后比较，避免混入别的项目。

3. **模型来自 opencode 的凭证，不在这里配。** sidecar 读 `~/.config/opencode` 与 `~/.local/share/opencode/auth.json`。要加 provider、换 key，去 opencode 那边改，这边自动跟随。

4. **provider ID 以 `opencode` 开头时，引擎会自动带 `x-opencode-session` 等请求头。** OpenCode Go / Zen 网关依赖这个头，缺了返回 400 `MissingSessionID`。所以不要随便给这类 provider 改名。

5. **脚本按顺序用普通 `<script>` 加载，不用 ES module。** `file://` 下 module 会被 CORS 拦。模块之间通过 `App.xxx` 挂在同一命名空间上，加载顺序见 `index.html`。

## 扩展点

| 要做的事 | 落点 |
| --- | --- |
| 流式输出 | 主进程新增一个长期连接（`GET /event` SSE），收到 part 更新后 `webContents.send` 推给渲染层；`messages.js` 里从「整段追加」改成「增量更新卡片」 |
| 权限确认弹窗 | 订阅 `/event` 里的权限请求事件 → 弹窗 → `POST /permission/{id}` 回传，落点同流式 |
| 多项目切换 | `Sidecar` 支持换 cwd 重启（或每个项目起一个 sidecar），`meta.projectDir` 改成可写状态，顶部加项目选择器 |
| 会话重命名 / 删除 | 渲染层调 `PATCH/DELETE /session/{id}`，现有 `App.api.del` 已可用 |
| 打包成 exe | 加 `electron-builder`，`files` 只包 `src/` |
