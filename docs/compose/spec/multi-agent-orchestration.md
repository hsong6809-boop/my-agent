---
feature: multi-agent-orchestration
status: delivered
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 多 Agent 编排与子会话

## Report

**What was built** — subagent 目录、独立子会话创建、委派/取消/重试、children 查询、上下文/记忆/ACL 隔离、父子成本汇总、子会话跳转与子 Agent 管理页；子任务统一经 Scheduler 入队。

**Verification** — `agents-orchestration.test.js` 7 tests PASS；`runtime-scheduler.test.js` 覆盖子任务并发排队；typecheck/lint/test/build/smoke PASS。

## [S1] Problem

当前界面只展示 task/subtask part，主 Agent 列表过滤掉 subagent，也没有查询子会话 children、取消子任务或合并成本。需要让主 Agent 能安全委派、查看和汇总子 Agent 工作。

## [S2] Design

### S2.1 子 Agent 目录

读取 opencode `/agent` 中 `mode=subagent` 的定义，展示名称、描述、模型、工具权限和状态。主 Agent 可选择委派策略：并行、串行或按依赖；子 Agent 默认继承项目权限但使用独立 session 和上下文。

### S2.2 委派与子会话

编排服务为每个委派创建独立任务和 opencode 子 session，记录 `parentSessionId/childSessionId/agentName/prompt/status`。通过 `/session/{id}/children` 拉取真实子会话；无法由引擎创建时，退回主 session 的 task 工具并记录 childSessionID。子任务并发、超时和取消由 TaskRunner 统一管理。

### S2.3 上下文与权限隔离

子 Agent 只接收任务说明、相关 checkpoint 和允许共享的记忆范围；完整父会话历史不默认注入。记忆检索按 `projectId + agentId` 过滤。写操作沿用父任务审批，高风险工具不允许子 Agent 自行提升权限。

### S2.4 结果验证与汇总

每个子任务返回结构化结果、变更文件、验证命令和用量。主 Agent 汇总前检查必填结果与测试状态；失败子任务可重试或跳过。成本、Token、延迟按父子关系聚合，UI 可下钻到子会话。

### S2.5 Renderer

任务卡片显示子 Agent、状态、耗时和成本；点击可打开子会话只读视图。新增“子 Agent”管理页，支持查看定义、委派新任务、取消和重试。会话索引保留 parentID，不再过滤掉所有子会话。

## [S3] Out of Scope

- 不实现跨机器的分布式 Agent。
- 不绕过 opencode 的权限与工具协议。
- 不默认共享完整会话历史，避免上下文污染。

## Tasks

- [x] T1: 扩展会话索引与类型，保留 parentID/childSessionID — acceptance: 子会话可查询且不会混入主会话列表。
- [x] T2: 实现子 Agent 目录与委派策略 — acceptance: 可选择 subagent、并行度和超时，非法配置被拒绝。
- [x] T3: 实现 Orchestrator 与 TaskRunner 集成 — acceptance: 子任务可创建、取消、重试，结果和成本汇总到父任务。
- [x] T4: 实现 children 拉取与子会话只读查看 — acceptance: 点击子任务可加载真实子会话消息与工具输出。
- [x] T5: 实现上下文/记忆/权限隔离 — acceptance: 子 Agent 检索不到未授权项目记忆，高风险操作仍需父任务审批。
- [x] T6: 实现多 Agent UI 与成本聚合 — acceptance: 父子任务树、状态和总成本一致。

## Journey log

None
- 复审发现并修复：`delegate()` 同步等子任务结束，运行中的 run 不出现在列表里也无法取消；现立即返回 `queued` 记录并在后台启动，新增 `waitFor(id)` 供需要同步语义的调用方（UI/MCP 工具）使用。
- 复审发现并修复：orchestrator 发出 `subagent` 事件而 renderer 读 `payload.run`，`TasksPage`/`AgentsPage` 只挂载时加载；现事件统一附带 `run`（`toUiSubagent`），页面订阅 `useRuntime` 实时刷新。
- 复审发现并修复：子 Agent 克隆父预算各自计算，花费不抵扣父级；现 `_childBudget()` 用父自身用量加全部后代用量计算剩余额度，耗尽直接 `BUDGET_EXCEEDED`，`toUiTask` 暴露 `subagentUsage`/`totalUsage`。
