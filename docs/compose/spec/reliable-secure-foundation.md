---
feature: reliable-secure-foundation
status: delivered
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 可靠、安全的 Agent 运行基础

## Report

**What was built** — sidecar Basic Auth、状态机与崩溃重启、请求硬超时/响应上限/幂等重试、SSE 游标重放去重、IPC 端点 allowlist 与 sender 校验、renderer sandbox、结构化日志/指标/预算、原子配置与项目存储。

**Verification** — `npm run typecheck` PASS；`npm run lint` PASS；`npm test` 25 files/161 tests PASS；`npm run build` PASS；Electron 真实启动 smoke PASS。

## [S1] Problem

当前客户端把通用 IPC 直接代理到本地 opencode，sidecar 退出后可能仍被池复用，普通请求没有硬超时，SSE 断线只能全量重同步，权限与请求缺少可审计轨迹。需要先建立可控、可恢复、可观测的运行基础。

## [S2] Design

### S2.1 Sidecar 监督与请求治理

每个 sidecar 维护 `starting/running/stopping/stopped/failed` 状态、代际号和退出原因。池只复用健康实例；崩溃后按指数退避自动重启，重启成功后旧实例代际失效。所有 HTTP 请求都有 `AbortSignal` 硬超时、响应字节上限和结构化错误；仅 GET 与明确幂等的请求自动重试。SSE 使用独立的长连接超时和心跳。

### S2.2 SSE 游标、重放与去重

解析 SSE 的 `id/event/retry/data`，维护每个项目最后成功投递的游标。重连携带 `Last-Event-ID`；服务器不支持时退化为全量 resync。主进程维护有界事件环形缓冲，重连后按游标补投，renderer 按事件 ID 去重。坏 JSON、心跳超时和重连原因写入结构化日志。

### S2.3 IPC 安全边界

保留现有渲染 API 形状，但主进程对引擎路径实施端点 allowlist 与参数 Schema：会话 ID、项目 ID、权限 ID、消息体大小、附件总量、导出内容大小都必须校验。IPC handler 校验 `event.senderFrame` 属于当前主窗口且 URL origin 正确；会话路径必须属于活跃项目。拒绝任意 URL、任意方法和未注册端点。

### S2.4 Sidecar 认证与窗口沙箱

每个 sidecar 启动时生成随机 Basic Auth 密码，通过 `OPENCODE_SERVER_PASSWORD` 注入；HTTP 与 SSE 统一携带 Authorization。Electron renderer 启用 `sandbox: true`，preload 只使用 sandbox 允许的 Electron API，不依赖 Node `require`。导航 URL 使用精确 origin 比较，修复字符串前缀绕过。

### S2.5 结构化日志、指标与预算

日志采用 JSON Lines，字段包含 timestamp、level、requestId、traceId、projectId、sessionId、windowId、event、durationMs、status。提供最近请求、错误率、P95 延迟、重试次数、sidecar 健康和 Token/成本账本。预算服务统一执行单任务/日/月费用与 Token 上限、并发和速率限制；超限请求在发往引擎前阻断。

### S2.6 原子存储与统一配置

`projects.json`、窗口状态、任务、记忆和配置均通过原子写入（临时文件 + rename + 备份）保存。配置集中到 userData 下的版本化 JSON，包含引擎路径/版本、超时、池大小、预算、日志保留、更新源和远程访问设置；启动时校验并迁移。

## [S3] Out of Scope

- 不重写 opencode 的模型推理与工具执行循环。
- 不实现 Windows 代码签名证书、OS 级 sidecar 沙箱或企业 IdP；提供配置与接入点。
- 不把单机产品改造成多租户服务。

## Tasks

- [x] T1: 建立共享错误信封、请求 Schema 和 IPC 端点 allowlist — acceptance: 未注册路径、非法会话 ID、过大 body 和伪造 sender 均被拒绝且有 requestId。
- [x] T2: 重构 Sidecar 状态机、Basic Auth、硬超时、响应上限和健康重启 — acceptance: 注入假 sidecar 退出后，池自动创建新代际实例；GET 可重试，POST 不盲目重试。
- [x] T3: 为 EventStream 增加游标、Last-Event-ID、事件缓冲、去重和心跳 — acceptance: 断线重放不丢事件且 renderer 不重复应用 delta。
- [x] T4: 启用 renderer sandbox 并修复导航 origin 校验 — acceptance: preload 在 sandbox 下工作，非应用 origin 导航被阻断。
- [x] T5: 实现结构化日志、指标和预算/限流服务 — acceptance: 任一请求可查询 trace，超预算任务在引擎调用前返回明确错误。
- [x] T6: 实现原子 JSON 存储与版本化配置 — acceptance: 写入中断后原文件仍可读，旧配置自动迁移。

## Journey log

- 当前仓库已有大量未提交基线改动且无远程分支；为保留现状，Workspace 使用当前检出的 `feature/general-agent-runtime` 分支，不创建会丢失未提交代码的 linked worktree。
- 真实 Electron 烟雾测试发现并修复了 SQLite 父目录缺失、默认 logger 缺 `child`、1.x MCP inline config 形状不兼容；最终 `[smoke] runtime ready` 通过。
- 复审发现并修复：`sessionService.delete` 与 `ProjectManager.request` 未做引擎路径校验，`/session/../../config` 可绕过 IPC 白名单；现统一走 `validateEngineRequest` 并对 sessionId 做 `encodeURIComponent`，补回归测试。
- 复审发现并修复：sidecar 重启失败时 `restartPromise` 既不复位也不 reject，请求会在 `ensureRunning()` 上永久挂起；现增加请求截止时间包装 `#ensureWithinDeadline`、重启次数上限与 `restartExhausted` 终态，`start()` 可清除终态重新拉起。
- 复审发现并修复：远程网关设备令牌明文落盘；现只存 `sha256` 摘要，旧文件自动迁移为哈希，配对响应仅返回一次明文令牌。
- 复审发现并修复：保存设置时不再应用远程访问配置，取消勾选后网关仍在监听；现 `saveSettings` 在带 `remoteAccess` 补丁时应用配置，`configureRemoteAccess` 用 `applyRemote: false` 避免重复启动。
