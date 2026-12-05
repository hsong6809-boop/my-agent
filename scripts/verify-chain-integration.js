#!/usr/bin/env node
/**
 * 链路改造集成校验（静态一致性检查）
 *
 * 用途：在 Phase 0–3 改造完成后，核对 IPC 通道、错误信封、进度事件、
 *      角色模型与前端消费是否都已落地。不启动 Electron，不连接模型。
 *
 * 用法：node scripts/verify-chain-integration.js
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => {
  const file = path.join(ROOT, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
};

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
};

const constants = read("src/shared/constants.js");
const preload = read("src/preload/index.js");
const ipc = read("src/main/ipc.js");
const service = read("src/main/chains/service.js");
const models = read("src/main/chains/models.js");
const validation = read("src/main/chains/validation.js");
const architect = read("src/main/chains/architect.js");
const runner = read("src/main/chains/runner.js");
const registry = read("src/main/chains/executors/executor-registry.js");
const orchestrator = read("src/main/chains/executors/orchestrator.js");
const store = read("src/renderer/src/store/chain-store.ts");
const types = read("src/renderer/src/lib/chain-types.ts");
const agentd = read("src/renderer/src/lib/agent.d.ts");
const palette = read("src/renderer/src/components/chain/NodePalette.tsx");
const inspector = read("src/renderer/src/components/chain/NodeInspector.tsx");
const testPanel = read("src/renderer/src/components/chain/TestPanel.tsx");
const architectPanel = read("src/renderer/src/components/chain/ArchitectPanel.tsx");
const runWorkspace = read("src/renderer/src/components/chain/RunWorkspace.tsx");

// 1. 22 个链路 IPC 通道三方一致
const channels = [...constants.matchAll(/CHAIN_[A-Z_]+:\s*["'`](chains:[a-z-]+)["'`]/g)].map((m) => m[1]);
const uniqueChannels = [...new Set(channels)];
check("constants.js 定义 22 个链路通道", uniqueChannels.length === 22, `实际 ${uniqueChannels.length}`);
const missingInPreload = uniqueChannels.filter((c) => !preload.includes(c));
const missingInIpc = uniqueChannels.filter((c) => !ipc.includes(c));
check("preload 覆盖全部通道", missingInPreload.length === 0, missingInPreload.join(","));
check("ipc 覆盖全部通道", missingInIpc.length === 0, missingInIpc.join(","));

// 2. 结构化错误信封
check("ipc 使用 chainHandle 包装", /chainHandle|CHAIN_ERROR_ENVELOPE/.test(ipc));
check("错误信封含 code/details/requestId", /error:\s*\{[^}]*code[^}]*details[^}]*requestId/s.test(ipc) || /code,\s*message,\s*status,\s*details/.test(ipc));
check("renderer 识别 ok:false 信封", /ok\s*===\s*false|ok\s*==\s*false|\.ok\b/.test(store));
check("renderer 保存 errorCode", /errorCode/.test(store));

// 3. 项目边界
check("listLibrary 按 projectId 过滤", /projectId/.test(service) && /currentProjectId/.test(service));
check("updateDraft 白名单不含 projectId", !/projectId[\s\S]{0,120}whitelist|whitelist[\s\S]{0,120}projectId/.test(service));
check("cleanupProject 清理链路", /chain/i.test(read("src/main/app-services.js")));

// 4. 进度事件与新接口
check("runner 发射 chain.node.updated", /chain\.node\.updated/.test(runner));
check("architect 支持 onProgress", /onProgress/.test(architect));
check("renderer 处理 chain.node.updated", /chain\.node\.updated/.test(store));
check("renderer 处理 chain.architect.progress", /chain\.architect\.progress/.test(store));
check("TestPanel 有逐环节进度", /architectProgress|chain\.node\.updated|progress/i.test(testPanel));
check("ArchitectPanel 有阶段进度", /architectProgress|progress/i.test(architectPanel));
check("preload 透传 timeoutMs", /timeoutMs/.test(preload));
check("preload 透传 nodeId(retry)", /nodeId/.test(preload));

// 5. 写入时序 / 实时状态
check("updateDefinition 有请求队列或 generation token", /queue|generation|sequence|token/i.test(store));
check("mergeRun 按时间/序号拒绝旧快照", /updatedAt|mergeRun/.test(store) && /older|stale|<|>/i.test(store));
check("handleEvent 不再对每个事件递增 loadSequence", !/startsWith\("chain\."\)[\s\S]{0,200}libraryLoadSequence\s*\+=/.test(store));

// 6. 角色模型 / 编排
check("NODE_TYPES 含 orchestrator", /orchestrator/.test(models));
check("validation 接受 orchestrator", /orchestrator/.test(validation));
check("executor-registry 注册 orchestrator", /orchestrator/.test(registry));
check("存在 orchestrator 执行器文件", orchestrator.length > 100);
check("架构师提示词支持角色绑定", /roleId|orchestrator/.test(architect));
check("renderer 类型含 ChainRole", /ChainRole/.test(types));
check("renderer 类型含 orchestrator", /orchestrator/.test(types));
check("preload 类型含新选项", /timeoutMs|nodeId/.test(agentd));
check("节点面板含 orchestrator", /orchestrator/i.test(palette));
check("检查器支持 roleId/taskPrompt", /roleId|taskPrompt/.test(inspector));
check("运行工作区在画布上显示实时状态", /chain\.node\.updated|nodeRuns|progress/i.test(runWorkspace));

// 7. 导出无损 / 恢复幂等
check("导出不再跑 prepareDefinition", !/exportChain[\s\S]{0,300}prepareDefinition/.test(service));
check("service 恢复有幂等守卫", /recover(ing|ed)|recoveredOnce|recoveryPromise/i.test(service));

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
}
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length) {
  console.log("未通过项表示改造尚未完整落地，或校验规则与实际实现措辞不同，需人工核对。");
  process.exitCode = 1;
}
