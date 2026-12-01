# 1.2 可执行实施方案（设计基线）

> 状态：设计基线，不再作为当前进度清单
>
> 适用范围：当前 `lian-code` 项目
>
> 当前完成度见 [progress.md](progress.md)，验证证据见 [verification.md](verification.md)
>
> 原则：先闭环已有能力，再扩张功能；所有新功能默认关闭

## 1. 版本目标

1.2 的产品主题是“可靠闭环”，不是“功能堆叠”。

交付结果：

1. 修复已有安全、正确性和恢复语义阻断。
2. 将多 Agent 编排固化为可保存、可恢复的静态 DAG Workflow。
3. 提供官方源、纯 Markdown 的受控技能市场试点。
4. 用真实阶段事件替换启动等待文字，并支持真正的失败重试。
5. 建立生产 AppServices 集成、真实 Electron E2E 和可回滚发布证据。

## 2. 发布范围

| 优先级 | 方向 | 决策 |
| --- | --- | --- |
| P0 | 正确性、安全、恢复 | 必须完成；未完成先拆 1.1.1 |
| P1 | Workflow MVP | 1.2 旗舰功能 |
| P1 | 官方技能市场 | 单源、签名目录、纯 Markdown 试点 |
| P1 | 真实启动进度 | 随 1.2 发布 |
| P2 | 轻量动效 | 只做反馈，不做独立卖点 |
| 不做 | 团队群聊 | 仅 1.3 预研 |

非目标：

- 分布式工作流、动态重规划、可视化编程器。
- 任意第三方技能源、ZIP/TAR、脚本、依赖、二进制附件。
- 技能自动更新、账号、支付、评论、评分。
- 多 Agent 无限期自主讨论。
- 对任意第三方副作用的 exactly-once 承诺。
- 自动下载并安装应用更新。
- 在缺少 CI/设备证据时新增 macOS/Linux/Android 正式支持承诺。

## 3. 当前架构基线

```text
Renderer / zustand
  → typed IPC
  → AppServices
      → TaskRunner / Scheduler / Orchestrator
      → ProjectManager / SidecarPool
      → opencode serve
      → Memory / Tools / Remote / Update
```

现有能力：

- Task 状态机、DAG 校验、依赖结果注入、步骤重试、预算、checkpoint。
- 独立子 Task/session、ACL、上下文隔离、取消和重试入口。
- 本地技能 CRUD、版本、启停、执行、SHA-256、路径防护。
- sidecar 健康探测、SSE 重连、项目级 sidecar 池。
- 单测、renderer E2E、CI、fixture eval、安装包配置。

关键缺口：

- TaskRunner 仍串行执行 `ready[0]`。
- 子结果没有自动回灌父计划，子预算不是并发预占。
- 技能没有来源身份、签名和事务化市场生命周期。
- renderer 只等待聚合 `ready()`，启动失败缓存导致“重新连接”无效。
- E2E 全部伪造 bridge，`npm run build` 只构建 renderer。

## 4. P0：正确性、安全与恢复

### 4.1 核心 Runtime

| 编号 | 交付 | 退出条件 |
| --- | --- | --- |
| P0-01 | memory actor 补 `projectId/agentId` | UI/IPC/MCP 使用完整 actor；双项目隔离和 user/project/agent 并集有生产测试 |
| P0-02 | 多行消息校验 | 允许 CR/LF/Tab，拒绝 NUL 等危险字符；有边界测试 |
| P0-03 | 任务执行语义 | 拒绝空 plan；AbortSignal/timeout 到实际 HTTP；权限回复统一；等待审批不误判超时；事件完整投影 |
| P0-04 | 幂等与补偿 | launch key 持久化去重；非幂等副作用不自动重试；补偿有真实状态机 |
| P0-08 | 停用技能门禁 | UI/IPC/service 均拒绝 `SKILL_DISABLED` |
| P0-09 | 生产整链证据 | AppServices 集成 + 真实 Electron/preload/fake-sidecar E2E |

细则：

- 消息文本只放宽 CR/LF/Tab，不放宽所有字符串。
- `createPlan([])` 在用户任务和 Workflow 节点中都拒绝。
- 取消必须传到实际引擎请求，不能只停止等待 `session.idle`。
- 权限回复处理 `permission.replied`，Task 不能停在 `waiting_permission`。
- renderer 按事件序号/更新时间丢弃旧快照。
- 引擎不支持幂等键时，不宣称外部 exactly-once。
- 补偿失败必须显式暴露，不能伪装已回滚。

### 4.2 远程、手机与浏览器

| 编号 | 交付 | 退出条件 |
| --- | --- | --- |
| P0-05 | 远程/手机审批 | 复用统一授权；设备 token 有 project/action/capability scope；所有配对路径统一限速 |
| P0-06 | 浏览器信任 | 审批身份为 tool + origin + callId + 参数范围；快照脱敏；SSRF/DNS/重定向防护；webview 持续拦截 |
| P0-07 | Android 凭据与传输 | token 不进普通 prefs；TLS/证书校验；关闭 cleartext；有安全测试 |

### 4.3 P0 证据

每项 P0 必须有：

1. 正常路径测试。
2. 负向/越权测试。
3. 失败注入或崩溃恢复测试。
4. 生产入口测试。
5. 命令、环境、commit、结果清单。

## 5. Workflow MVP

### 5.1 用户旅程

1. 创建静态 DAG，选择 Agent、prompt、直接依赖、重试、超时和输出约束。
2. 启动运行，查看并行节点和依赖屏障。
3. 上游结果快照自动进入下游输入。
4. 节点失败后可重试失败节点及受影响下游。
5. 查看子会话、原始结果、用量和错误。
6. 取消整个运行，或重启后恢复。

### 5.2 范围

包含：

- 单机、单项目。
- 静态 DAG、有界并行、分支合并。
- 每节点独立 child Task/session。
- 直接依赖结果传递。
- 瞬时错误自动重试，工作流级人工重试。
- 整体 deadline、Token/费用/步数预算、最大并行数。
- 定义版本、运行快照、事件序号、重启对账。
- 表单式 DAG 编辑、JSON 导入/导出、运行详情、只读子会话。

不包含：

- 动态节点、条件表达式、循环、拖拽画布。
- 跨项目、分布式、工作流嵌套。
- 自动重规划。
- 可编辑子会话。

### 5.3 模块

- `src/main/workflows/models.js`：schema、DAG 校验、状态机、JSON path、输出 schema。
- `src/main/workflows/store.js`：AtomicJsonStore、CAS、eventSeq、recent events、recovery log。
- `src/main/workflows/runner.js`：并行调度、预算预占、取消、重试、恢复。
- `app-services.js`：生产装配和启动恢复。
- IPC/preload/`agent.d.ts`：工作流契约。
- renderer：`WorkflowsPage`、runtime store 投影、只读子会话。

### 5.4 核心契约

WorkflowDefinition：

```js
{
  schemaVersion: 1,
  id,
  projectId,
  name,
  description,
  version,
  status: "draft" | "active" | "archived",
  maxInputBytes,
  failFast,
  nodes: [{
    id,
    title,
    agentName,
    prompt,
    dependsOn,
    inputFrom: [{ stepId, path, alias }],
    retry: { maxAttempts, backoffMs, maxBackoffMs },
    timeoutMs,
    budget: { maxSteps, maxTokens, maxCostUsd },
    idempotencyKey,
    outputSchema
  }],
  budget: { maxSteps, maxDurationMs, maxTokens, maxCostUsd, maxParallel },
  createdAt,
  updatedAt
}
```

WorkflowRun：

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
  usage,
  reservations,
  nodes: [{
    nodeId,
    status,
    attempt,
    launchKey,
    childTaskId,
    childSessionId,
    inputSnapshot,
    inputHash,
    rawResult,
    output,
    resultHash,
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

约束：

- `inputFrom` 只能引用直接依赖。
- JSON path 只支持字段和数组索引，禁止表达式/脚本/远程引用。
- 定义启动后不可变，运行保存 hash/version。
- 无 `outputSchema` 时保留 `rawResult`，`output=null`。
- `launchKey=runId:nodeId:attempt` 持久化。
- 节点输入建议上限 64 KiB，超限拒绝，不静默截断。

### 5.5 调度与恢复

1. 启动前校验空节点、重复 ID、未知/自依赖、循环、非法输入引用和预算。
2. 计算直接依赖已成功的 pending 节点。
3. 启动前完成预算预占。
4. 每节点创建独立 child Task/session。
5. 成功后解析输出并校验 schema。
6. 下游使用持久化输入快照和 hash。
7. 默认 fail-fast，失败后取消活跃节点。
8. 重启后先 `recovering`，已成功节点不重跑。
9. `launchKey` 可关联的 child Task 不重复创建。
10. 状态不明且可能副作用时进入 `needs_confirmation`。

建议默认值：

- `maxParallel=2`。
- 只读节点 `maxAttempts=2`，副作用节点 `maxAttempts=1`。
- 节点 timeout 10 分钟，整体 deadline 60 分钟。
- 瞬时错误指数退避，总退避不超过节点 timeout。

### 5.6 预算

- 并行节点预占额度之和不得超过工作流总额。
- 重试使用节点剩余预占，不额外获得完整预算。
- 在途请求可能越过软上限；超限后在下一个可控边界取消并记录 `budget.overrun`。
- provider cost 不可靠时标记估算，以 Token/步数为主约束。

### 5.7 验收

- WF-01：无依赖节点实际重叠且 session 独立。
- WF-02：依赖屏障和分支合并正确。
- WF-03：上游结果快照/hash 可审计。
- WF-04：输出 schema 失败阻止下游。
- WF-05：瞬时错误重试，权限/校验/非幂等错误不自动重试。
- WF-06：预算预占不超总额，超限取消。
- WF-07：deadline/取消传播到实际请求。
- WF-08：人工重试只影响失败节点及下游。
- WF-09：重启不重复成功节点，不确定副作用人工确认。
- WF-10：事件乱序/重复/补拉不产生错误状态。
- WF-11：项目间数据隔离。
- WF-12：子会话只读。

## 6. 官方技能市场试点

### 6.1 范围

只支持：

- 一个应用内置、可配置启用的官方 HTTPS 源。
- 签名目录浏览、详情、完整 `SKILL.md` 预览。
- 安装指定版本，默认停用。
- 手动更新、回滚、卸载。
- 来源、版本、SHA-256、密钥指纹和操作进度。

不支持：

- 任意 URL/公钥。
- ZIP/TAR、附件、脚本、依赖、二进制。
- 自动更新、账号、支付、评论、评分。
- 新权限类型。

### 6.2 前置

- 技能稳定 ID，重命名不改变 ID。
- 停用技能统一执行门禁。
- 外部 Markdown 严格解析。
- 版本、active、catalog 事务边界。
- 技能变更刷新所有 sidecar 或下次激活重注入。

### 6.3 信任

- 源清单和公钥随应用发布或带外确认。
- 目录原始字节 Ed25519 验签后再解析。
- 单调 `sequence` 防回放。
- 制品 SHA-256/size 来自已验证目录。
- 同版本不同哈希拒绝。
- 密钥轮换显式发布，目录支持撤销。
- SHA-256 只证明完整性，不证明身份。

### 6.4 制品

- 原始 UTF-8 `SKILL.md`，最大 512 KiB。
- fatal UTF-8 解码。
- frontmatter 仅单行 `name/description`。
- 拒绝重复、未知、多行、空 body、控制字符。
- 目录 ID/version 权威。
- 验签/验哈希针对原始字节，通过后原样存储。

### 6.5 目录

```text
tools/
├── skills/
│   ├── catalog.json
│   └── skills/<skill-id>/
│       ├── SKILL.md
│       └── versions/<version>/SKILL.md
└── skill-market/
    ├── sources.json
    ├── catalog-cache/<sourceId>/catalog.json{,.sig}
    ├── downloads/<operationId>.part
    ├── staging/<operationId>/SKILL.md
    ├── cache/<sourceId>/<skillId>/<version>.skill.md
    ├── transactions/<operationId>.json
    └── trash/<operationId>/
```

### 6.6 生命周期

```text
queued → downloading → verifying → staging → ready_to_commit
→ committing → committed → refreshing_engine → ready
```

- 提交前失败不破坏当前版本。
- 提交中断进入 `recovering`。
- catalog 写入是提交点，active 文件可重建。
- 新安装为 `installed_disabled`。
- sidecar 刷新失败可独立重试。
- 更新只允许更高版本；回滚只切已安装历史版本。
- 默认保留当前和前两个版本。
- 卸载采用软删除和事务恢复。

### 6.7 安全

- HTTPS、公网 DNS、禁止私网/loopback/云元数据。
- 重定向限制在信任域。
- 字节流下载限制 Content-Length、实际字节、超时、重定向和并发。
- 路径只由校验后的 ID/version 生成。
- 覆盖 `../`、绝对路径、UNC、ADS、保留名、大小写、symlink/junction、TOCTOU。
- 纯 Markdown 仍可能触发工具调用，安装后默认停用，启用前完整预览。

### 6.8 验收

- SM-01：停用技能所有入口拒绝。
- SM-02：错误签名/key/旧 sequence/sourceId 拒绝。
- SM-03：哈希/大小/UTF-8/同版本冲突拒绝。
- SM-04：安装默认停用，启用前可预览。
- SM-05：提交前失败不破坏，提交后崩溃可恢复。
- SM-06：更新/回滚/卸载跨重启和 sidecar 一致。
- SM-07：历史版本不覆盖，回滚不重新下载。
- SM-08：路径和私网攻击被拒绝。
- SM-09：市场项不可覆盖编辑并保留信任。
- SM-10：所有操作有持久化记录和可重试错误。

## 7. 真实启动进度

### 7.1 状态拆分

- `mainReady`：主进程基础服务可用。
- `workspaceReady`：当前项目关键 catalog/session 可用。
- `liveConnected`：SSE 状态。
- `startup`：独立 attempt/阶段。

冷启动、热切换、SSE 重连不再共用一句提示。

### 7.2 阶段

| 阶段 | 完成信号 | 失败策略 |
| --- | --- | --- |
| `local.bootstrap` | 注册表、TaskStore、MemoryStore、AppServices 构造完成 | 阻断 |
| `engine.start` | 第一代 sidecar `/provider` 2xx | 阻断 |
| `engine.contract` | 版本和 provider/config/agent/mcp 契约通过 | 阻断 |
| `services.native` | Scheduler 和 loopback MCP 就绪 | 阻断 |
| `engine.rebind` | 注入 MCP 后第二次 sidecar 就绪 | 阻断 |
| `remote.optional` | 未启用 skipped；启用则 gateway/mDNS 就绪 | 降级 |
| `workspace.projects` | 项目列表完成 | 阻断 |
| `workspace.catalog` | providers 完成；agents/commands 可降级 | 部分阻断 |
| `workspace.sessions` | 会话索引完成 | 可降级 |
| `workspace.session` | 当前会话关键快照完成 | 部分阻断 |
| `ready` | 关键阶段完成 | 进入主界面 |

### 7.3 事件与重试

- `app.startup` 事件包含 `attemptId/seq/projectId/phase/status/error`。
- `app:startup-status` 补拉快照。
- `app:startup-retry` 是真正的启动重试。
- 新 attempt 生成新 ID，旧结果不得覆盖。
- 清理 `readyPromise` 失败缓存或提供 `retryInit()`。
- 优先从失败阶段恢复。
- 增加整体 watchdog，建议默认 120 秒。

### 7.4 UI 与动效

- 只替换主内容区，不做全屏遮罩。
- 显示阶段、说明、已用时间、attempt、错误和动作。
- 不用假百分比；如显示百分比，只按已完成关键阶段计算。
- 阶段变化才更新 React，秒数最多 1Hz。
- 只动画 `opacity/transform`，进度条用 `scaleX`。
- reduced-motion 取消循环动画和过渡。
- 成功淡出 120–180ms，不延迟进入主界面。

### 7.5 验收

- ST-01：真实反映两次 sidecar 启动和 MCP 校验。
- ST-02：无事件时百分比不增长。
- ST-03：错误显示 code/message/retryable。
- ST-04：重试调用 startup retry，不是 resync。
- ST-05：重复点击只创建一次 attempt。
- ST-06：SSE 断开不锁死已可用聊天。
- ST-07：非关键服务按策略降级。
- ST-08：watchdog 能终止卡住阶段。
- ST-09：reduced-motion、亮暗主题、最小窗口无溢出。
- ST-10：启动 P95 不回退。

## 8. 轻量动效

| 场景 | 范围 | 时长 |
| --- | --- | --- |
| 启动成功 | 面板淡出、内容淡入 | 120–180ms |
| 面板开合 | 沿用宽度过渡 | 约 200ms |
| 列表增删 | opacity + transform | 120–200ms |
| 任务状态 | 颜色/图标/文字 | 200–300ms |

禁止：

- 动画 `width/height/top/left`。
- 持续 rAF、永久 `will-change`、大面积 blur。
- 只靠颜色表达状态。
- reduced-motion 下仍执行循环动画。

## 9. 团队模式预研

不进入 1.2。1.3 预研边界：

- 最多 3 Agent、2 轮。
- 优先独立 session + 只读共享转录。
- 主持人点名、去重、总结。
- 达到轮次/deadline/预算/重复度阈值必须结束。
- 不赋予 Agent 互相调用工具或修改工作流的权限。

晋升条件：固定任务集质量提升、成本/延迟可接受、稳定终止、完整审计。

## 10. 数据、IPC 与功能开关

### 10.1 IPC

Workflow：

```text
workflows:list/create/update/archive/start/get/cancel/retry/events
```

技能市场：

```text
tools:skills-market-catalog/install/operation
tools:skills-rollback/uninstall
```

启动：

```text
app:startup-status/retry
```

所有频道必须注册常量、走 `secureHandle`、严格字段白名单、同步 preload 和类型。

### 10.2 迁移

- Workflow 使用独立 `runtime/workflows-v1.json`。
- Skill catalog 升级带 `schemaVersion` 的 v2，先备份再迁移稳定 ID/来源。
- Skill market 状态放 `tools/skill-market/`。
- 新字段保证 1.1 可读；不能保证时降级前导出兼容数据。
- 迁移前备份 tasks/projects/config/skills/memory.db。

### 10.3 功能开关

```json
{
  "runtime": { "workflows": { "enabled": false } },
  "skills": { "market": { "enabled": false } },
  "ui": {
    "startupProgress": { "enabled": true },
    "enhancedMotion": { "enabled": true }
  }
}
```

关闭时停止新启动；运行中工作流按取消策略处理，市场操作进入可恢复取消状态。

## 11. 里程碑

| 里程碑 | 交付 | 出口 |
| --- | --- | --- |
| M0 | 范围、平台、默认值、源信任、迁移、回滚、基线测量 | 决策关闭 |
| M1 | P0 + AppServices 集成 + Electron E2E 骨架 | 无开放 P0 |
| M2 | Workflow 后端/IPC/UI/测试 | WF-01～12 通过 |
| M3A | 技能市场后端/IPC/UI/测试 | SM-01～10 通过 |
| M3B | 启动进度/动效/测试 | ST-01～10 通过 |
| M4 | RC、安装包、soak、文档、manifest | RC 门禁通过 |
| M5 | canary/内部发布、观察、stable | N-1 回滚验证完成 |

排期规则：

- P0 未清零不进入功能冻结。
- M2 与 M3 可并行，但共享基建先稳定。
- 资源不足时优先 P0 + Workflow，市场可延后。
- P0 未清零前不承诺固定发布日期。

## 12. 测试与质量门禁

现有命令：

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

- `build` 只构建 renderer。
- `check` 不含 E2E/audit/secret scan/SBOM/安装包。
- `dist` 才执行 electron-builder，但当前不含 E2E。
- 现有 E2E 使用伪造 bridge。

建议新增：

```text
npm run test:integration
npm run test:electron
npm run verify:release
```

Coverage：

- M0 测基线，只升不降。
- 新增/修改行 ≥80%。
- P0 模块行 ≥85%、分支 ≥75%。
- 原生能力不可用必须明确 degraded，不得静默 return。

RC 门禁：

- P0/WF/SM/ST 全通过。
- 真实 Electron + fake sidecar E2E。
- 真实 opencode 契约和固定模型 eval。
- Windows x64 NSIS 安装/升级/卸载/回滚。
- 签名、SHA256、SBOM、provenance、feed 文件名一致。
- 文档、迁移、已知问题、开关默认值同步。

## 13. 灰度与回滚

- 有 canary：内部 0% → 5% → 25% → 100%，每阶段 24–48 小时。
- 无 canary：内部构建 → 个人 canary → stable。
- 安全越权、重复副作用、数据损坏、启动回退、预算失控立即停止。
- 保留 N-1 安装包、blockmap、feed、SBOM。
- 回滚前取消 Workflow 并导出运行记录。
- Workflow 文件保证旧版忽略。
- 技能回滚切已安装历史版本，不重新下载。
- sidecar 不随包发布，回滚 app 需验证引擎兼容矩阵。

## 14. 主要风险

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| P0 范围过大 | 高 | 先拆 1.1.1 |
| 同 session 并行污染 | 高 | 节点独立 Task/session |
| 重试重复副作用 | 高 | launch key、非幂等不自动重试、人工确认 |
| 预算/资源失控 | 高 | 预占、最大并行、deadline、超限取消 |
| 技能投毒 | 高 | 官方源、签名、哈希、默认停用、预览 |
| Markdown 提示注入 | 高 | 不新增权限、工具审批、不可信输入标记 |
| 安装中断 | 高 | staging、事务日志、提交点、恢复 |
| 数据无法回滚 | 高 | 新增文件/字段、备份、N-1 验证 |
| 假进度 | 中 | 阶段事件必须有真实信号 |
| Mock E2E 假安全感 | 高 | AppServices + 真实 Electron E2E |
| 文档漂移 | 中 | verification manifest |
| 多平台超配 | 中 | 1.2 建议只正式支持 Windows x64 |

## 15. 待决策

1. 官方技能源维护者和签名密钥保管/轮换/撤销方式。
2. 1.2 是否只正式支持 Windows x64。
3. Workflow 默认并发、timeout、deadline、输入上限。
4. 首批 Workflow 模板和 Agent/工具范围。
5. 费用不可靠时预算策略。
6. 手机/浏览器/Android P0 是否全部进入 1.2。
7. canary 分发方式。
8. 技能市场开放对象和应急关闭入口。

## 16. 完成定义

- [ ] P0 全部关闭，有生产入口和负向测试。
- [ ] WF-01～12 通过。
- [ ] SM-01～10 通过。
- [ ] ST-01～10 通过。
- [ ] 真实 Electron E2E 通过。
- [ ] Windows x64 安装/升级/卸载/N-1 回滚通过。
- [ ] 功能开关默认值符合安全策略。
- [ ] 数据迁移可回退。
- [ ] verification manifest、架构、README、发布说明同步。
- [ ] 无未接受高风险，团队模式未误列为 1.2 交付。
