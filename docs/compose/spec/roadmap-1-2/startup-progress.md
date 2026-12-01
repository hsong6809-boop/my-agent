---
feature: roadmap-1-2-startup-progress
status: in-progress
updated: 2026-11-29
source: fix/full-review
---

# 1.2 真实启动进度

> 设计/验收基线：协调器、IPC 和 StartupPanel 已接入，真实引擎下的 ST 验收仍未完成。当前状态见 [../../../roadmap-1.2/progress.md](../../../roadmap-1.2/progress.md)。

## Report

实现已集成；真实 sidecar/MCP 启动、重试和响应式验收证据仍待补齐。

## [S1] Problem

renderer 只等待聚合 `ready()`，失败 promise 被缓存，重新连接仍调用同一失败结果；冷启动、项目切换和 SSE 重连共用一句提示，用户无法判断卡在哪一步，也没有真正重试。

## [S2] Design

### S2.1 状态拆分

- `mainReady`：主进程基础服务可用。
- `workspaceReady`：当前项目 catalog/session 可用。
- `liveConnected`：SSE 连接状态。
- `startup`：独立 attempt/phase 状态机。
- 四者不互相覆盖；SSE 断开不锁死已可用聊天。

### S2.2 阶段

按顺序实现：`local.bootstrap`、`engine.start`、`engine.contract`、`services.native`、`engine.rebind`、`remote.optional`、`workspace.projects`、`workspace.catalog`、`workspace.sessions`、`workspace.session`、`ready`。

- 每阶段有真实完成信号；agents/commands/sessions 可按明确策略降级。
- `remote.optional` 未启用为 skipped，不阻断。
- watchdog 默认 120 秒，超时终止当前 attempt 并暴露错误。

### S2.3 事件与重试

- `app.startup` 事件包含 `attemptId/seq/projectId/phase/status/error`。
- `app:startup-status` 返回当前快照。
- `app:startup-retry` 创建新 attempt 并从失败阶段恢复，不调用 resync。
- 新 attempt ID 生成后，旧 attempt 事件全部丢弃。
- 重复点击重试只创建一个 attempt；`readyPromise` 失败不复用。

### S2.4 UI 与动效

- 新增 StartupPanel，只替换主内容区，不做全屏遮罩。
- 显示阶段、说明、已用时间、attempt、错误 code/message/retryable 和动作。
- 不显示假百分比；如显示，只按已完成关键阶段计算。
- 阶段变化更新 React，秒数最多 1Hz。
- 仅动画 opacity/transform，进度条使用 scaleX；成功淡出 120–180ms。
- reduced-motion 取消循环动画和过渡；亮暗主题与最小窗口无溢出。

## [S3] Out of Scope

- 全屏启动动画、虚假进度、自动下载更新。
- 把 SSE 重连当完整启动重试。

## Tasks

- [ ] T1: 实现 StartupCoordinator 与阶段测试 — acceptance: 每阶段完成信号、降级、watchdog 和失败恢复可测试 (covers: S2.2)
- [ ] T2: 接入 AppServices/IPC/preload/类型 — acceptance: status/retry 契约、attempt 隔离和重复点击测试通过 (covers: S2.1, S2.3)
- [ ] T3: 拆分 renderer 状态并实现 StartupPanel — acceptance: 四状态独立，重试不调用 resync，错误与动作可见 (covers: S2.1, S2.3, S2.4)
- [ ] T4: 补轻量动效与 reduced-motion — acceptance: 只动画允许属性，reduced-motion 下无循环动画 (covers: S2.4)
- [ ] T5: 完成 ST-01～10 — acceptance: 真实两阶段 sidecar/MCP、无假进度、重试、降级、watchdog、响应式与性能证据齐全 (covers: S2.2, S2.3, S2.4)

## Journey log

- 仓库已有全局 reduced-motion 基础规则，但缺 StartupPanel 和启动状态拆分；不能把“已有规则”写成“启动动效已完成”。
