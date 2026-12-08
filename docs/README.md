# 文档索引

这个目录只保留三类内容：**当前事实**、**当前设计/架构**、**历史设计基线**。当前交付状态只允许在 `roadmap-1.2/` 中维护，避免多处清单互相打架。

## 当前事实与操作入口

| 文档 | 用途 | 更新时机 |
| --- | --- | --- |
| [../README.md](../README.md) | 项目概览、快速开始、命令、目录与能力 | 用户入口或命令变化时 |
| [versioning.md](versioning.md) | 版本源、分支、标签、产物与发布门禁 | 版本策略或发布状态变化时 |
| [architecture.md](architecture.md) | 当前进程边界、模块职责、数据流与安全不变量 | 架构或关键契约变化时 |
| [roadmap-1.2/README.md](roadmap-1.2/README.md) | 1.2 当前结论与文件导航 | 每个检查点 |
| [roadmap-1.2/progress.md](roadmap-1.2/progress.md) | 1.2 已完成、未完成、下一步 | 每个检查点 |
| [roadmap-1.2/verification.md](roadmap-1.2/verification.md) | 实际执行过的命令、结果与未验证项 | 每次验证后 |
| [../CHANGELOG.md](../CHANGELOG.md) | 对外可理解的版本变化 | 发布或重要里程碑 |

## 历史设计基线

以下文档用于解释“为什么这样设计”，**不能单独证明功能已交付**：

| 文档 | 定位 |
| --- | --- |
| [roadmap.md](roadmap.md) | 1.2 早期完整评审稿，已被实施档案取代 |
| [roadmap-1.2/plan.md](roadmap-1.2/plan.md) | 1.2 可执行方案基线，当前状态看 progress |
| [compose/spec/roadmap-1-2.md](compose/spec/roadmap-1-2.md) | 1.2 Compose 总规格与验收基线 |
| [compose/spec/roadmap-1-2/](compose/spec/roadmap-1-2/) | P0、Workflow、技能市场、启动、发布验证子规格 |
| [compose/spec/chain-workspace.md](compose/spec/chain-workspace.md) | 链路产品与交互设计基线 |
| [compose/spec/production-release.md](compose/spec/production-release.md) | 早期生产化交付快照，安全审计结论已被后续记录取代 |
| [compose/spec/autonomous-task-runtime.md](compose/spec/autonomous-task-runtime.md) | 自主任务 runtime 设计基线 |
| [compose/spec/local-memory-rag.md](compose/spec/local-memory-rag.md) | 本地记忆/RAG 设计基线 |
| [compose/spec/multi-agent-orchestration.md](compose/spec/multi-agent-orchestration.md) | 多 Agent 编排设计基线 |
| [compose/spec/expert-system.md](compose/spec/expert-system.md) | 专家、专家团队与专家市场设计基线 |
| [compose/spec/tool-extension-platform.md](compose/spec/tool-extension-platform.md) | 工具扩展平台设计基线 |
| [compose/spec/reliable-secure-foundation.md](compose/spec/reliable-secure-foundation.md) | 可靠性与安全基础设计基线 |
| [compose/spec/side-panel-preview-browser.md](compose/spec/side-panel-preview-browser.md) | 侧栏、文件预览与内置浏览器设计基线 |

## 目录职责

```text
docs/
  README.md                 文档入口与权威顺序
  architecture.md           当前架构
  versioning.md             当前版本/分支/发布规则
  roadmap.md                历史评审稿
  roadmap-1.2/              1.2 当前实施档案
  compose/spec/             设计与验收基线
```

## 维护规则

1. 当前状态只写一处：`roadmap-1.2/README.md` 给结论，`progress.md` 给任务状态，`verification.md` 给证据。
2. 设计文档可以保留旧问题描述和未勾选任务，但必须在头部注明“设计基线，当前状态见实施档案”。
3. 只有实际执行过的命令才能写进 verification；未执行写 `NOT_RUN`，不能写成通过。
4. 版本号、分支、提交、产物哈希变化时，先更新 `versioning.md`，再同步 README 和 CHANGELOG。
5. 不再用 `docs/plan.md` 这类模糊入口；实施计划统一放 `docs/roadmap-<版本>/plan.md`。
