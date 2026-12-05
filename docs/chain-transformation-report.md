# 链路模块改造报告（基于现状报告）

> 日期：2026-12-02
> 前置：[链路模块现状报告](./chain-status-report.md)
> 目标形态：用户发出一个需求（可具体、可笼统）→ 系统澄清并搭建链路 → 不同角色 agent 在运行时协作（有领导、方案、拆解、执行、验收）→ 串并行执行 → 在可视化链路上纵向观察每一步进度 → 每环节提示词可自定义。

---

## 0. 改造总原则

1. **不推倒重来**：现有 DAG 调度、10 类执行器、版本/测试门槛、画布、时间线是可复用底座。改造是"升级 + 补洞"，不是重写。
2. **先止血，再进化**：P0 可靠性问题不修，任何新能力都会放大不可信感。Phase 0 必须先完成。
3. **运行时协同必须是受限的**：允许"领导节点在运行时拆解任务"，但**不允许任意拓扑生成**。所有动态子计划必须来自预注册角色/子链路白名单、有节点数/轮次/预算上限、全程结构化且可审计。这既是现有架构师的设计边界，也是安全与可复现性的必要约束。
4. **需求 ≠ 一句话命令**：笼统需求必须支持澄清回合；具体需求可跳过。架构师从"一次性生成"升级为"澄清 → 生成 → 解释 → 用户确认"的会话。
5. **证据先于宣称**：真实模型生成成功、Electron 全链路 E2E 未拿到前，不对外宣称完整可用。

---

## 1. 差距矩阵

| 能力 | 现状 | 目标 | 处置 |
|---|---|---|---|
| 需求建链 | 一次性生成，笼统需求直接猜 | 澄清式会话，具体/笼统都支持 | **增强** |
| 角色 | `role` 单字符串，禁止角色模板名 | 一等角色目录（领导/方案/拆解/执行/验收 + 自定义），节点绑定角色与系统提示词 | **重做模型** |
| 运行时协同 | 静态 DAG，架构师离线 | 领导节点在运行时派活、受控拆解、结果汇总 | **新增** |
| 串并行 | 完整 DAG 调度 | 保留，并作为角色协作的底层机制 | **保留强化** |
| 验收 | 离线测试门槛 + 二值 validator | 运行时验收失败触发有界返工闭环 | **增强** |
| 可视化 | 设计画布 + 运行时间线分离 | 同一工作台：画布带实时状态覆盖 + 纵向时间线并排 | **重做交互** |
| 每环节提示词 | 仅 agent 节点、仅设计态 | 角色系统提示词 + 节点任务提示词 + few-shot，设计态可改、运行态可看 | **增强** |
| 进度 | 状态/耗时/日志；Map 有进度条；生成/测试无进度 | `currentAction`/阶段/流式 token 进事件；生成、测试、运行全程逐环节可见 | **新增** |
| 可靠性 | 10 项 P0 | 全部关闭 | **必修** |
| 测试证据 | 全桩、假 bridge、空库 Electron | 真实模型 smoke、链感知 fake sidecar、竞态/权限/恢复 E2E | **补强** |

---

## 2. 目标架构设计

### 2.1 概念模型升级（后端 `models.js` / `chain-types.ts`）

新增一等对象：

```text
ChainRole                   # 角色目录（链路级）
  id, name, archetype       # leader|planner|decomposer|executor|validator|custom
  systemPrompt              # 角色系统提示词，可编辑、可版本化
  responsibilities[], allowedTools[], allowedSkills[], model?
  maxConcurrentTasks

ChainNode.config 扩展
  roleId?                   # 绑定 ChainRole
  taskPrompt                # 节点自己的任务提示词（现有 prompt 改名/兼容）
  fewShot?: Array<{user,assistant}>
  orchestration?: {         # 仅 leader 节点
    maxRounds, maxSubTasks, allowedRoleIds[], allowedChainIds[], reworkPolicy
  }
  acceptance?: {            # 仅 validator 节点
    minScore, reworkTargetNodeId?, maxReworkRounds
  }

ChainDefinition 扩展
  roles: ChainRole[]
  orchestrationBudget: {maxTasks, maxTokens, maxCostUsd, maxDurationMs}
```

内置角色原型（开箱即用，可改）：**指挥 / 方案 / 拆解 / 执行 / 验收**。用户可新增自定义角色。架构师提示词相应更新：不再禁止角色模板名，而是**优先从 `roles` 里选**，并输出角色到节点的绑定。

### 2.2 运行时编排内核（新增 `src/main/chains/orchestrator.js` + `executors/orchestrator.js`）

- **领导节点是一种新执行器**，不是架构师：它在运行中接收任务与上游输出，调用 LLM 输出**结构化子计划**（`{tasks:[{roleId, goal, dependsOn, inputRef}]}`），经 `validateSubPlan` 校验（角色白名单、依赖无环、数量 ≤ maxSubTasks、预算足够）后，交给 Runner 作为**有界子运行**执行，最后汇总。
- **拆解**：planner/decomposer 角色的 LLM 输出同样走结构化校验，不直接改图；子计划可以复用已有 `subchain` 机制（`executors/subchain.js`）但由领导节点动态选择目标，而不是设计时写死。
- **受控边界**：白名单 `allowedRoleIds` / `allowedChainIds`、最大轮次、最大子任务、预算；任何越界都降级为"向用户提问/失败并保留产物"，绝不静默扩权。Loop/Loop 边继续复用现有机制。
- **验收返工**：validator 失败时，若 `maxReworkRounds>0`，把 `issues` 回灌给 `reworkTargetNodeId` 重跑，最多 N 轮，全程写 audit；超出则失败并让用户决定。这把现在"离线修复"变成"运行时有界返工"，但保留离线架构师修复用于改链路定义本身。

### 2.3 需求澄清（改造 `architect.js` / `service.js`）

- `createChain` 增加 `mode: "clarify" | "generate"`：默认先澄清。
- 架构师先输出 `{needClarification:boolean, questions?:string[], assumption?:string}`；有歧义时把问题推给 UI（`chain.architect.question` 事件 + draft 状态 `awaiting_requirement`），用户回答后再生成。
- 具体需求可显式"跳过澄清"直接生成。已有的敏感变更确认、修复预算、会话复用机制保持不变。

### 2.4 事件与进度（后端 → IPC → 前端）

新增轻量事件，避免每次都克隆整个 run：

```text
chain.node.updated   {runId, nodeId, status, currentAction, progress?{current,total}, attempt, iteration, ts}
chain.node.delta     {runId, nodeId, text}       # 可选：Agent 流式文本
chain.architect.progress {draftId, phase, message}
```

- Runner/执行器写 `currentAction` 与 progress（Map 已有日志，可统一成事件字段）；Agent 执行器把 engine 的流式文本转发为 `chain.node.delta`。
- preload 只暴露 `onEvent`，事件经 `runtime.event` 透传；renderer 按 nodeId 合并，不触发整库 reload。
- 事件频率节流（如 100–200ms 聚合），避免当前"每次 persist 都全量 run 快照 + 全量 loadLibrary"的风暴。

### 2.5 统一工作台（前端交互重做）

把现在的 library / design / run 三态改成**一个链路工作台**：

- 顶部：链路名/版本/运行控制（暂停/继续/取消/重试）+ 需求输入。
- 左侧：架构师/需求澄清会话。
- 中间：**同一个画布**，设计态可编辑，运行态节点按事件实时着色/转圈/显示进度条（只读）。
- 右侧：纵向时间线 + 节点检查器（设计态可改提示词，运行态只读可看日志）。
- 测试/固定作为该工作台的阶段页，运行时可一键切回画布看实时状态。
- 保留链路库作为入口，但进入后不再"换一套界面"，而是同一个工作台的不同阶段。

配套修复：`ChainSidebar` 挂载、画布节点实时状态覆盖层、失败节点定位回到画布（`onLocateNode` 传通）、时间线保留重试/循环轮次为独立事件行。

### 2.6 IPC 与状态层硬化

- 22 个 handler 从"抛 Error"改成**返回结构化错误信封** `{ok:false, error:{code,message,details,status,requestId}}`，renderer 按 code 分支（尤其 `CHAIN_RECOVERY_CONFIRMATION_REQUIRED`、`CHAIN_DEFINITION_INVALID`）。
- `projectId` 不再信任调用方，从已认证的会话/项目上下文推导；`listChains` 主进程过滤；`sessionIndex` 带 projectId；删除项目时清理链路。
- `createChain/sendArchitectMessage` 透传 `signal/timeoutMs`，UI 提供取消按钮与超时提示。
- `controlChainRun` 透传 `nodeId`，支持"重试指定失败节点及其下游"。
- `updateDraft` 写入前调用 `validateDefinition`；限制 payload 大小；统一 id 规则。
- 导出/导入改为无损：不再跑 `prepareDefinition` 的布局/测试注入。
- 前端 store：per-draft 写入队列 + generation token；`mergeRun` 按 `updatedAt`/序号拒绝旧快照；用 `libraryVersion` 在 fetch 后判断而不是丢弃在途请求；错误/通知局部化；切换实体时清理选中态。

---

## 3. 分期实施与退出条件

### Phase 0：止血（P0 全关）

**任务**：项目边界与 listChains 过滤；结构化错误信封；草稿写入校验；前端写入队列与 mergeRun 时序；事件节流与 libraryVersion；架构师取消/超时；恢复去重幂等；生成/测试进度事件最小可用版。

**改动文件**：`src/main/ipc.js`、`src/shared/constants.js`、`src/preload/index.js`、`src/main/chains/service.js`、`src/main/chains/store.js`、`src/main/chains/runner.js`、`src/renderer/src/store/chain-store.ts`、`src/renderer/src/store/app-store.ts`、`src/renderer/src/components/chain/{ArchitectPanel,TestPanel,NodeInspector,ChainCanvas}.tsx`。

**退出条件**：
- 跨项目读取/写入用自动化测试证明被拒绝；
- renderer 能按 code 分支处理至少 5 类链路错误；
- 并发 3 个定义写入（inspector/canvas/architect）最终状态一致且无丢失；
- 运行中刷新/加载更多正常返回；
- 恢复流程只写一次审计；
- 架构师请求可取消并显示阶段进度；
- `npm run check` 通过。

### Phase 1：可信证据链

**任务**：链感知 fake sidecar（能返回合法链路定义、按节点发事件）；Electron E2E 覆盖 create→澄清→设计→测试→固定→运行→审批→恢复；补 `approveNode`、权限拒绝、确认恢复、超时取消、双等待节点、自动保存竞态测试；真实模型生成 smoke（有凭证时）与失败降级文案；隔离/删除 21 个原型测试。

**退出条件**：
- 真实 Electron E2E 覆盖完整链路生命周期（不再只是空库读取）；
- 真实模型生成拿到一次成功证据，或明确记录阻断原因与重试入口；
- 关键路径不再有"零调用"函数（approveNode、confirmResume 等）；
- 测试数量与文档一致。

### Phase 2：角色化编排内核

**任务**：`ChainRole`/orchestration config 模型与校验；5 个内置角色；orchestrator 执行器；受控子计划校验；运行时验收返工；架构师提示词与 UI 支持角色绑定；迁移旧草稿（role 缺省 → executor）。

**退出条件**：
- 发一个需求能生成"指挥 + 方案 + 拆解 + 执行 + 验收"的角色化链路，并可在画布看到角色标识；
- 运行时领导节点能产出受控子计划并调度多个执行角色，审计记录完整；
- 越界子计划（非白名单角色/超数量/超预算）被拒绝且不产生副作用；
- validator 失败能触发有界返工或明确失败；
- 旧链路草稿/版本可正常打开运行。

### Phase 3：统一工作台与逐环节提示词

**任务**：合并画布与时间线为单一工作台；实时状态覆盖；`chain.node.updated/delta` 驱动进度与流式输出；提示词编辑器升级（系统提示词 + 任务提示词 + few-shot，设计态可改、运行态只读）；修复所有 P1/P2 前端问题（死界面、FixPanel 跳转、人工抽检门控、权限分类、选中态、重复横幅、计数器）。

**退出条件**：
- 在运行中的画布上能看到每个节点实时状态/进度，同时右侧纵向时间线逐条展开；
- 测试运行和架构师生成也显示逐环节进度，不再只有转圈；
- 任意节点提示词可在设计态编辑并自动保存，运行态可查看实际使用的提示词；
- 重试/循环轮次在时间线上独立可见；失败节点可一键定位回画布。

### Phase 4：发布与对外可用

**任务**：真实模型成功路径稳定化；打包版 Electron + IPC E2E；NSIS 安装/升级/回滚；文档事实源收敛（README/versioning/spec/优化方案一致）；1.2.0 提交、tag、manifest。

**退出条件**：发布门禁全部满足；用户可从安装包完整走通"发需求 → 澄清 → 建链 → 测试 → 固定 → 运行 → 看进度 → 拿成品"。

---

## 4. 粗略工作量与顺序

> 假设 1 名熟悉本代码库的开发者，仅作排期参考，不含真实模型/设备外部依赖等待。

| Phase | 估计 | 依赖 |
|---|---|---|
| Phase 0 止血 | 1–2 周 | 无 |
| Phase 1 证据链 | 1–2 周 | Phase 0 |
| Phase 2 角色化内核 | 3–4 周 | Phase 1 |
| Phase 3 统一工作台 | 2–3 周 | Phase 2 |
| Phase 4 发布 | 1–2 周（受外部 provider/设备影响） | Phase 1–3 |

**关键路径**：Phase 0 的错误信封与写入队列 → Phase 2 的角色模型与执行器 → Phase 3 的工作台合并。Phase 1 可与 Phase 0 后半段并行准备 fake sidecar。

---

## 5. 风险与取舍

1. **动态拓扑 vs 确定性**：完全自由的领导 agent 会破坏校验、预算、可复现与安全边界。本方案只允许"从白名单角色/子链路里选取并组合的受控子计划"，这是能力与安全之间的必要折中；如果用户要的是完全自主的多 agent 社会，需要另立产品，不应塞进现有链路。
2. **运行时返工的副作用**：validator 失败自动重跑上游可能重复调用工具/脚本。必须要求幂等键或限制 reworkTarget 为只读/可重试节点，默认关闭、显式开启。
3. **流式文本成本**：Agent token 流进 renderer 会增加事件量；先做 100–200ms 聚合与可关闭开关，默认只在当前运行页开启。
4. **旧数据迁移**：`schemaVersion` 从 2 升 3，必须保留 v2 读取与迁移回退，禁止覆盖原文件（现有 fail-closed 机制可复用）。
5. **真实模型不可用**：Phase 1/4 可能被外部 provider 阻断；此时应交付"结构可用 + 可重试入口 + 清晰错误"，而不是伪造成功。

---

## 6. 明确不做

- 不在运行时生成任意节点类型或任意脚本（保持 10 类封闭集合，新增只有 orchestrator）。
- 不做跨用户协作、云同步、链路市场。
- 不把架构师变成每次运行的默认总指挥（领导职责交给运行时 orchestrator 节点，用户可关闭）。
- 不在 Phase 0–3 追求大规模 UX 视觉重构之外的功能堆叠；先把"可信、可控、看得见"做实。
- 不把 prototypes 当成事实源；其测试隔离或删除。

---

## 7. 验收样例（贯穿各期）

以用户的一句笼统需求"帮我把一篇长文做成适合短视频的系列脚本并验收质量"为例：

1. 系统先问清：目标平台、时长、集数、风格、验收标准；用户回答（或选"按默认假设"）后生成链路。
2. 生成结果包含：指挥角色（统筹）、方案角色（定结构）、拆解角色（分集）、多个执行角色（并行写各集）、验收角色（质量分 + 返工）。
3. 设计态画布可见角色标识、串并行边、每个节点可编辑的提示词。
4. 点击运行后，画布节点实时变色/进度条，右侧纵向时间线逐条展开；指挥节点显示"正在分配第 2 集"等 `currentAction`。
5. 某集验收不通过 → 有界返工该集，时间线出现"第 2 轮"记录，超限则失败并保留产物。
6. 完成后成品页列出各集产物、来源节点、成本/耗时/重试次数；用户可反馈或沉淀为草稿。
7. 全过程错误可通过 code 精确定位；刷新/恢复不丢状态、不重复副作用。
