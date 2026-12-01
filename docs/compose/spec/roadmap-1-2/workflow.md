---
feature: roadmap-1-2-workflow
status: in-progress
updated: 2026-11-29
source: fix/full-review
---

# 1.2 Workflow MVP

> 设计/验收基线：当前实现已接入 AppServices/IPC/UI，但正式 WF 验收与真实引擎验证仍未完成。当前状态见 [../../../roadmap-1.2/progress.md](../../../roadmap-1.2/progress.md)。

## Report

后端、生产入口和页面已集成；默认关闭，真实引擎与正式验收证据仍待补齐。

## [S1] Problem

Workflow 模型、存储和调度文件已存在，但调度器有语法错误、没有测试、未接 AppServices/IPC/UI，不能运行。调度顺序、重试边界和人工重试也未按 WF-01～12 闭环。

## [S2] Design

### S2.1 定义与运行契约

- 单机、单项目、静态 DAG、有界并行、分支合并。
- 定义启动后不可变；运行保存 definitionVersion/hash/snapshot。
- 节点独立 child Task/session；下游只读子会话。
- `inputFrom` 只引用直接依赖；JSON path 仅字段/数组索引；输入上限 64 KiB，超限拒绝。
- 无 outputSchema 时保留 rawResult，output=null；有 schema 时 Ajv 校验并阻止下游。
- launchKey=`runId:nodeId:attempt` 持久化；状态不明进入 `needs_confirmation`。

### S2.2 调度

- 只调度 `readyWorkflowNodes()` 返回的 pending/retrying 节点，不能按定义顺序跳过依赖。
- `maxParallel=2`；启动前预算预占，重试不重复获得全额预算。
- 默认 fail-fast；失败取消活跃节点。
- deadline/取消传播到实际 child Task 请求。
- 瞬时错误才自动重试；权限、输入/输出校验、预算、非幂等副作用错误不自动重试。
- 人工重试只重置失败节点及受影响下游，不重跑成功节点。

### S2.3 恢复与事件

- 重启后 running/recovering 先对账；成功节点不重跑。
- 有 childTaskId 的节点恢复轮询；有 launchKey 无 childTaskId 时人工确认。
- 事件包含 runId/nodeId/seq/type/at/快照；renderer 去重、乱序保护和补拉。
- 项目过滤在主进程执行；跨项目 runId 不可访问。

### S2.4 生产接口

- IPC：`workflows:list/create/update/archive/start/get/cancel/retry/events`。
- preload 与 `agent.d.ts` 同步严格类型；所有 handler 走 `secureHandle` 和字段白名单。
- AppServices 装配 `WorkflowStore`/`WorkflowRunner`，launcher 调用现有 `createTask`，query/cancel 调用任务服务。
- 启动恢复只处理未终止且开关启用的运行；关闭开关时拒绝新启动并取消运行中实例。

### S2.5 UI

- 新增 `WorkflowsPage` 与导航入口。
- 表单式 DAG 编辑：Agent、prompt、直接依赖、重试、超时、输出约束、预算。
- JSON 导入/导出；运行详情展示节点状态、依赖、用量、错误和原始结果。
- 子会话只读；提供失败节点人工重试和整运行取消。
- 不实现拖拽画布、条件表达式、循环、动态节点和工作流嵌套。

## [S3] Out of Scope

- 分布式、跨项目、动态重规划、可视化编程器。
- 可编辑子会话。
- 对第三方副作用 exactly-once。

## Tasks

- [ ] T1: 修复模型/存储/调度器并补纯领域测试 — acceptance: DAG、JSON path、hash、状态机、CAS、eventSeq 测试通过 (covers: S2.1, S2.3)
- [ ] T2: 实现 WF-01～10 调度测试 — acceptance: 并行、屏障、快照、schema、重试、预算、deadline、人工重试、恢复、乱序事件均有测试 (covers: S2.2, S2.3)
- [ ] T3: 接入 AppServices 与启动恢复 — acceptance: 真实 createTask/query/cancel 适配，项目隔离与开关行为通过集成测试 (covers: S2.3, S2.4)
- [ ] T4: 实现 IPC/preload/类型 — acceptance: 十个频道白名单、负向输入和项目越权测试通过 (covers: S2.4)
- [ ] T5: 实现 WorkflowsPage 与只读子会话 — acceptance: 创建/导入/导出/启动/详情/取消/重试可操作，事件补拉不产生旧状态 (covers: S2.5)
- [ ] T6: 完成 WF-11/12 与 UI E2E — acceptance: 项目间不可访问，子会话不可编辑，真实页面流程通过 (covers: S2.3, S2.5)

## Journey log

- 现有 `runner.js` 在修复语法前不可加载；所有“后端已有”结论必须重新用测试证明。
