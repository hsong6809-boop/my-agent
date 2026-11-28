---
feature: autonomous-task-runtime
status: delivered
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 自主任务与持久执行

## Report

**What was built** — 任务/计划/预算/checkpoint 状态机、原子 TaskStore、cron/事件调度、依赖步骤执行与重试、暂停/继续/取消、恢复确认、自动压缩和模型 fallback、任务视图与按 session 并发锁。

**Verification** — runtime 单测覆盖状态转换、依赖、预算停止、恢复、取消、fallback；`npm test` 25 files/161 tests PASS；Agent eval fixture PASS（预期 2/3 成功率）。

## [S1] Problem

当前产品发送一条消息后只等待 opencode 自己的一轮执行，没有独立任务实体、可审计计划、步数/费用/时长预算、崩溃恢复或后台调度。需要在不重写模型循环的前提下，为外部引擎增加可控的任务生命周期。

## [S2] Design

### S2.1 任务与计划模型

任务包含 `id/projectId/title/goal/status/sessionId/plan/budget/checkpoint/trigger/createdAt/updatedAt`。计划步骤包含 `id/title/instructions/dependsOn/status/attempts/result/error`。状态机为 `queued → planning → running ↔ waiting_permission → succeeded | failed | cancelled`，`paused` 用于用户暂停。计划变更保存版本号，不允许静默改写历史。

### S2.2 执行循环

`TaskRunner` 每次选择依赖已满足的步骤，向绑定 opencode session 发送明确指令并等待 `session.idle`。步骤成功后写入结果与 checkpoint；失败按步骤重试策略退避，超过预算进入 `failed`。用户可暂停、继续、取消；取消同时 abort 当前 session。主 Agent 只负责高层步骤，工具级 ReAct 仍由 opencode 执行。

### S2.3 预算、停止条件与上下文

预算覆盖最大步数、最大时长、最大 Token、最大费用、工具并发和子 Agent 并发。运行中从 assistant 消息累计用量，超限即停止新步骤。上下文占用超过 70% 触发自动 summarize，90% 强制压缩；压缩失败则暂停任务。模型请求失败时按配置的 fallback 模型重试，并记录每次路由。

### S2.4 Checkpoint 与恢复

每个步骤边界保存 sessionId、计划版本、已完成结果、累计用量和最后事件游标。应用重启后恢复 `running/queued` 任务：session 仍存在则继续，否则用 checkpoint 摘要创建新 session。外部副作用通过幂等键与补偿记录跟踪，恢复前要求用户确认不可幂等步骤。

### S2.5 调度与触发

后台调度器支持手动、定时（cron）和事件触发。任务队列按项目隔离，遵守全局与单项目并发上限。调度配置持久化；应用关闭时停止接收新任务，并在途任务保存 checkpoint。

### S2.6 Renderer 状态与交互

新增任务视图，展示目标、计划版本、步骤状态、预算消耗、checkpoint、日志和子任务。聊天输入可选择“直接发送”或“创建自主任务”。`sending` 改为按 sessionId 的操作锁，多 tab 可并行；abort 始终指向发起请求的 session。

## [S3] Out of Scope

- 不替代 opencode 的工具调用协议与模型推理。
- 不保证任意第三方 API 的 exactly-once；只提供幂等键、记录与补偿接口。
- 不实现分布式队列；单机后台调度器足够。

## Tasks

- [x] T1: 实现任务/计划/预算/checkpoint 的纯领域模型与状态机 — acceptance: 非法状态转换和循环依赖被拒绝，序列化后可无损恢复。
- [x] T2: 实现原子 TaskStore 与后台 Scheduler — acceptance: 重启后 queued/running 任务恢复，定时任务只触发一次且遵守并发上限。
- [x] T3: 实现 TaskRunner 与 opencode 适配器 — acceptance: 多步骤任务按依赖执行，失败重试、暂停/继续/取消和预算停止均可观测。
- [x] T4: 接入自动上下文压缩与模型 fallback — acceptance: 达到阈值自动 summarize；主模型失败后使用配置 fallback 并记录轨迹。
- [x] T5: 实现任务 IPC、preload 契约和 runtime store — acceptance: renderer 可创建、查询、暂停、继续、取消任务并收到实时领域事件。
- [x] T6: 实现任务视图与按会话并发锁 — acceptance: 两个 tab 可同时运行不同会话，abort 不影响另一个会话。

## Journey log

None
- 复审发现并修复：重复 `permission.asked` 事件会把 `waiting_permission` 再转换一次并抛 `INVALID_TRANSITION`；现该状态下的重复事件只更新 `pendingPermission`，`_onEngineEvent`/`_onUsage` 全部包 try/catch，权限期间预算暂停、恢复时继续计时。
- 复审发现并修复：`models.js` 不允许 `waiting_permission → planning`，规划阶段发生权限会让任务永久卡死；现允许该转换并补单测覆盖重复权限事件。
- 复审发现并修复：每个引擎事件都全量读写 `tasks.json`；现 `TaskStore` 持内存快照、读路径不再读盘，`update(..., { defer: true })` 用于 `budget.updated`/`checkpoint.saved` 合并刷盘（200ms），关闭时强制 flush。
- 复审发现并修复：`scheduler.start()` 停止后不能重启，`planning` 任务不恢复，cron 用陈旧的 `nextRunAt` 推进可能补跑风暴；现 `start()` 可重启、恢复 `queued/planning/running`、cron 以实际触发时间推进，`stop()` 清理队列与挂起 promise。
