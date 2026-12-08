# 专家系统

> 状态：已交付（P0 + P1 + P2 核心）
> 更新：2026-12-07
> 范围：主进程专家/团队存储、运行时 agent 注册、会话绑定、知识检索、技能与工具收紧、MCP 过滤、专家市场、专家使用统计、专家库界面与链路引用。

## 1. 定位

专家不是新的执行引擎，而是「角色包」：

- 人设与方法论
- 领域知识（多文档）
- 绑定技能（内容内置，禁用全局技能加载）
- 工具白名单 / 禁用列表
- 绑定 MCP server
- 模型偏好
- 交付规范

启用的专家注册为 opencode agent `expert-<id>`，`mode: "all"`，既能作为会话主 agent，也能被专家团队负责人作为子 agent 委派。

## 2. 数据与存储

```text
<userData>/experts/
  catalog.json                     # 索引：id/name/description/category/enabled/version/source/sha256
  experts/<id>/
    expert.json                    # 当前定义
    versions/<version>/expert.json # 不可变版本快照
  teams.json                       # 专家团队
  market/state.json                # 市场源序列、目录哈希、操作记录
```

专家定义关键字段：

```json
{
  "schemaVersion": 1,
  "id": "gov-writing",
  "name": "公文写作专家",
  "description": "……",
  "category": "writing",
  "persona": "……",
  "knowledge": [{ "name": "公文格式", "content": "……" }],
  "skills": [{ "id": "ai-text-humanize" }],
  "mcpServers": ["docs"],
  "tools": { "allow": ["read", "write", "grep"], "deny": ["bash"] },
  "model": null,
  "outputContract": "先给结论……",
  "enabled": true,
  "version": "1.0.0",
  "source": { "type": "builtin" }
}
```

约束：

- 专家 id：小写字母、数字、连字符，1–64。
- 人设 ≤ 64 KiB；知识最多 10 份、总量 ≤ 128 KiB；交付规范 ≤ 16 KiB。
- 本地编辑推进补丁版本；启停只改 catalog，不产生新快照。
- 导入/导出为单个 JSON（`format: "lian-expert"`），便于备份和交换。

## 3. 提示词拼装

固定顺序：

1. `behavior.md` 通用工作纪律
2. 专家人设
3. 领域知识（单文档最多 8 KiB，总量最多 24 KiB，超出注明截断）
4. 绑定技能（内容内置，总量最多 48 KiB）
5. 交付规范
6. 安全边界

项目规则仍通过 opencode `instructions` 全局注入；长期记忆注入逻辑不变。

## 4. 运行时绑定

### 4.1 会话级专家

- 本地 `runtime/session-experts.json` 记录 `sessionId -> agentName`。
- 切换会话时读取绑定并恢复专家/团队；未绑定的历史会话回到默认 Agent。
- 发送消息时主进程再兜底绑定一次；用户切回 Lian 会清除绑定。
- 「使用」专家/团队会新开会话，避免历史上下文和角色错位。

### 4.2 工具与技能硬约束

- 每条消息在 `POST /session/:id/message` 上带 `tools` 覆盖：
  - `skill: false`：禁止加载未绑定的全局技能。
  - 核心工具按 allow/deny 收紧：`bash/edit/write/read/grep/glob/webfetch`。
  - 绑定 MCP：从 `/mcp` 尽力枚举工具名，未绑定 server 的工具设为 `false`。
- 链路节点引用专家/团队时，执行器同样带工具覆盖；MCP 工具名在链路上下文无法可靠枚举，保持默认。
- 高风险工具审批仍由 `ToolRegistry` 和权限层执行，专家不能绕过。

### 4.3 知识检索

- 运行时把用户输入按中文 bigram / 英文词与知识段落匹配，选相关段落注入 `system`。
- system 总预算 10000 字符；知识摘录最多 6000 字符，且不超过剩余空间。
- 有命中时只注入命中段落；完全无命中才退回文档前几段。

## 5. 专家团队

```json
{
  "id": "content-team",
  "name": "内容团队",
  "leaderExpertId": "leader",
  "memberExpertIds": ["writer", "reviewer"],
  "instructions": "负责人拆题，成员写作和审校。",
  "enabled": true
}
```

- 注册为 `expert-team-<id>` primary agent。
- 提示词 = 负责人完整提示词 + 团队约定 + 成员目录（`expert-<id>`）。
- 成员专家以 `mode: "all"` 注册，可被负责人的子 agent/委派工具调用。
- 保存团队时校验负责人和成员必须存在；失败会回滚团队定义。停用的负责人不注册团队，停用的成员不进入成员目录。
- 团队使用次数按 `expert-team-<id>` 记录。

## 6. 专家市场

- 默认关闭：`experts.market.enabled=false`。
- 官方源通过带外配置 `experts.market.sources` 注入：`id/catalogUrl/catalogSignatureUrl/trust(Ed25519)`。
- 目录严格校验：schema、sourceId、keyId、sequence、专家/版本、SHA-256、大小上限、下载域。
- 同一序列目录内容变化或序列回退会被拒绝。
- 安装、更新、回滚、卸载都是可轮询操作；安装后重启 sidecar 生效。
- 只允许签名目录和 JSON 专家包，不支持脚本、ZIP、第三方源。

## 7. IPC / preload

```text
experts:list / get / save / delete / toggle / preview / import / export
experts:session-get / session-bind
experts:usage
experts:teams-list / teams-get / teams-save / teams-delete / teams-toggle
experts:market-sources / market-catalog / market-install / market-update
experts:market-operation / market-rollback / market-uninstall
```

preload 暴露同名扁平方法；错误继续走现有 `rejectErrors` 通道。

## 8. 界面

- 侧栏一级入口「专家」。
- 三个页签：专家、团队、市场。
- 专家编辑：基本信息、人设、多文档知识、交付规范、技能、MCP、工具白名单、模型、启用。
- 支持预览最终 agent prompt、JSON 导入导出、启停、删除、使用（新会话）。
- 团队编辑：负责人、成员、团队约定、启停、使用。
- 专家卡片显示使用次数、最近使用、token 和 cost；会话列表显示专家/团队标识。
- 会话底部选择器按「专家团队 / 专家 / Agent 模式」分组；输入达到一定长度且未选专家时，给出一个高置信度推荐。
- 链路节点 Agent 引用支持专家/团队 datalist；架构师只可引用启用中的专家/团队。

## 9. 验证

```bash
npm run check
npm run eval:agent
npm run scan:secrets
npm run audit:deps
npm run sbom
npm run test:e2e
npx playwright test -c playwright.electron.config.ts tests/e2e-electron/ui-flows.spec.ts
REAL_ENGINE_SMOKE=1 npx playwright test -c playwright.electron.config.ts tests/e2e-electron/real-engine.spec.ts
```

当前结果：

- 82 个 Vitest 文件 / 848 项通过。
- `npm run check` 通过（typecheck、lint、test、eval:prompts、build）。
- Electron `ui-flows` 5/5 通过，包含专家库、团队创建与使用。
- Web `npm run test:e2e` 13/13 通过；本机缺默认 Chromium 时用
  `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指向现有 headless shell。
- `eval:agent`、`scan:secrets`、`audit:deps`（生产依赖 0 漏洞）、`sbom` 通过。
- 真实 opencode 验收通过：
  `REAL_ENGINE_SMOKE=1 npx playwright test -c playwright.electron.config.ts tests/e2e-electron/real-engine.spec.ts`
  已验证真实引擎能注册 `expert-*` / `expert-team-*`，并在保存团队触发 sidecar 重启后重新就绪。
- 交互式 Electron E2E 使用 `MY_AGENT_SMOKE_EXIT=0`，避免 smoke 模式初始化后自动退出。

## 10. 已知边界

- MCP 过滤用 V1 的 `server_*` 通配符整组关闭未绑定 server；只有命名不遵循该规则时，才依赖 `/mcp` 清单补精确开关。
- 专家市场没有内置官方源；需要带外配置 URL、签名 URL 和公钥，默认关闭。
- 团队协作依赖 opencode 的子 agent/委派能力；不支持跨机器分布式团队。
- 专家知识检索是轻量 bigram 匹配，不替代完整 RAG；需要语义检索时可后续接 sqlite-vec。
- 专家/团队使用统计包含次数、最近使用、token 和 cost；cost 来自主进程 metrics 的会话累计，应用重启后会清零。
- cost 按当前会话绑定归属专家；同一会话中途切换专家时，历史成本会归到新专家名下。
- 专家版本面板支持查看版本和回滚；版本 diff 和真实试跑尚未做。
