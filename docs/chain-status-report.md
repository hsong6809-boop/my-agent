# 链路模块现状报告（全面代码审查）

> 审查日期：2026-12-02
> 审查对象：工作树 `feat/chain-merge`，版本 `1.2.0`（HEAD 仍为 1.1.0，大量未提交改动）
> 审查范围：`src/main/chains/**`、`src/renderer/src/components/chain/**`、`src/renderer/src/store/chain-store.ts`、`src/shared/constants.js`、`src/main/ipc.js`、`src/preload/index.js`、`src/main/chains/service.js`、`src/main/chains/store.js`、相关 E2E 与单测、四份设计/路线文档
> 方法：静态代码审查（5 条并行审查线）+ 本地实际执行 `npm run check`
> 说明：用户澄清"一句话"是口语化表达，指**用户发出的一个需求**（可具体可笼统），不是字面的一句话。本报告统一用"需求"表述。

---

## 0. 结论摘要

链路模块是一个**工程完成度较高、但产品形态与目标存在本质错位**的静态 DAG 能力沉淀系统。

- **已经做成**：需求 → 架构师生成结构化链路 → 设计/测试/固定 → 固定版本运行 → 纵向时间线看进度；10 类节点、真 DAG 串并行、条件/Loop/Map、人工等待、版本与测试门槛、导入导出审计；`npm run check` 全绿。
- **没有做成**：你设想的"运行时由领导 agent 宏观支配、布置方案、拆解方案，多个不同角色 agent 协作，验收闭环"这套**角色化运行时协同**。当前架构师只在设计态工作，运行时是**静态图**，提示词明确写着"不得在运行时生成新拓扑"。
- **最需要警惕的不是功能缺失，而是可靠性**：发现 10 项 P0 级缺陷，集中在项目边界、错误传播、并发写入、事件风暴、取消/超时、恢复幂等和进度可观测性上；这些会直接破坏"日常可依赖"的使用体验。
- **最薄弱的证据**：真实模型端到端生成没有成功证据（本机 `fetch failed`），真实 Electron 测试里链路只测了"空库读取"，架构师/恢复/权限链路测试几乎全是 stub。

一句话评价：**外壳和骨架都在，控制系统有硬伤，灵魂（运行时角色协同）还没写。**

---

## 1. 证据等级与验证事实

| 等级 | 证据 | 本次结果 |
|---|---|---|
| A 实际执行 | `npm run check`（typecheck + lint + vitest + vite build） | **通过**：typecheck 无错误、eslint 无错误、**51 个测试文件 / 555 项单测全部通过**、生产构建成功 |
| B 单测（stub 驱动） | `tests/unit/chain-*.test.js` 9 个文件 | 覆盖领域模型、校验、10 类执行器、DAG 调度、测试门槛、修复预算；但引擎/runner/store 几乎都是 fake |
| C Renderer E2E（假 bridge） | `tests/e2e/chain-workspace.spec.ts` 7 场景 | 只验证 UI 接线与调用参数，结果全部由完整假 `window.agent` 预置 |
| D 真实 Electron + IPC（fake sidecar） | `tests/e2e-electron/ui-flows.spec.ts` | 链路只测"打开链路页 + `listChains()` 返回空数组"，未覆盖建链/生成/运行/修复 |
| E 空白 | 真实模型生成 | 文档明确记录 `fetch failed`，无成功证据；无测试触及真实模型 |
| 已知警告 | 构建产物 chunk >500 kB；主 chunk 约 1.1 MB | 非链路功能回归，但影响加载性能 |

文档内部不一致：`docs/versioning.md` 仍称当前分支为 `fix/full-review`、并说"Chain 两套实现必须取舍"，实际已在 `feat/chain-merge` 合入并删除 prototypes 生产依赖；优化方案里的测试数量（如 chain-service "18 项"）已陈旧（实际 19）；21 个 `chain-mode.test.js` 测的是 `prototypes/`，用的是和生产不同的契约（`equals` vs `op`、`dependency` vs `depends`），不应计入生产覆盖。

---

## 2. 架构与代码地图

### 2.1 后端（`src/main/chains/`）

| 模块 | 职责 | 关键事实 |
|---|---|---|
| `models.js` | 领域模型与默认 | 10 类节点：agent/script/processor/tool/retrieval/map/input/human/subchain/validator；边类型仅 depends/condition/loop；`maxParallel` 默认 4、范围 1–16 |
| `architect.js` | 需求→链路定义的 LLM 架构师 | 输入只需 `requirement` 字符串；提示词含节点 config 规格、边语义、权限白名单、few-shot；输出解析 + 修复层；建议 3–10 节点，`config.agent` 默认留空；明确禁止运行时生成新拓扑 |
| `repair.js` | 架构师输出安全降级 | 丢弃未知权限、归一条件、移除普通环/非法 Loop、补入口出口；只降级不生成 |
| `validation.js` | 定义校验 | 结构/Schema(Ajv)/节点 ID/类型/权限/依赖/环/Loop/Map 上限；深度较好，但 draft 写入路径不调用 |
| `runner.js` | DAG 调度 | 就绪集批量并发；fan-in 按上游 node id 组对象；条件边、Loop 重置、`maxParallel` 上限、重试/超时/预算；fail-fast；恢复需显式确认 |
| `executors/*.js` | 10 类执行器 | 统一 `execute(node, input, context, signal)`；Agent 用独立 engine session；Map 有真实进度日志 |
| `service.js` | 业务门面 + 22 个 IPC 方法 | 草稿/版本/运行生命周期、架构师会话、测试编排、事件发射、审计、导入导出 |
| `store.js` | JSON 持久化 | 单文件 `%APPDATA%/lian-code/runtime/chains-v2.json`，原子写 + `.bak.1`，`schemaVersion:2`，fail-closed |
| `test-service.js` | 四层验收 | 结构/契约/真实试跑/标准用例；重复运行按通过率；修复预算；固定门槛 |

### 2.2 前端（`src/renderer/src/components/chain/` + store）

| 模块 | 职责 | 关键事实 |
|---|---|---|
| `ChainModePage.tsx` | 一级视图切换 | library / design / run / runs 四个视图；全局 error/notice 横幅（重复渲染） |
| `ChainLibraryView.tsx` | 链路库 | 固定资产/草稿分区、能力卡、版本、导入导出、归档删除、搜索筛选 |
| `ChainCapabilityCard.tsx` | 固定链路使用入口 | 能力摘要 + 自然语言输入 → `startChainRun` |
| `DesignWorkspace.tsx` | 三阶段工作台 | 设计/测试/固定；三栏（架构师 300 / 画布弹性 / 检查器 320），<1536px 检查器变抽屉 |
| `ChainCanvas.tsx` | 自研图编辑器 | 绝对定位 div + SVG 贝塞尔边；拖拽连线、缩放平移、小地图、图/列表双视图、撤销重做；无自动布局 |
| `NodeInspector.tsx` | 节点检查器 | Agent 有角色/提示词 textarea；400ms 防抖自动保存 + 本地保存队列；其他类型编辑各自规则 |
| `ArchitectPanel.tsx` | 架构师对话 | 生成/修改/敏感变更确认；仅设计阶段渲染 |
| `TestPanel.tsx` | 测试与报告 | 四层门槛、人工抽检、失败直达架构师修复；执行中只有转圈文案，无逐节点进度 |
| `FixPanel.tsx` | 固定确认 | 最严格的门槛：报告通过 + 四门 + 人工抽检 + 无待确认变更 + 风险勾选 + 二次弹窗 |
| `RunWorkspace.tsx` / `RunTimeline.tsx` / `NodeRunCard.tsx` | 纵向运行工作区 | 按依赖分层的时间线；并行节点同层横向；状态/耗时/尝试/Token/日志/人工表单；Map 有真实进度条 |
| `ArtifactPanel.tsx` | 成品与反馈 | 产物复制/下载/打开（安全 IPC）、反馈、沉淀为草稿 |
| `chain-store.ts` | zustand 状态 | 22 个 IPC 封装、library/runs/drafts 合并、事件处理、请求序号（仅 loadLibrary） |

### 2.3 IPC 与事件链

- **22 个 `chains:*` 通道**（`src/shared/constants.js:80-101`，preload 硬编码镜像 `src/preload/index.js:83-104`），全部走 `secureHandle` 的 origin 信任校验。
- **事件链**：runner 每次 `_persist` → `chain.run.updated`（含完整 run 快照）→ `service.emitEntity` 加 projectId → `AppServices.emit` 包成 `runtime.event` → `webContents.send(IPC.EVENT)` → `app-store.ts` 按 projectId 过滤 → `chain-store.handleEvent` 合并到 `library.runs` → 时间线重渲染。
- **缺陷**：所有 channel 用 `rejectErrors:true` 抛 Error，Electron 只透传 message，`code/status/details` 全丢；`chain.run.updated` 在同一动作里重复发射（runner + service），renderer 合并幂等但事件量翻倍。

### 2.4 持久化格式

`chains-v2.json` 单文档：`{ schemaVersion:2, assets, drafts, versions, runs, audit }`。每次 `_commit` 克隆→变更→断言→JSON 写临时文件→备份 `.bak.1`→rename。导出格式 `{format:"lian.chain", schemaVersion:1, asset, drafts, versions}`，不含 runs/audit。

---

## 3. 需求逐项对照（用户视角）

| 用户诉求 | 现状 | 证据与边界 |
|---|---|---|
| 发一个需求（具体或笼统）建链 | ✅ 基本具备 | `createChain` 只需 requirement；但笼统需求**没有澄清回合**，直接一次性生成；生成不可取消、无进度 |
| 多个不同角色 agent 协作 | ⚠️ 用多节点表达 | 每 Agent 节点独立 prompt/skill/model；`role` 只是一个字符串；无角色库、无角色层级；架构师提示词明确禁止发明角色模板名 |
| 并行 + 串行 | ✅ 强项 | 真 DAG：`depends/dependsOn` 串行、就绪集并发（1–16）、条件边、Loop、Map 扇出；测试覆盖较好 |
| 领导宏观支配 | ❌ 不存在 | 无 leader/orchestrator/coordinator 节点类型；架构师是离线设计态，不在运行图中 |
| 布置方案 / 拆解方案 | ❌ 不存在于运行时 | 拆解只在架构师生成时发生，产出静态图；提示词禁止运行时生成拓扑；Map 子流程也必须静态 |
| 验收 | ⚠️ 半具备 | validator 节点 + 四层测试门槛 + 通过率/质量分；二值判定，运行中失败不自动返工；普通 use 运行不强制 minQualityScore |
| 链路可视化 | ✅ 具备 | 自研画布：拖拽/缩放/小地图/条件循环边/图列表双视图；仅设计阶段显示，运行阶段无画布 |
| 每环节自定义提示词 | ⚠️ 部分 | 仅 agent 节点有 prompt 字段，且仅设计阶段可编辑；Web 端并发写可能丢失编辑 |
| 纵向工作区看每环节进度 | ⚠️ 部分 | RunWorkspace 纵向时间线状态实时更新；但**生成/测试期间无进度**，画布与进度不能同屏；重试/循环轮次被合并成一张卡 |

---

## 4. 问题清单（按严重度）

### P0 — 阻断信任或核心体验（必须优先修）

| # | 问题 | 证据 |
|---|---|---|
| 1 | **跨项目链路泄露与越权**：`listChains` 无任何项目过滤；`createChain`/`updateDraft` 接受任意 `projectId`，可借 `manager.request({projectId})` 读别的项目会话；`sessionIndex` 全局导致别的会话权限事件能改当前运行；删除项目不清理链路 | `store.js:195-201`、`service.js:404-441,464,582,140,845-855`、`app-services.js:576-591` |
| 2 | **错误码/details 跨 IPC 全丢**：22 个链路 handler 全用抛 Error，Electron 只保留 message；UI 无法区分"需恢复确认""定义非法""未找到"，只能匹配中文文案 | `ipc.js:108-112,238`、`chain-store.ts:100,150`；团队在 `app-services.js:1168` 对 Workflow 已有规避写法 |
| 3 | **草稿定义写入不校验**：`updateDraft` 只做 normalize + shape 断言，坏节点/未知权限/环可写入并保存，到测试/运行才失败 | `service.js:584`、`store.js:288-289` |
| 4 | **定义写入无版本/队列保护**：`updateDefinition` 乐观更新 + 后到响应覆盖 + 失败回滚用旧快照；inspector(400ms 防抖)、canvas、palette、架构师、事件改稿无统一队列，正常编辑即可丢节点/边/提示词 | `chain-store.ts:223-235`、`NodeInspector.tsx:325-359`、`ChainCanvas.tsx:301-314`、`NodePalette.tsx:201-219` |
| 5 | **运行期间 library 加载被事件流饿死**：每个 `chain.*` 事件都 `libraryLoadSequence += 1` 并丢弃在途 load；运行中节点更新频繁，刷新/加载更多永远拿不到结果 | `chain-store.ts:456-459,148-151,156-159` |
| 6 | **RPC 响应覆盖实时 run**：`controlRun/respondRun` 把返回快照无时序判断地合并，晚到的 `chain.run.updated` 可被旧响应盖掉，界面退回 `waiting_input` 并重新出现审批表单，诱发重复提交 | `chain-store.ts:370-388,102-105`、`service.js:987,1016` |
| 7 | **架构师生成不可取消/无超时**：后端支持 `signal/timeoutMs`，IPC 和 preload 都不透传；LLM 挂起时前端 invoke 永久 pending，只有转圈 | `service.js:503-504,618-619`、`ipc.js:469-487`、`preload/index.js:205,208` |
| 8 | **启动恢复执行三次**：runner 构造、service 构造、AppServices ready 各恢复一次；第二次会重复处理 APP_RESTART blocked，重复审计并覆盖 `resumeStatus` | `runner.js:174,177-194`、`service.js:187`、`app-services.js:394`、`service.js:1110` |
| 9 | **生成/测试期间没有逐环节进度**：架构师只有 spinner，TestPanel 只有"不显示估算进度"文案；用户无法在需求提交后看到链路如何被搭起来 | `ArchitectPanel.tsx:291-296`、`TestPanel.tsx:249-254` |
| 10 | **真实模型端到端未验证**：无测试走真实模型，文档标注 `fetch failed`；核心卖点"发需求即建链"缺最终证据 | 优化方案/规格文档，`fake-sidecar.js:12` |

### P1 — 主闭环受损

- **导出/导入非无损**：导出会重新布局、改写边、注入冒烟测试（`service.js:237-311,1069,1082`）。
- **UI 重试无法指定节点**：`nodeId` 从 preload 到 IPC 到 service 一路未传，只能重试第一个失败节点（`preload/index.js:216-220`、`ipc.js:523-529`）。
- **`ChainSidebar` 从未挂载**、`chain:open-asset` 无派发者：链路模式内没有持久草稿/运行切换器（`ChainSidebar.tsx` 全仓仅自身引用）。
- **FixPanel 可卡死**：有待确认敏感变更时阻止固定，但宽屏架构师面板只在设计阶段渲染，面板内无跳转入口（`FixPanel.tsx:140,218`、`DesignWorkspace.tsx:234`）。
- **人工抽检按钮可能不可用**：UI 按归一化后的 `requiresHumanReview` 显示，后端按原始 `testCase.requiresHumanReview` 放行，可能只报错（`TestPanel.tsx:667-669`、`service.js:762`）。
- **权限误分类**：工具节点默认 `requireApproval:true` 被 UI 当成权限审批，但 `waiting_input` 走普通响应分支（`HumanResponseForm.tsx:97-101`、`NodePalette.tsx:85`）。
- **`createChain` 非字符串 name 抛 500**（`service.js:460`）；**权限响应 "always" 被折叠成 "once"**（`service.js:1007-1010`）；**导入 id 冲突报 500 而非 409**（`store.js:547`）。
- **备份恢复在主文件缺失时不 try/catch**，坏 `.bak.1` 抛原始 SyntaxError（`store.js:137-143`）；**saveDraft 两次 commit 非原子**（`service.js:334-339`）。

### P2 — 一致性与体验

- 全局 error/notice 在 4 个组件重复渲染，且 error 跨视图残留（`ChainModePage.tsx:23-37` 等）。
- `selectedNodeId`/`stage` 在视图切换时不清，运行页可能显示原始 node id 或选中错误节点（`chain-store.ts:136,194,245,359,405`）。
- `mergeRun` 不更新 `runTotal`/`metrics`，运行列表可能出现"已加载 > 共 N"（`chain-store.ts:102-105`、`RunListView.tsx:200-204`）。
- TestPanel 的用例勾选/输入 JSON 会因无关 `chain.draft.updated` 触发的数组 identity 变化被重置（`TestPanel.tsx:111-121`）。
- VersionPanel 的 diff 选择因 versions 数组替换被清空（`VersionPanel.tsx:166-171`）。
- 能力卡只能跑默认版本，跑旧版必须先设为默认（`ChainCapabilityCard.tsx:165-167`）。
- 阶段 tab 全部常亮，未测试也能点"固定"再被拦（`DesignWorkspace.tsx:209-222`）。
- 构建 chunk 警告（主 chunk 约 1.1 MB）。

---

## 5. 测试覆盖的真实成色

- **扎实但全桩**：架构师 24 项全是 `vi.fn`；runner 15 项共用 1 个 stub executor；test-service 13 项 runner 全桩；service 19 项用手写 FakeStore/FakeEngine。
- **零覆盖的关键路径**：`approveNode`（`runner.js:438-465`）零调用；权限拒绝经 runner 的终止路径零调用；确认后恢复真正重跑零覆盖；测试等待超时取消把 `cancel` 和 `waitForRun` 都 mock 掉；两个同时等待的节点零覆盖；自动保存竞态零覆盖；键盘操作/拖拽连线/节点编辑 E2E 零覆盖。
- **原型测试误导**：`chain-mode.test.js` 21 项测 `prototypes/`，契约与生产不同，不能作为生产证据。
- **E2E 信任边界**：renderer 7/7 是假 bridge；Electron 3/3 里链路只验证空库读取。对 IPC schema、持久化、并发、执行结果**零信心**。

---

## 6. 发布与文档状态

- 工作树 `1.2.0`，HEAD `1.1.0`，最新标签 `v1.0.0`；无 1.2.0 安装包。
- 发布门禁未完成：干净提交、tag、Android 版本映射、NSIS 安装/升级/回滚、真实模型成功证据均缺。
- 文档事实源互相矛盾：`versioning.md` 的分支决策已过时；`README.md` 的"当前能力"偏乐观；优化方案的测试数已陈旧。以代码和本报告为准。

---

## 7. 本次审查未覆盖 / 未验证

- 未启动真实应用做交互式点击验证（仅静态审查 + 构建/单测）。
- 未验证真实模型生成（外部 provider 不可用）。
- 未验证打包版 Electron、Android 设备、NSIS 安装升级、远程访问真机。
- 未对安全边界做渗透测试；以上跨项目问题基于代码可达性判断，未构造攻击载荷。

---

## 8. 建议的下一步

先按 `docs/chain-transformation-report.md` 的 Phase 0 修 P0（项目边界、错误信封、写入队列、事件节流、取消/超时、恢复幂等），再进入角色化编排与统一工作区改造。在真实模型生成拿到成功证据前，不应对外宣称"发需求即建链"已完整可用。

---

## 附录：1.3.0 复核与收敛（2026-12-05）

本报告第 4 节的 10 项 P0 在 1.3.0 开始时重新逐条核对，确认其中三项并未在 1.2.0 后真正修复，已于 1.3.0 修复：

- **#1 跨项目链路泄露**：`listLibrary` 无项目过滤、按 id 取用不校验归属。已按 `currentProjectId` 过滤列表，并对草稿/版本/运行按 id 取用做项目校验。
- **#2 错误码跨 IPC 丢失**：链路通道仍用 `rejectErrors` 抛错，Electron 只留 message。已改为结构化错误信封并保留 `code/status/details/requestId`。
- **#3 草稿定义写入不校验**：`updateDraft` 仍只做 shape 断言。已在落盘前 `validateDefinition`，非法定义抛 `CHAIN_DEFINITION_INVALID` 且不写入。

其余 P0（写入队列、事件风暴、取消/超时、恢复幂等、生成/测试进度、真实模型端到端）仍按原报告结论处理。另：已删除 `tests/unit/chain-mode.test.js` 的 21 项原型测试，避免其被计入生产覆盖。
