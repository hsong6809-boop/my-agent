---
feature: 1.3.1-stability
status: delivered
updated: 2026-12-06
source: fix/1.3.1-stability
---

# B3 主进程可靠性与性能

## Report
[Not finalized yet]

## [S1] Problem

主进程是单线程的，而几处热路径把「随数据量增长」的同步 IO 放在主线程上，另有三个可靠性缺口会让界面卡死或白屏：

1. **任务每次状态迁移都同步全量重写 tasks.json**：`runtime/task-store.js:98,109,135` 的 `_markDirty(false)` 立即 flush，一次 flush = 全文档 `JSON.stringify` + `writeFileSync` + 一次整文件备份拷贝，全在主线程。长任务每步、每次权限事件都卡一次 UI。
2. **日志每条 3 次同步 IO**：`lib/logger.js:72-78` 每条日志做 `existsSync` + `statSync` + `appendFileSync`，而每次 IPC 调用都写一条 `ipc.completed`。
3. **SSE 缓冲只限条数不限字节**：`shared/constants.js:130` 上限 1000 条，但单事件上限 8 MB（`:132`），已投递事件不淘汰，主进程内存只涨不落。
4. **sidecar stdout 从不读取**：`sidecar.js:185` 用 `stdio:["ignore","pipe","pipe"]` 却只给 stderr 挂了监听（`:212`）。引擎往 stdout 写满管道缓冲后会永久阻塞，表现为随机卡死且无日志。
5. **「活着但卡死」检测不到**：`sidecar.js:114-116` 的 `healthy` 只看 `exitCode`，只有 fetch 抛错才进 `#handleConnectionFailure`。配合不限时请求与 0 寿命 SSE，引擎 hang 住时界面永久显示「运行中」。
6. **启动无兜底**：`index.js:122-163` 的 `whenReady().then(async …)` 整段无 catch，全仓无 `unhandledRejection` / `uncaughtException` 处理；`MemoryStore.open` 在 `app-services.js:280` 同步执行且无完整性检查。任一构造期抛错都变成「窗口出来但引擎永不启动、无任何提示」。

## [S2] Design

### S2.1 任务落盘防抖

`runtime/task-store.js`：

- `_markDirty()` 改为分档：`_markDirty("terminal")` 立即 flush；`_markDirty()`（默认）进入 200 ms 防抖队列。
- 触发立即 flush 的节点：任务进入终态（succeeded / failed / cancelled）、`pause`、进程退出、`close()`。
- `close()` 先 `flushNow()` 再返回，保证退出不丢进度。
- 防抖窗口内崩溃最多丢 200 ms 的中间进度，终态不丢。
- `flush()` 内部改为「序列化一次 + 单次原子写」，B1 的 rename 轮转已去掉整文件拷贝。

### S2.2 日志批量追加

`lib/logger.js`：

- 首次写入时 `statSync` 一次，把当前大小缓存在实例上；之后每条只比较缓存大小 + 待写字节数判断是否需要轮转，轮转后重置缓存。
- 写入改为批量：普通级别进队列，用 `setImmediate` 合并一次 `appendFileSync`（一次调用写多行）。
- `error` 与 `warn` 级保持立即同步落盘（可观测性优先）。
- 新增 `flush()`，在 `before-quit` 与 `close()` 调用。
- 轮转策略（按 `maxBytes`）与现有行为一致，不改文件名格式。

### S2.3 SSE 字节预算

`src/main/events.js` + `shared/constants.js`：

- 常量新增 `events.maxBufferBytes`（默认 16 MiB），保留 `events.maxBufferEvents`（1000）与 `events.maxEventBytes`（8 MiB）。
- 缓冲同时受「条数」和「字节」两道上限约束；记账在 append 时累加、在移除时扣减。
- 淘汰顺序：已投递给全部订阅者的事件 → 最旧的未投递事件。因字节超限丢弃未投递事件时，发一次 `engine.degraded`（携带丢弃条数），由渲染层重拉快照，**不得断流**。
- 已投递事件的判定沿用现有游标语义，不引入新概念。

### S2.4 sidecar 输出消费与探活

`src/main/sidecar.js`：

- stdout 挂监听：按行切分，保留最近 200 行环形缓冲供诊断；`debug` 级别记录（不把整行灌进主日志）。
- 新增探活：进程就绪后每 30 s 调一次 `/provider`，超时 5 s。连续 2 次失败判定为「活着但卡死」→ 走现有重启路径并广播 `engine.restarted`，原因标记 `reason: "unresponsive"`。
- 探活在退出中/重启中自动暂停；不检查 child 为空的情形（避免与既有 generation 逻辑打架），只在 `child` 存在且未退出时探测。
- 探活失败不得触发请求配额或中断正在进行的 POST；正在进行的请求由重启后的快照重拉兜底。

### S2.5 启动兜底与全局异常

`src/main/index.js` + `app-services.js`：

- `whenReady` 整段包 try/catch：失败时写 `fatal` 日志、向已创建窗口发送启动失败状态、弹出可关闭的错误对话框（含日志路径），然后 `app.exit(1)`。
- 注册 `process.on("unhandledRejection")`：记 `error` 日志，不退出（未处理的 Promise 拒绝通常不破坏主进程状态）。
- 注册 `process.on("uncaughtException")`：记 `fatal` 日志、尝试 `logger.flush()` 与 `taskStore.flushNow()`、弹错误框、`app.exit(1)`。不静默继续，避免带着损坏状态运行。
- `MemoryStore.open` 失败处理：捕获后把 `memory.db` 改名为 `memory.db.corrupt-<timestamp>`，用新库重建，记 `error` 并在诊断接口暴露 `memory.degraded = true`。记忆是增强能力，不得阻断启动。
- 诊断：`app_diagnostics` / 状态接口补 `storage`（B1 的 `degraded`/`recoveredFrom`）与 `memory.degraded` 字段。

## [S3] Out of Scope

- 不把 tasks.json / 日志迁移到 SQLite（改动面过大，本轮只降同步 IO 频率）。
- 不改 `sidecar.longRequestTimeoutMs = 0`（长任务不截断是既定决策）。
- 不改 `events.streamTimeoutMs = 0`。
- 不引入请求配额或限流。
- 不做 sidecar 多实例调度策略调整（现有 LRU + 租约保持不变）。

## Tasks

- [x] T3.1: 任务落盘分档与防抖 — acceptance: 10 步任务运行期间写盘次数显著下降，终态/暂停/退出必定立即落盘 (covers: S2.1)
- [x] T3.2: 日志批量追加 — acceptance: 每条日志不再做 3 次同步 IO，轮转仍按 maxBytes 生效 (covers: S2.2)
- [x] T3.3: SSE 字节预算 — acceptance: 超字节上限时淘汰已投递事件并广播 degraded，不丢 session.idle (covers: S2.3)
- [x] T3.4: sidecar stdout 消费与探活 — acceptance: stdout 不再能塞满管道；kill -9 后 60 s 内被判定并重启 (covers: S2.4)
- [x] T3.5: 启动兜底与全局异常 — acceptance: 构造期抛错时给出错误窗口与日志路径而非白屏；memory.db 损坏时仍能启动并标记 degraded (covers: S2.5)

## Journey log

None
