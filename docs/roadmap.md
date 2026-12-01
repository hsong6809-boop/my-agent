# 1.2 详细实施方案（历史评审稿）

> 历史设计基线：本文保留早期范围和评审思路，不代表当前交付状态。
>
> 当前状态见 [roadmap-1.2/README.md](roadmap-1.2/README.md)、[roadmap-1.2/progress.md](roadmap-1.2/progress.md) 和 [roadmap-1.2/verification.md](roadmap-1.2/verification.md)。
>
> 注意：本文提到的“1.1.0 发布版本”没有对应 Git 标签；1.1.0 只有本地安装演练产物。Android 范围也以后续批准文档为准。

## 1. 版本定位

### 1.1 产品目标

把项目从“具备较多 Agent 功能骨架”推进到“已有能力可组合、可观测、可恢复、可回滚”的产品阶段。

1.2 的成功标准不是功能数量，而是：

- 现有高风险安全问题和正确性问题有可验证的修复证据。
- 用户可以把多个 Agent 固化成一个可重复运行的工作流。
- 工作流的依赖、并行、重试、超时、预算和结果传递形成闭环。
- 外部技能只能从受信任的官方试点源安装，且安装、升级、回滚、卸载可恢复。
- 启动等待展示真实阶段，失败后可以真正重试，而不是只播放动画。
- 关键旅程在真实 Electron/preload/sidecar 链路中通过，而不只是 mock 测试通过。

### 1.2 发布范围

| 优先级 | 工作流 | 1.2 决策 | 发布默认值 |
| --- | --- | --- | --- |
| P0 | 正确性、安全与恢复基线 | 必须完成；未清零则先拆安全修复版 | 开启 |
| P1 | 链路体系 / Workflow MVP | 1.2 旗舰功能 | 功能开关默认关闭，内测通过后开启 |
| P1 | 外部技能市场 | 只做官方源、纯 Markdown 的受控试点 | 功能开关默认关闭 |
| P1 | 真实启动进度 | 随 1.2 发布 | 开启 |
| P2 | 动效提升 | 只做启动、面板和列表的轻量过渡 | 跟随系统 reduced-motion |
| 不做 | 多 Agent 团队群聊 | 仅保留 1.3 预研和边界实验 | 不发布 |

### 1.3 非目标

本版本明确不做：

- 分布式工作流、跨机器调度、动态重规划和可视化编程器。
- 任意第三方技能源、用户自定义 URL/公钥、ZIP/TAR、脚本、npm 依赖和二进制附件。
- 技能自动更新、账号、支付、评论、评分和审核后台。
- 多 Agent 同会话群聊、Agent 之间无限期自主讨论。
- 对任意第三方副作用的 exactly-once 保证。
- 自动下载并安装应用更新。
- 在缺少对应 CI 和设备证据的情况下，把 macOS/Linux/Android 列为新的正式支持承诺。

## 2. 设计原则

1. **正确性先于功能扩张。** P0 未清零，不进入功能冻结。
2. **并行必须隔离会话。** 不在同一个 opencode session 内并发执行多个步骤。
3. **主进程是信任边界。** renderer 不直连 sidecar、不提交下载 URL/公钥/本地路径、不决定签名信任。
4. **默认拒绝。** 新市场技能安装后停用；副作用节点默认不自动重试；新功能默认关闭。
5. **状态可恢复。** 关键状态先持久化再推送；重启后先对账，不盲目重新启动节点。
6. **进度必须真实。** 不用按时间增长的假百分比，不用装饰动画掩盖启动失败。
7. **迁移必须可回退。** 新 schema 尽量新增文件或新增字段，破坏性迁移必须先备份并提供 N-1 兼容验证。
8. **文档绑定证据。** “已交付”必须对应测试、构建或验证清单，不能只更新文字状态。

## 3. 当前基线

以下结论以当前工作树为准；实施前应再次核对，避免把过期报告当成现状。

| 领域 | 已有基础 | 关键缺口 | 主要依据 |
| --- | --- | --- | --- |
| Task Runtime | 状态机、DAG 校验、依赖结果注入、步骤重试、预算、checkpoint | 执行循环固定取 `ready[0]`，仍是串行；空计划可能成功；取消/超时未完全传到底层 | `src/main/runtime/task-runner.js:575-588`、`src/main/runtime/models.js:138-151` |
| 多 Agent | 独立子 Task/session、ACL、上下文隔离、取消和重试入口 | 子结果没有自动回灌父计划；生产创建任务会丢弃部分配置；子预算不是并发预占 | `src/main/agents/orchestrator.js:359-429`、`src/main/app-services.js:428-445` |
| 技能 | 本地 CRUD、版本、启停、执行、SHA-256、路径防护 | 没有来源身份和签名；写入非事务化；停用技能仍可能从生产执行入口绕过 | `src/main/tools/skills-store.js:185-259`、`src/main/app-services.js:749-762` |
| 启动 | 先开窗再启引擎、sidecar 健康探测、SSE 重连 | renderer 只等待聚合 `ready()`；真实包含两次 sidecar 冷启；失败 promise 被缓存，当前“重新连接”不是启动重试 | `src/main/app-services.js:275-326`、`src/renderer/src/store/app-store.ts:200-224` |
| 质量证据 | 单测、renderer E2E、CI、fixture eval、安装包配置 | E2E 全部伪造 bridge；`build` 只构建 renderer；没有生产 AppServices 组装集成测试和真实 Electron E2E | `tests/e2e/runtime-pages.spec.ts:3-107`、`package.json:10-24` |

## 4. 目标架构

```text
Renderer / zustand
        │ typed IPC + 事件投影
        ▼
AppServices
  ├─ StartupCoordinator ───────────────► ProjectManager / SidecarPool
  ├─ WorkflowRunner ──► WorkflowStore
  │        └─► 每个节点独立 child Task + child session
  │               └─► TaskRunner / Orchestrator / Scheduler
  ├─ SkillMarketService ──► SkillStore / 签名目录 / 事务日志
  └─ 现有 Memory / Tools / Remote / Update 服务
```

新增模块建议：

- `src/main/workflows/models.js`：Workflow 定义、运行、节点状态和 DAG 校验。
- `src/main/workflows/store.js`：定义、运行、事件序号和恢复日志持久化。
- `src/main/workflows/runner.js`：就绪集计算、有界并行、依赖屏障、预算预占、取消和恢复。
- `src/main/tools/skill-market.js`：源清单、目录验签、制品下载、安装事务和恢复。
- `src/main/startup-coordinator.js`：启动阶段、attempt、事件快照、watchdog 和失败重试。
- `src/renderer/src/components/WorkflowsPage.tsx`：工作流列表、简单 DAG 编辑和运行详情。
- `src/renderer/src/components/StartupPanel.tsx`：真实启动阶段和错误动作。

## 5. P0：正确性、安全与恢复基线

P0 是 1.2 的前置条件，不属于“有空再做”的优化项。若规模过大，应先发布 1.1.1 安全修复版，再进入 1.2 功能开发。

| 编号 | 必须交付 | 退出条件 |
| --- | --- | --- |
| P0-01 | 修复生产 actor 的 `projectId/agentId` 接线 | UI、IPC、MCP 写入和检索使用完整 actor；双项目隔离、user/project/agent 并集语义有 AppServices 级测试 |
| P0-02 | 修复多行消息校验 | 聊天允许 `\n`、`\r`、`\t`，继续拒绝 NUL 等危险字符；有大小上限和边界回归测试 |
| P0-03 | 修复任务执行语义 | 拒绝空计划；AbortSignal/timeout 传到 sidecar HTTP；统一任务权限回复；等待权限期间不误判超时；任务领域事件完整投影到 renderer |
| P0-04 | 明确幂等和补偿边界 | 主进程使用持久化 launch key 防止重复创建执行；引擎不支持幂等键时不得宣称外部 exactly-once；副作用节点默认 `maxAttempts: 1`；已声明补偿可执行且有状态机 |
| P0-05 | 收紧远程与手机审批 | 手机审批复用统一授权中间件；设备 token 有 project/action/capability scope；所有配对路径统一限速；`allowApprovals=false` 有负向测试 |
| P0-06 | 修复浏览器信任与数据泄露 | 审批身份改为 tool + origin + callId + 参数范围；快照排除密码字段；浏览器访问复用 SSRF/DNS/重定向策略；webview 持续拦截危险导航 |
| P0-07 | 修复 Android 凭据和传输 | 普通 prefs 不保存 token；启用 TLS 和证书校验；关闭全局 cleartext；增加凭据存储、MITM 和审批策略测试 |
| P0-08 | 修复停用技能执行绕过 | `SkillsStore` 与 `AppServices.runSkill()` 使用同一执行门禁；UI、IPC、service 直接调用均返回 `SKILL_DISABLED` |
| P0-09 | 建立生产整链证据 | 新增 AppServices 生产组装集成测试和真实 Electron/preload/fake-sidecar E2E；关键 P0 测试不得静默 skip |

### 5.1 任务执行语义细则

- `createPlan([])` 在用户任务和工作流节点中都必须拒绝。
- `TaskRunner` 的取消信号必须传到实际 HTTP 请求；仅停止等待 `session.idle` 不算取消。
- 权限回复必须走统一入口，并处理 `permission.replied`，避免 Task 永远停在 `waiting_permission`。
- 进入和退出 `waiting_permission` 时重新计算 duration timer。
- renderer 必须处理 `task.*`、`step.*`、`budget.updated` 和终态事件，并按事件序号/更新时间丢弃旧快照。
- 非幂等步骤失败后只能人工重试；自动重试只允许明确的瞬时错误和只读操作。
- 补偿执行需要记录 `pending/running/succeeded/failed`，失败不能伪装成已回滚。

### 5.2 P0 验收证据

每项 P0 至少包含：

1. 正常路径测试。
2. 负向/越权测试。
3. 失败注入或崩溃恢复测试。
4. 生产入口测试，而不是只测底层类。
5. 验证清单中的命令、环境、commit 和结果。

## 6. P1：链路体系 / Workflow MVP

### 6.1 用户故事

用户能够：

1. 把一组 Agent 步骤保存为带版本的静态 DAG。
2. 选择节点 Agent、提示词、直接依赖、重试、超时和输出约束。
3. 启动工作流，看到哪些节点并行、哪些等待依赖。
4. 让上游结构化结果自动进入下游输入。
5. 在节点失败后重试失败节点及其受影响下游，不重跑已成功上游。
6. 查看每个节点的子会话、原始结果、用量和错误。
7. 取消整个工作流，或重启应用后恢复运行状态。

### 6.2 MVP 范围

包含：

- 单机、单项目。
- 静态 DAG，不允许运行时修改定义。
- 有界并行、分支合并、依赖屏障。
- 节点独立 child Task/session。
- 直接依赖结果传递。
- 瞬时错误自动重试，工作流级人工重试。
- 整体 deadline、Token/费用/步数预算和最大并行数。
- 定义版本、运行快照、事件序号和重启对账。
- 表单式 DAG 编辑、JSON 导入/导出、运行详情和只读子会话下钻。

不包含：

- 动态增删节点、条件表达式、循环、可视化拖拽画布。
- 跨项目工作流和分布式执行。
- 工作流内部再调用工作流。
- 自动重规划。
- 把子会话暴露为可编辑会话。

### 6.3 模块改造

| 模块 | 改造内容 |
| --- | --- |
| 新增 `workflows/models.js` | 显式 schema、DAG 校验、状态机、输入引用和输出 schema 校验 |
| 新增 `workflows/store.js` | 使用 `AtomicJsonStore`；增加 schemaVersion、expectedStatus/CAS、eventSeq 和恢复日志 |
| 新增 `workflows/runner.js` | 就绪集、预算预占、并行 launch、依赖屏障、失败收敛、取消和恢复 |
| `agents/orchestrator.js` | 增加节点 launch/retry API；透传 model/context/timeout/acl；记录 workflowRunId/nodeId/attempt/launchKey |
| `runtime/budget-manager.js` 或新增预算管理器 | 父子树预算预占、结算、释放；重试和后代用量计入总额 |
| `app-services.js` | 装配 WorkflowStore/Runner；启动恢复；暴露工作流服务；保留任务创建配置 |
| `shared/constants.js`、`ipc.js`、`preload`、`agent.d.ts` | 增加工作流 IPC 和事件类型，继续使用 `secureHandle` 和严格字段白名单 |
| renderer runtime store | 投影工作流和任务事件；按项目过滤；乱序保护 |
| 新增 `WorkflowsPage.tsx` | 列表、简单 DAG 编辑、启动、详情、取消、重试和只读子会话 |

### 6.4 数据契约

#### WorkflowDefinition

```js
{
  schemaVersion: 1,
  id,
  projectId,
  name,
  description,
  version,
  status: "draft" | "active" | "archived",
  nodes: [{
    id,
    title,
    agentName,
    prompt,
    dependsOn: [],
    inputFrom: [{ stepId, path, alias }],
    retry: { maxAttempts, backoffMs, maxBackoffMs },
    timeoutMs,
    budget: { maxSteps, maxTokens, maxCostUsd },
    idempotencyKey,
    outputSchema
  }],
  budget: {
    maxSteps,
    maxDurationMs,
    maxTokens,
    maxCostUsd,
    maxParallel
  },
  createdAt,
  updatedAt
}
```

约束：

- `id` 使用稳定 slug；显示名修改不改变 ID。
- `inputFrom.stepId` 只能引用直接依赖，避免隐式数据流。
- `inputFrom.path` 只支持点分 JSON 字段和数组索引，不支持表达式、脚本或远程引用。
- 定义启动后不可变；运行保存 `definitionVersion` 和 `definitionHash`。
- 输出 schema 只使用 Ajv 支持的 JSON Schema 子集，不允许远程 `$ref`。
- 无 `outputSchema` 时保留完整 `rawResult`，`output` 为 null；下游仍可获得原始文本，但不得把它误当成已校验的结构化数据。
- 节点输入超过上限时拒绝启动，不静默截断。建议默认上限 64 KiB，M0 冻结。

#### WorkflowRun

```js
{
  schemaVersion: 1,
  id,
  definitionId,
  definitionVersion,
  definitionHash,
  projectId,
  status: "queued" | "running" | "recovering" | "needs_confirmation"
    | "succeeded" | "failed" | "cancelled",
  input,
  deadlineAt,
  budget,
  usage: { steps, totalTokens, costUsd, elapsedMs },
  reservations: [{
    nodeId,
    attempt,
    maxTokens,
    maxCostUsd,
    maxSteps,
    status: "reserved" | "settled" | "released"
  }],
  nodes: [{
    nodeId,
    status: "pending" | "queued" | "running" | "waiting_permission"
      | "retrying" | "needs_confirmation" | "succeeded" | "failed" | "cancelled",
    attempt,
    launchKey,
    childTaskId,
    childSessionId,
    subagentId,
    inputSnapshot,
    inputHash,
    rawResult,
    output,
    validation,
    error,
    usage,
    startedAt,
    finishedAt
  }],
  eventSeq,
  createdAt,
  updatedAt,
  startedAt,
  finishedAt,
  error
}
```

### 6.5 调度与状态机

1. 启动前校验 DAG：拒绝空节点、重复 ID、未知依赖、自依赖、循环依赖、非法输入引用和无效预算。
2. 计算所有直接依赖已成功的 pending 节点。
3. 在启动节点前完成预算预占；预占失败则工作流以 `failed` 终态结束，并记录 `BUDGET_EXCEEDED`。
4. 每个节点创建独立 child Task 和独立 session，`launchKey = workflowRunId:nodeId:attempt` 必须持久化。
5. 节点成功后解析输出；有 `outputSchema` 时必须严格通过，否则节点失败。
6. 下游输入使用持久化的 `inputSnapshot`，包含 `rawResult/output` 和来源标记，不重新读取可能变化的上游状态。
7. 默认 fail-fast：任一节点最终失败后，不再启动新节点，并取消其他活跃节点。
8. 所有节点成功后工作流成功；取消、deadline 或预算终止后进入对应终态。

建议默认值，M0 确认：

- `maxParallel: 2`。
- 只读节点 `maxAttempts: 2`；副作用节点 `maxAttempts: 1`。
- 节点 timeout 10 分钟，工作流 deadline 60 分钟。
- 瞬时错误采用指数退避，单节点退避总时长不超过节点 timeout。

### 6.6 重试与恢复

自动重试只覆盖：

- 网络瞬时失败。
- 明确的 429/5xx。
- 引擎临时不可用。

不自动重试：

- 参数校验、权限拒绝、认证失败。
- 输出 schema 校验失败。
- 非幂等副作用失败或结果不确定。
- 用户取消和整体 deadline。

重启恢复流程：

1. `running` 运行先进入 `recovering`。
2. 已成功节点不重跑，重新校验其输出和哈希。
3. `running` 节点按 `launchKey` 查找 child Task：
   - 仍存在且运行中：重新关联，不重复创建。
   - 已成功：结算并继续。
   - 已失败/取消：按重试策略处理。
   - 状态不明且可能产生副作用：进入 `needs_confirmation`，不得自动重跑。
4. 恢复后重新计算预算、deadline 和可用并发。
5. 人工重试只重跑失败节点及其受影响下游；成功上游保持不动。

### 6.7 预算与副作用

- 节点启动前预占 Token、费用和步数额度；并行节点额度之和不得超过工作流总额。
- 重试使用该节点剩余预占额度，不额外获得一份完整预算。
- 运行中的在途请求可能越过软上限；超限后在下一个可控边界取消，并记录 `budget.overrun`，不得宣称从未超支。
- 费用只有在 provider 返回可靠 cost 时才能硬统计；未知成本必须标记为估算，并以 Token/步数作为主要约束。
- 在引擎或工具层没有真实幂等支持前，工作流不得向用户承诺“失败重试不会重复外部副作用”。

### 6.8 事件与 UI

最小事件集：

```text
workflow.definition.saved
workflow.run.created
workflow.run.started
workflow.node.queued
workflow.node.started
workflow.node.retrying
workflow.node.succeeded
workflow.node.failed
workflow.node.cancelled
workflow.budget.updated
workflow.run.retried
workflow.run.succeeded
workflow.run.failed
workflow.run.cancelled
```

事件要求：

- 每个 WorkflowRun 有单调 `seq`。
- 事件与最新快照在同一原子写入中提交后再推送；至少持久化最近事件，支持重连补拉。
- 事件携带完整 run 或 node 快照，renderer 可自愈。
- 提供 `listEvents(runId, afterSeq)`，重连后补拉。
- renderer 丢弃旧 `seq/updatedAt`，不能依赖 UUID 排序。

UI 要求：

- 第一阶段使用列表和依赖箭头，不引入图形编辑器依赖。
- 运行详情显示节点状态、Agent、耗时、重试次数、预算和错误。
- 子会话只读；不得调用普通 `openSessionIn()` 把 child session 变成可发送消息的项目会话。
- 所有任务和工作流列表按当前 `projectId` 过滤。

### 6.9 Workflow 验收标准

- WF-01：两个无依赖节点实际重叠执行，且各自使用独立 session。
- WF-02：下游不会在直接依赖完成前启动；分支合并等待所有直接依赖。
- WF-03：上游结果快照和哈希可审计，下游输入与快照一致。
- WF-04：输出 schema 失败会阻止下游启动。
- WF-05：瞬时失败按策略重试；权限/校验/非幂等失败不自动重试。
- WF-06：并行节点预算预占不会超过工作流总额；超限停止新 launch 并取消活跃节点。
- WF-07：整体 deadline 和取消会传播到实际引擎请求。
- WF-08：手动重试只影响失败节点及受影响下游。
- WF-09：重启后已成功节点不重复执行；不确定副作用进入人工确认。
- WF-10：工作流事件乱序、重复和断线补拉不会产生错误 UI 状态。
- WF-11：两个项目之间的定义、运行和事件不串数据。
- WF-12：子会话下钻为只读，不能误发消息。

### 6.10 Workflow 测试

新增：

- `tests/unit/workflow-models.test.js`
- `tests/unit/workflow-runner.test.js`
- `tests/unit/app-services-workflow.test.js`
- 扩展 `runtime-adapter.test.ts`、`reliability-ipc.test.js`、`reliability-window-preload.test.js`
- 扩展 `tests/e2e/runtime-pages.spec.ts`
- 新增真实 Electron + fake sidecar 的工作流旅程

## 7. P1：外部技能市场受控试点

### 7.1 试点范围

只支持：

- 一个应用内置、可配置启用的官方 HTTPS 源。
- 签名目录浏览、详情和完整 `SKILL.md` 预览。
- 安装指定版本，安装后默认停用。
- 手动更新、手动回滚、卸载。
- 来源、版本、SHA-256、签名密钥指纹和操作进度展示。
- 主进程下载、校验和写入；renderer 只传 `sourceId/skillId/version/operationId`。

不支持：

- 任意 URL 源、任意公钥导入。
- ZIP/TAR、附件、脚本、依赖和二进制资源。
- 自动更新、账号、支付、评论和评分。
- 新权限类型或远程代码执行。

### 7.2 前置改造

1. 为技能引入稳定 ID；现有名称 ID 迁移时保留 `legacyName`，重命名不再创建新技能。
2. 统一停用技能执行门禁。
3. 外部 Markdown 使用严格解析器，不复用本地技能的宽松 frontmatter 解析。
4. 版本写入、active 文件和 catalog 更新建立事务边界。
5. 技能变更刷新所有运行中的 sidecar，或保证下次激活时重新注入。

### 7.3 信任模型

- 源清单和公钥随应用发布，或通过明确的带外指纹确认。
- 远程目录必须先对原始字节验签，再解析 JSON。
- 建议使用 Node 内置 Ed25519，不新增密码学依赖。
- 目录包含单调 `sequence`，拒绝旧目录回放。
- 制品 SHA-256 和大小必须来自已验证目录。
- 同版本不同哈希直接拒绝。
- 密钥轮换必须显式发布；目录支持撤销 skill/version。
- SHA-256 只证明完整性，不证明发布者身份；UI 必须区分两者。

源清单结构：

```json
{
  "schemaVersion": 1,
  "sources": [{
    "id": "official-pilot",
    "catalogUrl": "<应用内置地址>",
    "catalogSignatureUrl": "<应用内置地址>",
    "trust": {
      "algorithm": "Ed25519",
      "keyId": "<应用内置密钥 ID>",
      "publicKey": "<应用内置公钥>"
    }
  }]
}
```

MVP 不允许 renderer 修改 URL、路径或公钥。

### 7.4 制品格式

试点制品只允许原始 UTF-8 `SKILL.md`：

- 最大 512 KiB，与现有技能上限一致。
- 使用 fatal UTF-8 解码，拒绝非法编码。
- frontmatter 只允许单行 `name`、`description`。
- 拒绝重复字段、未知字段、多行字段、空 body、控制字符和超长内容。
- 目录中的 ID/version 是权威，不信任文件名或 frontmatter 自述版本。
- 验签/验哈希针对原始字节；通过后原样存储，不重新规范化。
- 如后续需要附件，ZIP 安全解压必须作为独立项目重新评审。

### 7.5 目录布局

```text
<userData>/tools/
├── skills/
│   ├── catalog.json
│   └── skills/
│       └── <skill-id>/
│           ├── SKILL.md
│           └── versions/<version>/SKILL.md
└── skill-market/
    ├── sources.json
    ├── catalog-cache/<sourceId>/catalog.json{,.sig}
    ├── downloads/<operationId>.part
    ├── staging/<operationId>/SKILL.md
    ├── cache/<sourceId>/<skillId>/<version>.skill.md
    ├── transactions/<operationId>.json
    └── trash/<operationId>/
```

staging、cache、trash 必须位于引擎技能发现根之外。

### 7.6 安装状态机

```text
queued
  → downloading
  → verifying
  → staging
  → ready_to_commit
  → committing
  → committed
  → refreshing_engine
  → ready
```

- 提交前失败：清理临时文件，旧版本保持可用。
- 提交中断：进入 `recovering`，根据事务日志继续提交或回滚。
- catalog 写入作为提交点；active `SKILL.md` 视为可由 `currentVersion` 重建的派生文件。
- 新安装状态为 `installed_disabled`。
- sidecar 刷新失败是独立错误，可单独重试，不得把已提交安装误报为失败并自动删掉。

事务日志至少包含：

```text
operationId、sourceId、skillId、fromVersion、toVersion、
previousEnabled、artifactSha256、phase、createdAt、error
```

### 7.7 升级、回滚和卸载

升级：

- 只允许更高版本；降级必须走显式回滚。
- 新版本独占写入，不覆盖历史版本。
- 默认保留当前版本和前两个版本，并设置总版本数上限。
- 是否保持启用由用户确认。

回滚：

- 只允许切回已安装、完整且哈希正确的历史版本。
- 不重新下载，不修改历史版本文件。
- 切换 `currentVersion`、重建 active 文件、刷新 sidecar。

卸载：

1. 标记 `uninstalling`。
2. 移除 active 文件。
3. 移动技能目录到 market trash。
4. 从 catalog 删除记录。
5. 刷新所有 sidecar。
6. 清理 cache/staging/transaction。
7. 成功后删除 trash。

### 7.8 安全要求

- 只允许 HTTPS；拒绝内嵌凭证、私网、loopback、云元数据和跨信任域重定向。
- 复用现有 HTTP 安全策略，但新增字节流下载器，限制 `Content-Length`、实际流式字节数、超时、重定向次数和并发。
- 路径只由校验后的 `sourceId/id/version` 生成，不接受远程文件名。
- 覆盖 `../`、绝对路径、盘符、UNC、反斜杠、NUL、ADS、Windows 保留名、大小写冲突、symlink/junction 和 TOCTOU。
- 纯 Markdown 仍可能指示模型调用工具；签名不代表内容安全。
- 安装后默认停用；启用前展示完整内容、来源和风险提示；继续沿用现有工具权限审批。

### 7.9 IPC、UI 与配置

建议 IPC：

```text
tools:skills-market-catalog
tools:skills-market-install
tools:skills-market-operation
tools:skills-rollback
tools:skills-uninstall
```

SkillsPage：

- 增加“本地 / 市场”两个视图。
- 市场卡片显示稳定 ID、来源、版本、密钥指纹、SHA-256 和安装状态。
- 支持完整预览、安装/更新/回滚/卸载和操作进度。
- 市场技能只读；需要修改时提供“创建本地副本”，并移除原来源信任元数据。

配置建议：

```json
{
  "skills": {
    "market": {
      "enabled": false,
      "sourceIds": ["official-pilot"],
      "autoUpdate": false,
      "maxPackageBytes": 524288,
      "maxCatalogBytes": 1048576,
      "cacheMaxBytes": 33554432,
      "trashRetentionDays": 7
    }
  }
}
```

### 7.10 技能市场验收标准

- SM-01：停用技能从 UI、IPC、service 直接调用均被拒绝。
- SM-02：错误签名、错误 key、旧 sequence、sourceId 不匹配均拒绝。
- SM-03：哈希/大小错误、非法 UTF-8、同版本不同哈希均拒绝。
- SM-04：安装后默认停用，启用前可查看完整内容。
- SM-05：提交前失败不破坏当前版本；提交后崩溃可恢复。
- SM-06：更新、回滚、卸载在应用重启和非活跃项目 sidecar 中保持一致。
- SM-07：历史版本不被覆盖，回滚不重新下载。
- SM-08：路径穿越、symlink/junction、ADS、大小写冲突和私网下载均被拒绝。
- SM-09：市场项不能直接覆盖编辑并继续保留来源信任。
- SM-10：安装/更新/回滚/卸载均有持久化操作记录和可重试错误。

### 7.11 技能市场测试

覆盖：

- 签名、完整性、frontmatter、路径和网络攻击面。
- 下载、校验、staging、catalog、active、sidecar refresh 各阶段故障注入。
- 并发安装、启停、卸载和启动恢复。
- 精确版本、更新、回滚、保留策略和彻底删除。
- 真实 opencode `/skill` 可见性与停用不可见性。

## 8. P1：真实启动进度

### 8.1 状态拆分

将当前混合的 `booted` 拆为：

- `mainReady`：主进程基础服务可用。
- `workspaceReady`：当前项目关键 catalog/session 可用。
- `liveConnected`：SSE 实时连接状态。
- `startup`：独立启动 attempt 和阶段状态。

冷启动、热项目切换和 SSE 重连不再共用一句“正在连接引擎…”。

### 8.2 真实阶段

| 阶段 | 完成信号 | 失败策略 |
| --- | --- | --- |
| `local.bootstrap` | 项目注册表、TaskStore、MemoryStore、AppServices 构造完成 | 阻断 |
| `engine.start` | 第一代 sidecar `/provider` 返回 2xx | 阻断 |
| `engine.contract` | 版本和 provider/config/agent/mcp 契约通过 | 阻断 |
| `services.native` | Scheduler 和 loopback MCP 就绪 | 阻断 |
| `engine.rebind` | 注入原生 MCP 后的第二次 sidecar 就绪 | 阻断 |
| `remote.optional` | 未启用则 skipped；启用则 gateway/mDNS 就绪 | 降级，不阻断本地聊天 |
| `workspace.projects` | 项目列表完成 | 阻断 |
| `workspace.catalog` | providers 完成；agents/commands 可独立降级 | providers 阻断，其余降级 |
| `workspace.sessions` | 会话索引完成 | 可降级为空态 + 重试 |
| `workspace.session` | 当前会话关键快照完成 | 消息阻断，todo/diff 可降级 |
| `ready` | 所有关键阶段完成 | 进入主界面 |

必须明确：第一次 sidecar 就绪不等于最终就绪，后面仍有原生 MCP 注入和二次重启。

### 8.3 事件、快照与重试

事件形状：

```js
{
  type: "app.startup",
  properties: {
    attemptId,
    seq,
    projectId,
    phase,
    status: "pending" | "running" | "succeeded" | "failed" | "retrying" | "skipped",
    attempt,
    maxAttempts,
    startedAt,
    deadlineAt,
    error: { code, message, retryable }
  }
}
```

新增：

- `app:startup-status`：renderer 晚订阅或重载后补拉快照。
- `app:startup-retry`：真正的启动重试，不复用 `resync()`。
- 失败重试生成新 `attemptId`，旧 attempt 的迟到结果不得覆盖新状态。
- 手动重试清理 `manager.readyPromise` / `services.readyPromise` 的失败缓存，或提供显式 `retryInit()`。
- 优先从失败阶段恢复；Scheduler/MCP 等已有幂等保护应复用。
- 增加整体 watchdog。建议默认 120 秒，具体值在 M0 冻结。

### 8.4 UI 与动效规范

`StartupPanel` 只包含：

1. 当前阶段标题和真实说明。
2. 已完成、当前、等待、失败阶段列表。
3. 轻量活动指示。
4. 已用时间、attempt 和明确的重试/修复动作。
5. 成功时 120–180ms 淡出，不延迟进入主界面。

约束：

- 不做全屏遮罩、3D/WebGL、持续粒子、背景轮播或整应用骨架屏。
- 不显示按时间增长的假百分比；如使用百分比，只按已完成关键阶段数计算。
- 不每个 sidecar 探针 tick 都更新 React；阶段变化才更新，秒数最多 1Hz。
- 页面隐藏时停止秒数定时器，不新增持续 `requestAnimationFrame`。
- 动效只使用 `opacity/transform`；进度条优先 `scaleX`。
- reduced-motion 下取消 spinner、脉冲、过渡和淡出，保留静态文字与按钮。
- 使用 `role="status"` / `aria-live="polite"`；错误使用 `role="alert"`。
- 沿用现有语义颜色 token；亮/暗主题均满足对比度。
- 本方案只覆盖 React 挂载后的等待，不承诺覆盖 JS bundle 加载前的白屏。

### 8.5 启动验收标准

- ST-01：阶段顺序真实反映两次 sidecar 启动、契约探测和 MCP 校验。
- ST-02：没有阶段事件时百分比不增长。
- ST-03：启动失败显示 `error.code/message/retryable`，不出现 `[object Object]`。
- ST-04：点击重试调用 startup retry，不调用消息重发或 `resync()`。
- ST-05：重复点击只创建一个 attempt；旧 attempt 不覆盖新状态。
- ST-06：SSE 断开只显示重连，不把已可用聊天重新锁死。
- ST-07：agents/commands/todo/diff/remote 失败按策略降级。
- ST-08：整体 watchdog 能终止卡住的阶段。
- ST-09：reduced-motion、亮/暗主题和 1000×640 最小窗口无溢出。
- ST-10：启动 P95 不低于当前基线，阶段事件不造成明显主线程长任务。

### 8.6 启动测试

- 主进程：阶段顺序、失败注入、手动重试、陈旧事件、自动重启和总超时。
- IPC/preload：channel、sender、错误结构、事件去重、快照与推送竞态。
- renderer：deferred startup fixture、逐阶段展示、重试、降级、StrictMode。
- E2E：真实 Electron 启动、失败恢复、最小窗口、reduced-motion。

## 9. P2：轻量动效

动效只服务反馈，不作为 1.2 独立卖点。

| 场景 | 建议范围 | 时长 |
| --- | --- | --- |
| 启动成功 | StartupPanel 淡出，主内容淡入 | 120–180ms |
| 右栏/面板开合 | 沿用现有宽度过渡，不新增阴影动画 | 约 200ms |
| 列表增删 | 新行 opacity + transform；删除立即移除或短淡出 | 120–200ms |
| 任务状态 | 颜色/图标/文字切换，必要时短过渡 | 约 200–300ms |

验收：

- 不动画 `width/height/top/left` 等布局属性。
- 不同时启动超过少量轻量动画。
- 不增加持续 rAF、永久 `will-change` 或大面积 blur。
- 所有状态同时有文字/图标，不仅依赖颜色。
- reduced-motion 下全部退化为即时切换。

## 10. 团队模式：1.3 预研，不进入 1.2 发布

团队模式是五个方向中不确定性最高的一项，依赖 Workflow 的并行、预算、事件和恢复能力，不应与 1.2 同期交付。

预研问题：

- 多 Agent 同会话是否会造成上下文和状态污染？
- 轮次控制、重复观点检测和终止条件如何定义？
- 主持人如何收敛结论，并保留反对意见？
- 并行发言的 Token/费用如何硬约束？
- 子 Agent 能看到彼此输出时，如何避免提示注入和权限扩大？

建议边界实验：

- 最多 3 个 Agent、2 轮讨论。
- 优先每个 Agent 使用独立 session，并共享只读转录；若坚持同会话，必须先解决状态污染。
- 主持人负责点名、去重和最终总结。
- 达到轮次、deadline、预算或重复度阈值必须结束。
- 不赋予 Agent 之间互相调用工具或修改工作流的权限。

晋升 1.3 的条件：

- 相比单 Agent 基线，在固定任务集上有可测量的质量提升。
- 成本、延迟和失败率在可接受范围内。
- 能稳定终止，不出现无限循环。
- 有完整审计轨迹和权限边界。

## 11. 跨版本契约

### 11.1 IPC 契约

所有新 IPC 必须：

- 在 `shared/constants.js` 注册。
- 通过 `secureHandle` 校验 sender/origin。
- 使用严格字段白名单和 schema 校验。
- 同步 preload 与 `agent.d.ts`。
- 返回统一错误信封，错误对象包含 `code/message/retryable`。

工作流建议接口：

```text
workflows:list
workflows:create
workflows:update
workflows:archive
workflows:start
workflows:get
workflows:cancel
workflows:retry
workflows:events
```

renderer 不得传任意 Agent 配置路径、sidecar 地址、签名材料或本地文件路径。

### 11.2 数据迁移

- Workflow 使用独立 `runtime/workflows-v1.json`，避免改动现有 tasks schema。
- Skill catalog 升级为带 `schemaVersion` 的 v2；旧 catalog 先备份，再迁移稳定 ID 和来源字段。
- Skill market 状态放在 `tools/skill-market/`，不被旧版技能扫描。
- 新字段默认值必须让 1.1 可读；无法保证时，降级前必须导出并恢复兼容数据。
- 迁移前备份 `tasks.json`、`projects.json`、`config.json`、skills catalog 和 `memory.db`。
- 禁止在未验证 N-1 兼容的情况下提升 memory schema。

### 11.3 功能开关

建议配置：

```json
{
  "runtime": {
    "workflows": { "enabled": false }
  },
  "skills": {
    "market": { "enabled": false }
  },
  "ui": {
    "startupProgress": { "enabled": true },
    "enhancedMotion": { "enabled": true }
  }
}
```

- Workflow 和市场在稳定版初期默认关闭。
- 启动进度属于低风险修复，验证后默认开启。
- enhancedMotion 必须同时尊重系统 reduced-motion。
- 功能开关关闭后停止接收新启动；运行中的工作流按取消策略处理，市场操作进入可恢复的取消状态。

### 11.4 可观测性

只记录本地诊断，不新增未经同意的远程遥测。

关键指标：

- 启动成功率、启动 P50/P95、各阶段耗时、重试次数。
- Workflow 成功率、节点重试率、budget overrun、deadline 取消、恢复确认次数。
- 重复副作用拦截次数。
- 技能目录验签失败、下载失败、安装/回滚/卸载成功率。
- 关键页面主线程长任务和渲染降级。

每次 CI 生成 verification manifest，包含 commit、OS/Node、命令、结果、测试数、coverage、engine 版本、产物哈希、SBOM 和已知失败。

## 12. 里程碑与依赖

| 里程碑 | 核心交付 | 依赖 | 出口条件 |
| --- | --- | --- | --- |
| M0：基线冻结 | 支持平台、功能开关、默认值、源信任负责人、数据迁移和回滚边界确认；测量 coverage/启动/E2E 基线 | 无 | 所有开放决策有结论；验收可执行 |
| M1：P0 与生产证据 | P0-01～P0-09；AppServices 集成测试；真实 Electron E2E 骨架 | M0 | 无开放 P0；安全评审通过 |
| M2：Workflow 纵切片 | 定义/运行/调度/预算/恢复/事件/UI；WF-01～WF-12 | M1；幂等和取消语义 | 固定工作流 fixture 全部通过；真实进程链可运行 |
| M3A：技能市场试点 | 官方源、签名、事务安装、回滚/卸载、UI；SM-01～SM-10 | M1；P0-08 | 安全负向测试通过；真实 `/skill` 集成通过 |
| M3B：启动与动效 | 真实阶段、快照/重试、降级、StartupPanel、reduced-motion；ST-01～ST-10 | 可与 M2/M3A 并行 | 启动 P95 不回退；失败恢复 E2E 通过 |
| M4：RC 加固 | 安装包、升级/回滚、soak、文档同步、verification manifest | M2 + M3A + M3B | RC 门禁全部通过；无未接受高风险 |
| M5：发布 | canary/内部发布、观察、stable 提升、发布说明 | M4 | 回滚包和 N-1 数据兼容验证完成 |

排期规则：

- P0 未清零，不进入功能冻结。
- M2 与 M3 可以并行，但共享的取消、事件、IPC 和测试基建必须先稳定。
- 若资源不足，优先保 Workflow 和 P0；技能市场试点可以延后，但不能跳过信任与事务边界。
- 不建议在 P0 尚未清零时给出固定发布日期。

## 13. 测试与质量门禁

### 13.1 当前命令

```powershell
npm run typecheck
npm run lint
npm run test:unit
npm run test:e2e
npm run build
npm run eval:agent
npm run scan:secrets
npm audit --omit=dev --audit-level=high
npm run check
```

注意：

- `npm run build` 只构建 renderer。
- `npm run check` 不包含 E2E、audit、secret scan、SBOM 和安装包。
- `npm run dist` 才执行 electron-builder，但当前不包含 E2E。
- 现有 E2E 使用伪造 `window.agent`，不能作为真实整链证据。

### 13.2 PR 必过门禁

建议调整为：

```powershell
npm run lint -- --max-warnings=0
npm run typecheck
npm run test:unit
npm run build
npm run eval:agent
npm run scan:secrets
npm audit --omit=dev --audit-level=high
```

新增脚本：

- `npm run test:integration`：AppServices + 临时 userData + fake sidecar HTTP/SSE。
- `npm run test:electron`：真实 Electron/preload/IPC 关键旅程。
- `npm run verify:release`：产物、签名、SBOM、更新 feed 和 N-1 兼容验证。

### 13.3 Coverage

M0 先测基线，之后执行“只升不降”：

- 全局覆盖率不低于 M0 基线。
- 新增/修改行覆盖率不低于 80%。
- P0 相关模块行覆盖率不低于 85%，分支覆盖率不低于 75%。
- validation、memory scope/AppServices、mobile、browser、approval、skills、task-runner/adapter、workflow 单独报表。
- 原生能力不可用时必须明确断言 degraded，不得静默 `return` 冒充通过。

### 13.4 测试矩阵

| 层级 | 环境 | 必测场景 |
| --- | --- | --- |
| Unit/domain | Node 22 + 真实 SQLite FTS5 | 状态机、DAG、预算、恢复、幂等、补偿、ACL、审批、Skills 版本 |
| AppServices 集成 | 临时 userData + fake sidecar | 生产入口、项目切换、记忆 scope、任务/工作流事件、远程审批 |
| Renderer E2E | Chromium | 页面、错误/重试、响应式、暗色、无障碍 |
| Electron E2E | Windows x64 真实应用 | preload、IPC、sidecar、SQLite、MCP、webview、启动恢复 |
| Agent eval | fixture + 固定版本真实引擎/模型 | 成功率、工具准确率、成本、延迟、安全副作用 |
| Android | JVM/Compose/模拟器 | token、TLS、配对、SSE、审批、消息 |
| Release | Windows x64 NSIS | 安装、升级、卸载、数据保留、N-1 回滚、feed 一致性 |

### 13.5 RC 门禁

- 所有 PR 门禁通过。
- P0、WF、SM、ST 验收全部通过。
- 真实 Electron + fake sidecar E2E 通过。
- 真实 opencode 契约测试通过。
- 固定版本真实模型 eval 与基线比较，无安全违规和显著成功率回退。
- `npm run dist` 生成 Windows x64 NSIS 安装包。
- 安装、升级、卸载、数据保留和回滚 smoke 通过。
- 签名、SHA256、SBOM、provenance、`latest.yml` 和实际文件名一致。
- 文档、迁移说明、已知问题和功能开关默认值同步完成。

## 14. 灰度与回滚

### 14.1 灰度

若已有 canary 分发渠道：

- 内部 0% → 5% → 25% → 100%，每阶段观察 24–48 小时。
- stable feed 在提升前不被覆盖。
- Workflow 和市场通过独立功能开关控制。

若没有 canary 渠道：

- 使用内部构建 → 个人 canary → stable 三阶段，不虚构百分比灰度能力。

立即停止提升的条件：

- 任何安全越权。
- 重复外部副作用。
- 数据损坏或 N-1 无法读取。
- 启动成功率或 P95 明显回退。
- 工作流无法取消或预算失控。

### 14.2 回滚

- 保留 N-1 安装包、blockmap、feed 元数据和 SBOM。
- 回滚 app 前取消活跃 Workflow，并导出运行记录。
- 数据迁移前备份关键文件。
- 新 Workflow 文件必须保证旧版忽略，不影响旧版启动。
- Skill market 回滚通过已安装历史版本完成，不依赖重新下载。
- sidecar 不随应用包发布；回滚 app 时必须同时验证 opencode 兼容矩阵。
- 回滚后验证项目、会话、任务、记忆、技能和远程配对仍可用。

## 15. 风险登记

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| P0 范围过大导致 1.2 无限延期 | 高 | 先拆 1.1.1；P0 未清零不进入功能冻结 |
| 同 session 并行造成消息/状态污染 | 高 | 每个 Workflow 节点独立 child Task/session |
| 重试或恢复重复外部副作用 | 高 | launch key 去重；非幂等节点不自动重试；不确定状态人工确认 |
| 工作流并行放大预算和资源竞争 | 高 | 预算预占、最大并行、deadline、在途超限记录和取消 |
| 技能供应链投毒 | 高 | 内置官方源、目录签名、原始字节哈希、默认停用、完整预览 |
| 纯 Markdown 提示注入 | 高 | 不新增权限；沿用工具审批；输入标记为不可信数据 |
| 安装事务中断导致技能不可用 | 高 | staging、事务日志、提交点、启动对账和 trash 恢复 |
| 数据升级后无法回滚 | 高 | 新增文件/字段、迁移前备份、N-1 兼容验证 |
| 假进度和动画掩盖真实问题 | 中 | 阶段事件必须有真实完成信号；禁止假百分比 |
| Mock E2E 造成虚假安全感 | 高 | AppServices 集成和真实 Electron E2E 作为发布门禁 |
| 文档与代码继续漂移 | 中 | verification manifest；delivered 状态绑定证据 |
| 多平台承诺超过 CI 能力 | 中 | 1.2 建议只正式支持 Windows x64，其余保持 best-effort 直至补齐 CI |

## 16. 待决策项

以下事项必须在 M0 关闭：

1. 官方技能源由谁维护，签名密钥如何保管、轮换和撤销？
2. 1.2 是否只正式支持 Windows x64？若继续承诺 macOS/Linux，对应 CI 和 smoke 谁负责？
3. Workflow 默认 `maxParallel`、节点 timeout、整体 deadline 和输入大小上限取多少？
4. 首批 Workflow 模板和允许使用的 Agent/工具范围是什么？
5. 费用数据不可靠时，预算以 Token/步数还是用户手动额度为准？
6. 手机、浏览器和 Android P0 是否全部进入 1.2，还是先拆 1.1.1？
7. 是否存在 canary 分发渠道？没有时采用哪种内部发布流程？
8. 技能市场试点何时开放，开放给哪些用户，关闭开关的应急入口在哪里？

## 17. Definition of Done

1.2 只有同时满足以下条件才能标记完成：

- [ ] P0-01～P0-09 全部关闭，并有生产入口和负向测试证据。
- [ ] WF-01～WF-12 全部通过。
- [ ] SM-01～SM-10 全部通过。
- [ ] ST-01～ST-10 全部通过。
- [ ] 真实 Electron/preload/fake-sidecar E2E 通过。
- [ ] Windows x64 安装、升级、卸载和 N-1 回滚演练通过。
- [ ] Workflow 和市场功能开关默认值符合安全策略。
- [ ] 数据迁移可回退，关键文件有备份和恢复说明。
- [ ] verification manifest、架构文档、README、发布说明和已知问题同步。
- [ ] 无未接受的高风险项；团队模式未误列入 1.2 交付承诺。

## 附录：原五个候选方向的处置

| 原方向 | 1.2 处置 | 理由 |
| --- | --- | --- |
| 外部技能市场 | 官方源受控试点 | 有本地基础，但必须先补来源信任、事务和执行门禁 |
| 链路体系 | 旗舰功能，完整 MVP | 最能复用现有 Runtime，直接体现多 Agent 组合价值 |
| 团队模式 | 推迟到 1.3 预研 | 不确定性最高，依赖并行、预算、收敛和恢复能力 |
| 动效提升 | 轻量反馈，不独立扩范围 | 价值真实但优先级低于正确性和工作流 |
| 启动过渡动画 | 升级为真实启动进度 + 轻量动效 | 当前等待缺少阶段、错误和真正重试，不能只做装饰 |
