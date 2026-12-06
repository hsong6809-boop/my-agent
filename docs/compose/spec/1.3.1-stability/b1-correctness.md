---
feature: 1.3.1-stability
status: delivered
updated: 2026-12-06
source: fix/1.3.1-stability
---

# B1 正确性：会丢数据或误操作的四条

## Report
[Not finalized yet]

## [S1] Problem

四条缺陷都能让用户在无提示的情况下丢数据或误操作：

1. 任务运行中按 `Esc` 想关闭命令面板/补全菜单，会连带中断正在执行的任务。`App.tsx:180` 在 window 上监听 `Escape` 且 `busy` 就 abort；`CommandPalette.tsx:94`、`Composer.tsx:240` 同样在 window 上监听，只做自己的关闭动作，无法阻止另一个监听器触发。两个监听器同挂 window，`stopPropagation` 也无效。
2. 中文记忆检索零召回。`memory/retrieval.js:15-18` 用 `/[\p{L}\p{N}_]+/gu` 把整句中文切成一个词并加引号做短语匹配，而 `memory/schema.js:238` 的 `unicode61` 分词器把连续 CJK 当成单个 token。实测 `"请帮我检查一下打包配置"`、`"打包产物放哪了"` 在含对应子串的库上均 0 命中。
3. `lib/atomic-json.js` 损坏时静默清空。`:13-19` 主文件解析失败后试 `.bak.1`，仍失败就返回默认值，不记日志、不抛错；而 `write()`（`:29`）只写 `.bak.1`，代码里读取的 `.bak.2`/`.bak.3` 永不生成。projects/tasks/profile/chains/schedules 全部走这一层。
4. 画像摘要泄露本机绝对路径。`profile/store.js:18` 的 shell 取 `COMSPEC`，Windows 上为 `C:\WINDOWS\system32\cmd.exe`，经 `summary()`（`:135`）每轮进入 system，与同文件 `:125` 注释「不包含任何本地路径/主机名」冲突。实测本机值为该绝对路径。

## [S2] Design

### S2.1 Esc 分层消费

新增 `src/renderer/src/lib/escape-stack.ts`，作为唯一的 `Escape` 监听点：

- 导出 `pushEscapeHandler(handler): () => void`，handler 返回 `true` 表示已消费。
- 导出 `setEscapeFallback(handler)`，供 App 注册「中断当前任务」这一最低优先级行为。
- 模块内部只安装一个 `window` keydown 监听（capture 阶段），每次事件从栈顶向下询问，第一个返回 `true` 的 handler 消费该事件；全部未消费时调用 fallback。
- 栈为空时（没有浮层打开）fallback 才可能触发，因此「关面板」与「中断任务」互斥。

改造点：
- `App.tsx`：删掉 `Escape` 分支，改为 `setEscapeFallback(() => { if (busy || sending) handleAbort(); })`。
- `CommandPalette.tsx`、`Composer.tsx` 的 `@` 补全菜单、以及任何带「关闭」语义的弹层：在打开期间 `pushEscapeHandler`，关闭时调用返回的释放函数。

不改动 `Ctrl+K` / `Ctrl+P` 等非 Esc 快捷键。

### S2.2 CJK 可检索的 FTS 索引

在 `src/main/memory/tokenize-cjk.js` 新增纯函数 `tokenizeForFts(text)`：

- 非 CJK 连续片段：小写后原样保留，交给 `unicode61` 继续分词（保持英文行为不变）。
- CJK 连续片段（含中日韩统一表意文字、假名、谚文）：长度 1 输出该字；长度 ≥2 输出全部 2-gram。token 之间以单空格分隔。
- 结果对同一输入稳定、幂等（对已 tokenize 的文本再 tokenize 不得改变行为，实现上用「是否含空格分隔的纯 2-gram」不做判断，直接按字符类别处理即可）。

存储改造（`src/main/memory/schema.js`）：

- `SCHEMA_VERSION` 由 1 升到 2。
- `chunks` 增加 `content_tokens TEXT NOT NULL DEFAULT ''`。
- `chunks_fts` 改为索引 `content_tokens`（仍 `content='chunks'` 外部内容表、`tokenize='unicode61'`），列名保持不变以减少改动面。
- 三个同步触发器改为写入 `content_tokens`。
- 迁移（`user_version < 2`）：加列 → 分批 `UPDATE chunks SET content_tokens = ?`（JS 侧算 tokenizeForFts）→ drop 重建 `chunks_fts` 与触发器 → `INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')` → 写回 `user_version = 2`。全部在同一事务内完成；5568 行的量级不需要后台重建。
- `store.js` 所有写入 chunks 的路径必须同时写 `content_tokens`，避免依赖触发器的旧路径写出空 tokens。

查询改造（`src/main/memory/retrieval.js`）：

- `toFtsQuery(query)` 改为对 `tokenizeForFts(query)` 的结果按空格切分、去重、加引号后 `OR` 连接。CJK 查询因此变成 2-gram 的 OR 查询。
- 用于展示的 snippet 不再取 FTS 的 `snippet()`（外部内容列已变为 token 串），统一用 `makeSnippet(chunk_content, query)`；SQL 里删除 snippet 列。
- 排序仍用 `bm25(chunks_fts)`。

可观测性（S2.0.2）：`memory.status()` 在 `mode === "lexical"` 时继续返回 `error`（现有 `embeddingError`），并新增 `lexicalCjk: true` 表明词面通道已支持中文。

### S2.3 多代备份与损坏可观测

`src/main/lib/atomic-json.js`：

- 新增静态方法 `AtomicJsonStore.setLogger(logger)`，AppServices 启动时注入现有 logger；未注入时退回 `console`。
- `write()` 改为轮转：删除 `.bak.3` → `.bak.2` 改名 `.bak.3` → `.bak.1` 改名 `.bak.2` → 主文件改名 `.bak.1` → temp 改名主文件。全部用 `rename`，不再 `copyFileSync`（省一次整文件拷贝，也让每一步原子）。
  - 主文件不存在时跳过对应轮转。
- `read()`：主文件解析失败 → 依次试 `.bak.1..3`，命中即 `logger.warn` 记录「recovered from bak.N」并置 `this.recoveredFrom = "bak.N"`；全部失败 → 把主文件改名为 `${file}.corrupt-${timestamp}`，`logger.error` 记录，返回默认值并置 `this.degraded = true`。
- 实例暴露 `degraded` / `recoveredFrom` 只读字段，供上层状态接口读取。

`AppServices` 增加 `storageHealth()`：汇总所有已知 `AtomicJsonStore` 实例的 `degraded` / `recoveredFrom`，接进现有诊断 IPC（与 `app_diagnostics` 工具共用数据源）。

### S2.4 画像不含绝对路径

`src/main/profile/store.js`：

- `environmentFacts()` 的 `shell` 改为只保留可执行文件名：取 `COMMSPEC`/`SHELL` 的 basename，去掉扩展名（`cmd.exe` → `cmd`），空值不写。
- 新增 `stripLocalPaths(text)`：把 Windows 盘符路径（`[A-Za-z]:\\...`）、UNC 路径（`\\\\server\\...`）、macOS/Linux 绝对路径（`/(Users|home)/...`）替换为 `<path>`。
- `summary()` 对每个字符串字段先过 `stripLocalPaths` 再拼行，作为纵深防御（用户自己往 notes 里贴了路径也不会外泄）。
- `environmentFacts()` 不再写任何绝对路径；`version` 保持不变。

不改动 `language` 的默认值（产品面向中文用户，且 `seedEnvironment` 只在空值时填充，用户可经 `profile_update` 覆盖）。

## [S3] Out of Scope

- 不引入新的分词依赖，不用 trigram tokenizer（2 字中文词会失效）。
- 不改 embedding / 向量通道；B1 只保证词面通道对中文可用。
- 不改 `CommandPalette` 的打开/关闭快捷键语义，只改 Esc 消费顺序。
- 不做 `atomic-json` 向 SQLite 的迁移（B3 讨论性能，但存储格式不变）。

## Tasks

- [x] T1.1: Esc 分层消费 — acceptance: 面板打开时按 Esc 只关面板且任务继续；无浮层时按 Esc 仍能中断任务；两者各有回归测试 (covers: S2.1)
- [x] T1.2: CJK 分词与 FTS 迁移 — acceptance: 升级到 v2 schema 后，仅词面通道即可召回「打包产物」类中文查询；英文查询结果不变；batch 大小可控且迁移幂等 (covers: S2.2)
- [x] T1.3: 多代备份与损坏可观测 — acceptance: 主文件损坏 + bak.1 完好时恢复到 bak.1 并 warn；全部损坏时留 `.corrupt-*` 且 error、`degraded` 为真 (covers: S2.3)
- [x] T1.4: 画像路径脱敏 — acceptance: `summary()` 不出现盘符或绝对路径，shell 值为 `cmd`/`bash` 形态 (covers: S2.4)

## Journey log

None
