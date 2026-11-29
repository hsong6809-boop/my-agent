---
feature: chain-workspace
status: delivered
updated: 2026-11-29
source: feat/chain-mode
---

# 独立链路工作区

## Report

**What was built** — 独立Vite链路工作区：领域图校验、依赖调度、运行状态机、JSON Schema输出契约、超时/重试、Mock执行器、localStorage持久化与恢复、纵向三栏UI、节点提示词编辑、依赖连线、验收返工和运行历史。已通过同源多页面入口嵌入主程序“链路”页；主进程、IPC和preload未改动。

**Verification** — `ELECTRON_OVERRIDE_DIST_PATH=<本机Electron dist> npm run check` PASS（typecheck、lint、39个测试文件/365个测试、主程序build）；`npm run build --prefix prototypes/chain-workspace` PASS；实际浏览器验证一句话生成、串并行运行、暂停/继续、提示词保存、依赖连线、刷新恢复、新增节点、验收失败/返工/人工确认及旧数据迁移，控制台无错误。真实Electron smoke点击左侧“链路”入口并确认iframe加载6个节点，主右侧检查器不重复显示。独立评审三轮修复后确认无剩余critical。

## [S1] Problem

已认可的链路工作区原型目前把状态、计时和Mock执行直接写在React组件里，无法验证真实依赖调度、无法持久化恢复，也不能作为主程序后续接入的稳定边界。需要在不修改主程序的前提下，把它推进为可独立运行、可测试、可交接的链路模块。

## [S2] Design

### S2.1 独立边界

功能核心继续位于 `prototypes/chain-workspace/`，既可独立运行，也通过主程序renderer内的转发入口和同源iframe嵌入“链路”页。模块不得导入 `src/main/**` 或 `src/preload/**`，不得注册IPC，不得调用opencode或真实模型。与主程序的执行约定仍是后续替换执行器适配器。

### S2.2 领域模型

链路定义包含 `id/title/goal/version/nodes/createdAt/updatedAt`。节点包含 `id/stage/role/title/prompt/dependsOn/outputSchema/model/tools/timeout/retries`；`dependsOn` 是依赖关系的唯一真相源，可视化边由其派生。角色注册表与节点实例分离，同一角色可复用。

运行快照包含链路版本、输入、状态、节点运行状态、日志、结果、错误、开始/结束时间和用量。定义修改生成新版本，不静默改写正在运行的快照。

### S2.3 图校验

保存或运行前必须校验：节点ID唯一且非空、角色存在、提示词非空、依赖节点存在、禁止自依赖、禁止环、至少一个入口和一个出口、节点数1～24、单次并行上限1～4。校验失败返回带节点定位的结构化错误，不启动执行。

### S2.4 调度与状态机

调度器只启动所有依赖已成功的就绪节点，遵守全局并发上限。运行状态为 `idle/running/paused/waiting/succeeded/failed/cancelled`；节点状态为 `pending/running/waiting_permission/paused/succeeded/failed/cancelled/skipped`。

暂停保留当前节点快照并停止启动新节点；继续时恢复暂停节点；取消中止所有在途节点。节点超时和自动重试按节点配置执行，验收节点不自动重试。手动重试只允许在非活动运行中发起，并重置目标及下游；取消运行的重试会同时恢复其他取消分支。所有状态变化通过领域事件输出。

### S2.5 提示词与上下文

提示词仅支持白名单变量替换：`{{input.goal}}`、`{{upstream.<nodeId>.output}}`。替换过程不执行代码。节点输入由原始目标、显式依赖和对应结构化输出组成，不共享完整对话历史。`outputSchema` 使用JSON Schema，输出必须是对象并通过必需字段与类型校验；验收节点返回 `passed:false` 时进入等待返工状态。

### S2.6 持久化

提供 `ChainStorage` 接口和两个实现：测试用内存存储、浏览器用localStorage存储。持久化内容包含链路定义、当前版本和运行历史；写入带schema版本。加载时逐链、逐运行、逐节点校验并定位损坏数据；早期原型的示例输出契约会迁移为最小JSON Schema。其他损坏数据会抛出可定位错误，界面提示“本地数据无法读取”，允许用户显式重置，不静默覆盖。

### S2.7 工作区交互

保留已认可的三栏纵向工作区。节点卡片提供输出/输入连接点，支持从输出点拖到目标节点建立依赖，也支持在检查器中修改依赖。重复依赖、自依赖和成环由校验器拒绝并显示错误。

节点检查器继续支持提示词、输入输出和运行设置。运行控制、日志、验收返工、添加/删除节点、版本保存和导出均绑定真实领域运行时，不再使用组件内定时器直接推进状态。

### S2.8 Mock执行与验收

`ChainExecutor` 是唯一执行边界，方法接收节点、编译后提示词、上游结果、取消信号和事件回调。Mock执行器按节点配置产生确定性进度与日志，可模拟指定节点失败。

验收节点失败后运行进入 `waiting`，界面提供“返工并重试”和“人工确认通过”。返工优先重置验收节点的直接上游及其下游；人工确认只允许将当前验收节点标记成功并继续交付。Mock不得伪装成真实Agent执行结果。

### S2.9 后续接入契约

未来主程序适配器负责把 `ChainExecutor` 映射到现有Orchestrator/TaskRunner，并处理项目、权限、预算、checkpoint和真实事件。本阶段不实现该适配器，不修改主程序入口、导航、IPC或preload。

### S2.10 验证边界

核心校验、调度、状态转换、提示词编译、持久化和Mock执行使用Vitest单元测试。原型使用独立Vite构建和实际浏览器点击验证；至少覆盖生成链路、并行执行、暂停/继续、编辑提示词、拖拽依赖、验收返工、添加节点和本地恢复。主程序既有测试不因本功能产生新增失败。

### S2.11 主程序嵌入

主程序左侧导航新增“链路”页，使用同源多页面Vite入口 `chain-workspace.html` 和renderer转发文件加载工作区，避免开发服务器跨根目录脚本404。工作区通过 `embedded=1` 隐藏自身侧栏，主程序在链路页隐藏旧右侧检查器，保留自身标题栏、导航和状态栏。链路页在引擎未启动时也可打开；真实执行仍为Mock，主进程、IPC和preload不变。

## [S3] Out of Scope

- 不接入主进程执行器、IPC或preload；仅做renderer页面嵌入。
- 不调用真实模型、opencode、Orchestrator或TaskRunner。
- 不支持运行时动态增删节点、任意环、跨链路记忆或分布式执行。
- 不实现多用户权限、云同步和商业插件市场。

## Tasks

- [x] T1: 实现领域模型与图校验 — acceptance: 非法依赖、环、未知角色和超限并行被拒绝，错误指向具体节点。(covers: S2.2, S2.3)
- [x] T2: 实现调度器、状态机与Mock执行器 — acceptance: 串并行顺序正确，暂停/继续/取消/重试/验收返工可观测。(covers: S2.4, S2.8)
- [x] T3: 实现提示词编译与持久化 — acceptance: 白名单变量正确替换，刷新后恢复定义和运行历史，损坏数据不静默覆盖。(covers: S2.5, S2.6)
- [x] T4: 将工作区接入领域运行时并增加拖拽连线 — acceptance: 原有点击操作保留，拖拽建立依赖后立即校验并持久化。(covers: S2.7)
- [x] T5: 完成构建、单测和浏览器验证 — acceptance: 新增测试通过，原型构建通过，关键交互实际点击通过且控制台无错误。(covers: S2.10)
- [x] T6: 独立评审并定稿规格 — acceptance: 评审无未解决critical项，规格状态更新为delivered并记录验证结果。(covers: S2.9)
- [x] T7: 合并并嵌入主程序链路页 — acceptance: 真实Electron主程序左侧“链路”入口可打开工作区，构建包含独立页面，旧右侧检查器不重复显示。(covers: S2.11)

## Journey log

- 独立评审发现输出契约只解析JSON、未执行JSON Schema，且 `passed:false` 会被当作成功；现增加Ajv校验、验收语义和回归测试。
- 独立评审发现非法节点类型会使图校验抛错、嵌套损坏数据会进入运行时；现增加类型守卫、逐层存储校验和旧示例契约迁移。
- 独立评审发现在途重试会双跑、取消分支会被终态集合误判为成功；现限制活动运行重试、恢复取消兄弟分支，并明确成功只接受 succeeded/skipped。
- 浏览器联调发现暂停恢复竞态、新增节点与旧快照不兼容；现用executionId隔离旧回调，展示层为新增节点补pending状态。
- 最终复审确认异步Schema、损坏运行元数据和在途兄弟重试边界均已关闭，无剩余critical。
- 用户要求合并后直接在主程序体验；新增同源多页面入口和embedded模式。真实Electron smoke发现HTML跨根目录脚本在dev下404，改用renderer内转发入口解决。
