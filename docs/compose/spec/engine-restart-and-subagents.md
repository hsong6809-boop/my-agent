---
feature: engine-restart-and-subagents
status: designed
updated: 2026-12-07
source: feat/engine-interrupt
---

# 引擎重启误判与子代理状态收敛

## Report
[Not finalized yet]

## [S1] Problem

派发子代理后先报错、引擎随后重启；重启后会话与子代理实际已终止，界面却一直显示「运行中」。诊断结论（带证据）：

1. 长请求被 undici 默认 300s 体静默超时掐断（日志 `api:request dur=305371 st=502`），抛 `TypeError` 后被 `sidecar.js:734` 当成进程死亡，`747` → `#handleConnectionFailure`（`475-483`）kill 子进程并重启。应用层长任务超时已为 0，但 fetch 自身默认值仍在。
2. 僵尸运行态：`engine.restarted` 只在 `generation>1` 时广播（`sidecar.js:307-311`），而 `restartActiveSidecar`（`app-services.js:683-706`）重建后 generation 回 1，`project-manager.js:100` 直接 return，无任何广播；断连路径（`project-manager.js:225-231` → `app-store.ts:488-501`）只置 `connected=false`；即便收到 restarted，`app-store.ts:513-525` 也不清 `sessionBusy/sending`；子代理运行态是独立投影（`runtime-adapter.ts:178-187`、`SubagentsPanel.tsx:19`），重启后无复位入口。
3. 子代理卡片沿用工具调用卡形态、名字叫 task，用户读起来像在调工具。
4. `index.js:248` 建 SidecarPool 未传 logger（`sidecar.js:77` silentLogger），`sidecar.*` 事件一条没落盘。

## [S2] Design

### S2.1 不设超时门槛，判死只看进程真实退出

- 引擎请求使用自定义 undici dispatcher，`headersTimeout`/`bodyTimeout`/`connectTimeout` 全部置 0（不限）。不得引入任何新的超时值或重试阈值。
- `Sidecar.request` 的失败处理：只有「子进程已退出/不存在」才允许升级为重启。网络类错误（`TypeError`、502、ECONNRESET）一律作为**该次请求失败**上报给调用方，不动进程。
- 删除探活失败触发的自动重启（连败计数、5s 超时、30s 周期全部不再驱动重启）。探活仅保留为被动健康信息（可观测用），不得 kill、不得累加重启计数。
- 取消一切「连续 N 次」「超过 N 秒」形式的判死门槛：判死条件只有 `child.exitCode !== null`。

### S2.2 中断即广播，状态无条件收敛

- 停掉旧 sidecar 的那一刻（`sidecar-pool.stop` 与 `restartActiveSidecar` 两条路径），无条件广播 `engine.interrupted`（带 projectId、reason、被中断的会话 id 列表）。不依赖 generation、不等新进程就绪、不设延迟。
- 渲染层收到 `engine.interrupted`：清 `engine.status` 中相关会话的 busy、清 `stopping`/`sessionBusy`/`sending`；把该会话仍在飞的步骤与 timers 收尾为「已中断」。
- 子代理投影：把该会话下所有 running 的子代理就地置为 `failed` 并写回 SubagentStore（作者态与投影一致），使重启后不再显示运行中。
- 保留 `engine.restarted` 语义不变（新进程就绪后广播），但不再是渲染层清运行态的唯一依据。

### S2.3 子代理卡片独立形态

- 改名：卡片标题用「委派给 <子代理名>」，不再出现 `task` 字样；子代理名取派发时的 agent 名/描述，缺失时回退「子代理」。
- 形态：不再复用工具调用行式卡片。改为嵌套分支块——相对普通工具卡缩进、左侧竖向引导线表示从当前回合分叉；头部为子代理标识 + 名称 + 状态徽标（运行中 brand、完成 success、失败 destructive）+ 步数与耗时；折叠态一行摘要，展开看子代理自己的步骤/摘要。
- 样式只用现有 token，不新增字号与颜色。

### S2.4 sidecar 可观测

- `index.js` 构造 `SidecarPool` 时传入 `this.logger`，使 `sidecar.*` 事件写入 `main.jsonl`。
- `recentStdout()` 环形缓冲接入诊断快照，不再是无调用者的死代码。

## [S3] Out of Scope

- 不改 opencode 引擎自身行为，不改模型/provider 配置。
- 不引入请求重试、退避、熔断等任何新策略（用户明确要求不设门槛）。
- 不改任务 runtime 的预算与验收语义。

## Tasks

- [ ] T1: 请求层去超时 + 判死只看进程退出 — acceptance: 长请求不再因 300s 默认超时被杀；网络错误只让该请求失败，进程不动 (covers: S2.1)
- [ ] T2: 中断广播与运行态收敛 — acceptance: 引擎重启后会话不再显示运行中，在飞子代理置失败并落盘 (covers: S2.2)
- [ ] T3: 子代理卡片改名与独立形态 — acceptance: 卡片不再出现 task 字样，视觉上与工具调用卡明确区分 (covers: S2.3)
- [ ] T4: sidecar logger 接线 — acceptance: main.jsonl 出现 sidecar.* 事件 (covers: S2.4)

## Journey log

- 2026-12-07：用户明确要求「不要人为设置任何门槛、不要设置超时」，因此 S2.1 采用「零超时 + 只看进程真实退出」而不是调大阈值；代价是真正无响应的引擎不会自动重启，而是明确显示为已中断/失败，由用户决定重开。
