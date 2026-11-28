---
feature: local-memory-rag
status: delivered
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 本地长期记忆与 RAG

## Report

**What was built** — SQLite/FTS5/可选 sqlite-vec 记忆库、ACL/owner/tenant/project/agent/过期过滤、哈希去重/revision/撤销、来源追踪、本地 Transformers.js embedding utility process 与 lexical 降级、ACL 允许集合内分批向量评分、项目目录和 allowlist URL 索引、记忆管理 UI。

**Verification** — `memory-store.test.js` 10 tests、`memory-embedding.test.js` 15 tests PASS；真实 sqlite-vec 扩展加载与向量路径测试 PASS；typecheck/lint/test/build/smoke PASS。

## [S1] Problem

当前项目没有跨会话记忆、知识源索引或语义检索。需要本地优先、可审计、可删除的记忆系统，不依赖 Python 常驻服务，也不默认把用户数据发到云端。

## [S2] Design

### S2.1 开源基座与部署

采用 `better-sqlite3`（SQLite/FTS5）、`sqlite-vec`（KNN 与 metadata 过滤）和 `Transformers.js`（本地 ONNX embedding）。原生模块运行在 Electron utility process，主进程只通过消息调用；配置 `asarUnpack` 与 Electron ABI 重建。sqlite-vec 不可用时自动降级为 FTS5，embedding 模型不可用时标记为 lexical-only，不阻断应用启动。

### S2.2 记忆模型

`memories` 字段包含 `id/ownerId/tenantId/projectId/agentId/type/content/sourceId/expiresAt/confidence/revision/sensitivity/acl/createdAt/updatedAt`。`sources` 保存 URI、标题、哈希、MIME、大小和来源类型；`chunks` 保存原文、定位和 embedding 模型版本；`relations` 保存实体关系。用户级与项目级记忆通过 scope 隔离，子 Agent 额外按 agentId 过滤。

### S2.3 写入、去重与冲突

写入前解析内容、计算哈希、生成 chunk 与 embedding。相同哈希直接去重；同 scope 同主键的事实按 revision 更新。冲突处理先使用确定性规则（新来源、用户确认、过期时间），可选 LLM 抽取只作为可替换增强步骤。所有写入记录来源和原因，支持撤销 revision。

### S2.4 检索与权限

检索顺序为：强制 ACL/owner/tenant/project/agent/过期过滤 → FTS5 与向量候选 → 融合排序 → 返回原文片段、来源、记忆版本和分数。高风险敏感记忆默认不进入子 Agent 上下文。相似度阈值、topK、混合权重和模型版本可配置。

### S2.5 知识源接入

支持当前项目内的文本/Markdown/代码目录和允许域名 URL。索引使用增量哈希去重，失败可由用户重新触发；URL 抓取遵守超时、大小、DNS/私网阻断和域名 allowlist。PDF/会话批量导入与 robots 策略留作后续扩展。

### S2.6 管理与模型治理

记忆页支持搜索、按 scope 查看、编辑、删除、过期、导出和手动重建索引。设置页显示 embedding 模型、维度、存储位置、远程模型开关和模型权重许可。修改 embedding 模型后必须手动重建索引；`allowRemoteModels=false` 时只使用本地模型。

### S2.7 研究依据

评估于 2026-11-27：MCP memory server 适合作为协议参考但无向量检索；Mem0 Node OSS 可用但默认模型链路和托管依赖更强；Letta/Cognee/Zep 本地部署带来 Python、原生或服务进程复杂度；OpenMemory 已停止维护。最终选择本地 SQLite 组合，证据：<https://github.com/asg017/sqlite-vec>、<https://github.com/huggingface/transformers.js>、<https://github.com/mem0ai/mem0>、<https://github.com/modelcontextprotocol/servers/tree/main/src/memory>。

## [S3] Out of Scope

- 不运行 Python 记忆服务。
- 不默认调用云端 embedding 或 LLM。
- 不实现完整知识图谱推理；关系表用于来源与实体关联。

## Tasks

- [x] T1: 实现 SQLite schema、迁移、FTS5 与原子备份 — acceptance: 记忆和来源可持久化，损坏时备份可恢复。
- [x] T2: 实现 sqlite-vec 与 Transformers.js utility process，含 lexical 降级 — acceptance: 原生模块或模型缺失时应用仍可启动并明确显示降级状态。
- [x] T3: 实现记忆写入、去重、冲突、撤销和 ACL — acceptance: 同哈希不重复，越权 scope 不可写，revision 可回退。
- [x] T4: 实现混合检索与知识源索引 — acceptance: 返回带来源和版本的 topK，增量索引不重复处理未变文件。
- [x] T5: 实现 MCP memory 工具 — acceptance: Agent 可调用 memory_search/memory_write，检索结果受 ACL 与项目范围限制。
- [x] T6: 实现记忆管理 UI 与模型/保留设置 — acceptance: 用户可搜索、编辑、删除、导出和重建索引。

## Journey log

- 调研发现 OpenMemory 已停止维护、Zep Community Edition 已移除；不作为新集成基座。
- sqlite-vec 仍为 pre-v1 且与 Transformers.js 同进程曾有原生加载问题，因此采用 utility process 隔离和 FTS5 降级。
- 复审发现并修复：删除只写 `deleted_at`，`chunks`/`chunks_fts`/`memory_revisions` 仍留底，与“删除/保留期”承诺不符；现新增 `MemoryStore.purge()` 硬删除并级联清理向量、分块、版本和关系，保留期扫描改为循环扫到无过期项。
- 复审发现并修复：FTS 相关度用了 `1/(1+max(0,-rank))`，分数越低反而越高，强匹配被排在后面；现直接使用 `max(0, -rank)` 并补排序单测。
- 复审发现并修复：`_queryEmbedding` 在 `AppServices` 注入 `embedding` 之前会缓存 `null`，向量检索永久失效；现每次读取 `this.embedding ?? this.store.embedding`，并在降级后按 60 秒节流重试，恢复后自动重建索引。
