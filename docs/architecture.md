# 架构说明

## 一句话

Electron 主进程负责窗口、IPC、项目与 runtime 组合；renderer 是 React 界面；模型推理和工具执行来自外部 `opencode serve` sidecar。Android 客户端通过局域网 HTTPS 与桌面端交互。

## 进程边界

```text
┌──────────────────────┐        typed IPC / events        ┌─────────────────────────┐
│ Renderer (React)     │ ◀──────────────────────────────▶ │ Electron Main           │
│ zustand + 事件投影    │                                  │ AppServices 组合根       │
│ Chain renderer MVP   │                                  │ Task / Workflow / Memory │
└──────────────────────┘                                  │ Tools / Mobile / Browser│
                                                           └───────────┬─────────────┘
                                                                       │ loopback HTTP + SSE
                                                                       ▼
                                                           ┌─────────────────────────┐
                                                           │ opencode serve sidecar   │
                                                           │ 外部进程，不随应用打包    │
                                                           └─────────────────────────┘

Android (Compose) ── HTTPS + SPKI pin ──▶ Desktop Remote/Mobile Gateway
```

关键边界：

- renderer 不直连 sidecar，统一通过 preload 暴露的 `window.agent.*` 和 IPC。
- OpenCode CLI 是外部依赖，默认路径 `D:\OpenCode\opencode-cli.exe`，可用 `OPENCODE_CLI` 覆盖。
- 主进程是信任边界：IPC 白名单、项目隔离、权限、URL/路径校验都在主进程执行。
- 生产 renderer 使用 `app://bundle/index.html`；开发模式使用 Vite 5173。

## 目录与模块

| 目录/文件 | 当前职责 |
| --- | --- |
| `src/main/index.js` | Electron 入口：userData、项目目录、窗口、服务装配、IPC、单实例、退出清理 |
| `src/main/app-services.js` | 生产组合根，直接创建 TaskStore/Runner/Scheduler、Memory、Tools、Skills、Market、Orchestrator、Workflow、Remote/Mobile、Browser |
| `src/main/runtime/runtime-service.js` | 可复用 runtime 封装与测试入口；生产入口不是它 |
| `src/main/project-manager.js` | 项目激活、请求路由、事件流与项目级 sidecar 生命周期 |
| `src/main/sidecar-pool.js`、`sidecar.js` | 每项目 sidecar 池、随机 loopback 端口、Basic Auth、健康探测与请求代理 |
| `src/main/events.js` | SSE `/event` 长连接、解析、超限降级与重连 |
| `src/main/runtime/` | 自主任务状态机、计划、预算、调度、checkpoint、引擎适配 |
| `src/main/workflows/` | 主进程 Workflow MVP：模型、存储、runner；默认关闭 |
| `src/main/memory/` | SQLite/FTS5/sqlite-vec、ACL、来源、embedding |
| `src/main/tools/` | ToolRegistry、MCP、Skills、插件、HTTP connector、技能市场 |
| `src/main/experts/` | 专家/团队存储、运行时 agent 注册、会话绑定、知识检索、使用统计、专家市场 |
| `src/main/agents/` | 子 Agent 委派、子任务/会话、取消/重试与成本 |
| `src/main/startup-coordinator.js` | 11 阶段启动状态机、watchdog、降级与重试 |
| `src/main/browser/` | 内置浏览器控制、工具注册、URL/SSRF 安全策略 |
| `src/main/mobile/` | 手机配对、TLS 证书、mDNS、设备 scope 与移动路由 |
| `src/main/files.js`、`app-protocol.js` | 项目文件读取/导出、`app://` 与 `preview://` 协议 |
| `src/preload/index.js` | contextBridge 白名单 API 与事件订阅 |
| `src/shared/constants.js` | IPC 频道、大小限制、默认 OpenCode 路径；没有共享领域模型 |
| `src/renderer/src/store/` | 会话/引擎事件、runtime 事件投影、inspector 与审批状态 |
| `src/renderer/src/components/` | 聊天、任务、Workflow、Skills、Memory、Agents、设置、右侧面板与启动面板 |
| `prototypes/chain-workspace/` | 未纳入 1.2 核心发行版导航的 Chain 原型；执行契约与生产 CSP 尚未验收 |
| `android/` | Compose 手机客户端，独立 Gradle 工程 |

## 主进程运行时

`AppServices` 是当前生产组合根。它创建并连接：

```text
AppServices
  ├─ ProjectManager → SidecarPool → opencode serve
  ├─ TaskStore / TaskRunner / Scheduler
  ├─ Orchestrator / SubagentStore
  ├─ WorkflowStore / WorkflowRunner（runtime.workflows.enabled=true 时）
  ├─ MemoryStore / EmbeddingService
  ├─ ToolRegistry / McpConfigStore / SkillsStore / PluginStore
  ├─ SkillMarket（默认关闭，启用后使用配置的官方源）
  ├─ StartupCoordinator
  ├─ BrowserController / ToolApprovals
  ├─ RemoteGateway / MobileHub / mDNS / TLS
  └─ UpdateService / DataGovernanceService / ConfigStore
```

不要在生产代码中另建一套绕过 `AppServices` 的 runtime 入口。

## 事件与请求流

### 聊天

1. renderer 通过 IPC 发送消息请求。
2. 主进程代发到当前项目的 sidecar。
3. sidecar 的 SSE 事件经 `EventStream` → `ProjectManager` → IPC → renderer。
4. renderer 的 adapter 将引擎事件投影为消息、工具卡片、待办、diff 和状态。

POST 响应只用于最终校准与错误处理，流式展示依赖 SSE。

### 自主任务

`TaskRunner` 消费持久化计划，按依赖推进步骤；预算、取消、权限和 checkpoint 由主进程维护。任务领域事件通过 `runtime.event` 推送，renderer 按事件序号/更新时间丢弃旧快照。只读步骤使用注入的 `lian-readonly` Agent（通配符拒绝、仅放行 read/glob/grep/list/todowrite、拒绝外部目录）和逐次 `tools` 覆盖，未知工具默认关闭。带验收标准的任务在全部步骤完成后创建独立只读验收会话，逐条覆盖验收标准，并要求每条检查引用本次验收新增的只读工具 `callId`；历史会话、无关工具或模型自述证据不能通过。未通过时可在 `maxReplans` 限制内追加纠正步骤并重新验收，验收与重规划都计入 `maxSteps`，失败且次数用尽时任务进入 failed。

### Workflow

Workflow 是主进程静态 DAG：

- 每个节点创建独立 child Task/session。
- 启动前做 DAG、输入、输出 schema、预算与并行度校验。
- `launchKey = runId:nodeId:attempt` 持久化，用于恢复与幂等边界。
- 成功节点不重跑；状态不明且可能产生副作用的节点进入人工确认。
- 瞬时错误才自动重试；权限、校验、预算和非幂等失败不自动重试。

功能开关 `runtime.workflows.enabled` 默认 `false`。

### Chain

Chain 执行入口已从 1.2 核心发行版主导航移除，`?view=chain` 会回落到聊天。`prototypes/chain-workspace/` 源码和纯运行时测试仍在仓库，但不能视为可发布的产品能力：专项审查确认 renderer 执行器调用契约不一致、节点超时可能卡在 running，Agent 任务 DTO/权限等待和结果字段仍有集成差异，生产 CSP 下 Validator 也未验证。待执行链收敛到单一主进程服务、修复后通过真实打包版 E2E，再重新开放导航。`feat/chain-mode` 的主进程实现尚未合入，不能与 renderer 原型同时作为事实源。

## Renderer 状态

- `app-store`：项目、会话、模型、引擎连接与消息。
- `runtime-adapter`：任务/workflow 领域事件投影与乱序保护。
- `inspector`：右侧任务/文件/浏览器面板状态。
- `approval`：工具审批状态。
- 任务页通过 `decideTask` 处理自主任务权限；可观测性页面展示聚合指标和最近任务。
- 页面组件直接调用 `window.agent.*`，preload 与 `agent.d.ts` 定义契约。

当前 `App` 没有挂载多标签 `TabBar`，不要继续宣称多 tab 界面已实现。`pelican.html` 是独立演示入口，不属于核心 Agent 导航。

## 数据位置

| 数据 | 位置 |
| --- | --- |
| 应用配置 | `userData/config.json` |
| 项目注册表 | `userData/projects.json` |
| 上次项目目录 | `userData/last-project.txt` |
| 自主任务/调度/子 Agent | `userData/runtime/tasks.json`、`schedules.json`、`subagents.json` |
| Workflow | `userData/runtime/workflows-v1.json` |
| 记忆与来源 | `userData/memory/memory.db` |
| embedding 模型 | `userData/models/transformers/` |
| MCP/Skills/插件 | `userData/tools/` |
| 技能市场事务/缓存 | `userData/tools/skill-market/` |
| 手机 TLS 与设备 | `userData/runtime/mobile-tls/` 及配置/设备存储 |
| 日志 | `userData/logs/main.jsonl` |
| 远程访问令牌 | `userData/config.json` 的 `remoteAccess.token`，仅本机存储 |

Windows 默认 userData 为 `%APPDATA%\lian-code`；首次启动会尝试迁移历史 `my-agent` 目录。

## 安全不变量

1. **项目隔离**：API 请求和事件流都绑定 `projectId`；renderer 丢弃不属于当前项目的事件。
2. **会话目录隔离**：OpenCode session 按规范化 `directory` 过滤。
3. **IPC 白名单**：只注册精确频道，校验 sender 和输入字段。
4. **sidecar 隔离**：只监听 loopback，随机端口 + Basic Auth；renderer 无任意网络能力。
5. **文件路径**：项目文件操作限制在项目根内；预览使用一次性 token。
6. **浏览器/webview**：清空 preload、关闭 Node、固定分区、持续拦截危险导航和私网地址。
7. **HTTP 工具**：域名 allowlist、DNS/重定向/私网/云元数据校验。
8. **记忆 ACL**：owner/tenant/project/agent 过滤在 SQL 查询前执行。
9. **手机传输**：LAN 强制 HTTPS，QR/mDNS v2 下发 SPKI 指纹；Android 禁止 HTTP、缺指纹及 HTTP 重定向；外网通过 Tailscale / ZeroTier 等组网访问（二维码携带 `altHost`，手机按网络自动择路），不依赖公网端口映射；新设备默认仅授权当前项目只读，会话写入需用户单独选择；撤销会关闭该设备的 SSE 长连接。
10. **市场信任**：renderer 不能提交任意 URL/公钥；目录先验签再解析，制品校验 SHA-256 与大小。
11. **副作用重试**：引擎不支持幂等键时，不承诺外部 exactly-once。
12. **密钥**：模型凭证由 OpenCode 管理；市场生产私钥不进入仓库。

## 构建与运行

- `npm run dev`：Vite + Electron 开发模式。
- `npm run build`：只构建 renderer，入口为 `index.html` 和 `pelican.html`。
- `npm start`：构建后以生产渲染模式启动未打包 Electron。
- `npm run dist`：检查 + electron-builder + SHA256 清单，输出 `release/`。
- 安装包包含 `src/main`、`src/preload`、`src/shared`、renderer dist 和 `package.json`；不包含 `scripts/` 或 OpenCode CLI。
- Chain 代码虽然位于 `prototypes/`，但被 renderer 静态导入，因此会编译进 dist 并随安装包发布。

## 测试边界

| 测试 | 覆盖 | 不覆盖 |
| --- | --- | --- |
| Vitest | 领域模型、存储、状态机、安全策略、服务装配、fake sidecar | 真实 Electron 窗口与真实 OpenCode |
| Playwright E2E | renderer 页面与 mock `window.agent` | Electron/preload/真实 sidecar |
| Android JVM | 二维码、指纹 pin、安全策略等纯逻辑 | 真机 HTTPS 配对与 SSE |
| fixture eval | 本地假引擎的 Agent 行为 | 真实模型质量与成本 |
| real eval | 真实 OpenCode、SSE、工具调用、session 用量审计 | 当前外部模型仍受地区限制/超时影响，尚无完整成功证据 |

真实 Electron E2E、Android 设备 smoke 和 1.2 发布包验收仍是未完成项，见 [roadmap-1.2/verification.md](roadmap-1.2/verification.md)。
