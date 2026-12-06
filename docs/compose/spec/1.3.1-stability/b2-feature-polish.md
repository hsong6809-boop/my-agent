---
feature: 1.3.1-stability
status: delivered
updated: 2026-12-06
source: fix/1.3.1-stability
---

# B2 新增能力的打磨与发布产物

## Report
[Not finalized yet]

## [S1] Problem

1.3.1 新增的人格/记忆/AGENTS.md 能力「建好了但没接线到位」，同时发布产物链路有三处会直接导致交付失败：

1. **AGENTS.md「更新」整篇覆盖手写稿**：`CommandPalette.tsx` 写的是 `agentsPreview.draft`，从不合并已有 `current`；预览弹窗也只渲染 draft，用户看不到将被覆盖的内容。备份固定为 `AGENTS.md.bak`，第二次生成就把第一次的备份冲掉。
2. **符号链接未校验**：`project-agents.js:164-193` 预览会跟随链接读项目外文件，写入会把内容复制进仓库内 `.bak`；`:185` 的 `startsWith` 判断恒真。
3. **提示词升级永不到达**：`prompts/registry.js:30-38` 只补缺失文件，userData 里的 `manifest.json` 永远停在首次播种的 1.0.0；`reloadPrompts` / `promptInfo` 全仓无调用者，改了提示词必须重启应用。
4. **注入预算按整体截断且画像优先**：`context-injection.js:29-39` 把合并结果整体截到 10000 字符，画像先入队，画像一长记忆块整段消失且没有省略提示。
5. **`minScore` 是相对值**：`retrieval.js:50-55` 除以本轮最大值归一化，唯一命中恒为 1.0，任何词面命中都必然通过阈值。
6. **高风险审批看不到正文**：`ToolApprovalPrompt.tsx:4-11` 把 args 截到 160 字符，65 KB 的 AGENTS.md 写入内容无法核验，审批退化为盲批。
7. **发布产物**：`latest.yml` 的 url 是 `Lian-code-Setup-1.3.1.exe`，磁盘上是 `Lian code Setup 1.3.1.exe`（sha512 正确、仅文件名不符）；`release/` 既是构建输出又是产物目录，混着四个版本 2.18 GB；`SHA256SUMS.txt` 1128 行里 1118 行是 `win-unpacked` 展开树。

## [S2] Design

### S2.1 AGENTS.md 合并写入与差异预览

- `project-agents.js` 的 `previewProjectAgents` 返回结构补充 `exists`、`current`、`draft`、`diff`（unified 文本，逐行 `+`/`-`/空格，最多 400 行并标注截断）。
- 新增 `mergeProjectAgents(current, draft)`：保留 `current` 中用户在自动区块之外写的所有内容，只替换自动区块。约定自动区块用 HTML 注释包裹：`<!-- lian:auto -->` … `<!-- /lian:auto -->`。
  - `current` 不含自动区块 → 生成内容整体追加为新的自动区块，`current` 原文完全保留。
  - `current` 含自动区块 → 只替换区块内文本。
  - `current` 为空或不存在 → 直接写入 draft。
- `writeProjectAgents` 接受 `{ content, mode: "merge" | "replace" }`，默认 `merge`；`replace` 必须由用户显式选择。
- 备份改为 `AGENTS.md.bak-<YYYYMMDD-HHmmss>`，保留最近 5 份，更旧的删除。
- 路径安全：读写前对目标路径 `lstat`，符号链接一律拒绝（`PROJECT_AGENTS_SYMLINK`）；解析后的真实路径必须仍在项目根内（用 `path.relative` 判断是否以 `..` 开头，替换现有恒真的 `startsWith`）。
- 命令面板：`exists` 为真时并排展示 `current` 与 `draft`，按钮文案区分「合并写入」/「覆盖写入（危险）」。

### S2.2 提示词按内容播种与热更新

- `registry.js` 播种规则改为按内容哈希比对：
  - userData 文件不存在 → 写入内置版本，记录 `seededFrom: "builtin"`。
  - 存在且 sha256 与内置一致 → 不动作。
  - 存在但哈希不同 → 视为用户编辑：**不覆盖**，把内置版本写到 `<name>.upstream-<version>`，并在 manifest 里记录 `conflict: true`。
  - manifest 选择「当前生效版本」：用户编辑优先，未被编辑的以内置版本为准。
- `manifest.json` 增加 `builtinVersion`、`effectiveVersion`、`files: { name: { sha256, source: "builtin" | "user" } }`。
- 热更新：`AppServices.reloadPrompts()` 重新 load bundle，并触发 `restartActiveSidecar()` 让新 prompt 生效；`promptInfo()` 返回 `{ builtinVersion, effectiveVersion, files, conflict }`。
- 新增 IPC `prompts:info` 与 `prompts:reload`；命令面板加「重新加载提示词」项；设置页显示当前版本、每个文件来源与冲突提示。
- 启动时若检测到 `conflict: true`，在诊断信息里给出 warn（不阻塞启动）。

### S2.3 注入预算按来源分配

`context-injection.js` 改为结构化预算：

- 新增 `buildInjection({ profile, memories, maxChars })`，按来源分配配额：画像 ≤ 2500 字符，记忆 ≤ 5000 字符，其余留白。
- 画像超过配额时按行截断并在末尾追加 `（画像已截断）`；记忆块超过配额时逐条收，收不下就停，并在末尾追加 `（还有 N 条相关记忆未注入）`。
- 单条记忆最多 800 字符，超出以 `…` 截断。
- 最终合并仍受 `MAX_SYSTEM_CHARS` 与引擎侧 `system ≤ 10000` 双重约束；合并后若超出，先砍记忆再砍画像，永不静默丢整块。
- 返回结果带 `truncated: { profile: bool, memories: number }`，供日志与诊断使用。

### S2.4 检索评分绝对化

- 词面通道分数改为**查询词覆盖率**：`matchedUniqueTokens / totalUniqueTokens`（token 为 S2.2/B1 的 tokenizeForFts 输出）。覆盖率是 0–1 绝对值，与库大小无关。
- 向量通道保持余弦相似度（本身即 0–1 绝对值）。
- 合并分 = `max(词面覆盖率, 向量相似度)`；`minScore` 直接作用于合并分。bm25 仅用于候选排序，不再参与阈值。
- 覆盖率计算在 JS 侧对候选集完成（候选数 ≤ topK × 通道数，成本可忽略）。
- `memory.status()` 增加 `scoring: "absolute"` 便于诊断。

### S2.5 审批展示完整内容

`ToolApprovalPrompt.tsx`：

- args 展示不再整体截断到 160 字符；改为按字段渲染，字符串字段超过 2000 字符时折叠显示并可展开。
- 对写文件类工具（`project_agents_write`、`profile_update`、任何含 `content`/`text`/`body` 字段的 `high` 风险工具）显示 unified diff（有旧值时）或全文（无旧值时）。
- 新增「本次会话允许该工具」复选，复用现有 `approval.ts` 的 `approvalScopeKey`，作用域键为 `tool + 参数签名`，不得退化为仅 tool 名。
- 展示体积上限 128 KB，超出提示「内容过大，请在文件系统核对」。

### S2.6 发布产物可控

- `package.json` 的 `build.directories.output` 改为 `release/${version}`（electron-builder 支持 `${version}` 宏）。
- `scripts/postbuild.js` 改为白名单：只对输出目录顶层的 `*.exe`、`*.blockmap`、`*.yml` 计算 SHA256；不再遍历 `win-unpacked`、不再把 `SHA256SUMS.txt` 自身写入、排除 `builder-debug.yml`。
- `postbuild.js` 增加 `latest.yml` 一致性校验：解析 `files[].url` 与 `path`，要求磁盘上存在同名文件且其 sha512/size 与清单一致；不一致则非零退出并打印差异。
- `.gitignore` 已覆盖 `release*/`，无需改动；文档里 `release/` 的说明同步为按版本子目录。

## [S3] Out of Scope

- 不做自动更新的托管与签名（仍在 B2 之外，仅保证产物自洽）。
- 不改 prompt 文本内容本身，只改播种与热更新机制。
- 不重写 `ToolApprovalPrompt` 的整体交互范式，只改内容展示与作用域键。
- 不把 `minScore` 做成 UI 可调项，只改默认为有效值（保持 0.15 语义但作用于绝对值）。

## Tasks

- [x] T2.1: AGENTS.md 合并写、diff 预览、时间戳备份、符号链接拒绝 — acceptance: 手写内容在两次生成后均保留；link 目标被拒绝；备份留 5 份 (covers: S2.1)
- [x] T2.2: 提示词按哈希播种 + 热更新 IPC + 状态展示 — acceptance: 修改内置提示词后旧 userData 能拿到新版并被标记 conflict；`prompts:reload` 后不重启即生效 (covers: S2.2)
- [x] T2.3: 注入预算分源配额 — acceptance: 11551 字符输入下画像与记忆都在配额内且带截断提示，不再出现记忆整块消失 (covers: S2.3)
- [x] T2.4: 检索评分绝对化 — acceptance: 单条弱命中不再因归一化恒得 1.0；`injectMinScore` 能过滤弱命中 (covers: S2.4)
- [x] T2.5: 审批展示全文与 diff — acceptance: 64 KB 写入内容可在审批弹窗完整查看 (covers: S2.5)
- [x] T2.6: 发布产物按版本输出 + latest.yml 校验 + SHA256 白名单 — acceptance: 构建产出目录含版本号；`latest.yml` 文件名与磁盘一致；校验清单只含交付物 (covers: S2.6)

## Journey log

None
