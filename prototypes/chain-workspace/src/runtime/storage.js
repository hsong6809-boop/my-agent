import { clone } from "../core/models";
import { validateChain, validateNodeStatus, validateRunStatus } from "../core/validation";

const STORAGE_KEY = "chain-workspace:v1";
const SCHEMA_VERSION = 1;

function emptyDocument() {
  return { schemaVersion: SCHEMA_VERSION, chains: [], runs: [] };
}

function migrateLegacyOutputSchema(node) {
  if (!node || typeof node.outputSchema !== "string") return;
  try {
    const parsed = JSON.parse(node.outputSchema);
    if (parsed && typeof parsed === "object" && (parsed.type || parsed.required || parsed.properties || parsed.$schema)) return;
  } catch {}
  // 早期原型把输出契约写成示例 JSON，加载时迁移为最小 JSON Schema。
  node.outputSchema = JSON.stringify(node.role === "reviewer"
    ? { type: "object", required: ["passed", "issues"], properties: { passed: { type: "boolean" }, issues: { type: "array", items: { type: "string" } } } }
    : { type: "object", required: ["summary"], properties: { summary: { type: "string" } } }, null, 2);
}

function normalizeDocument(value) {
  if (!value || typeof value !== "object") throw new Error("链路数据不是有效对象");
  if (value.schemaVersion !== SCHEMA_VERSION) throw new Error(`不支持的链路数据版本: ${value.schemaVersion}`);
  if (!Array.isArray(value.chains) || !Array.isArray(value.runs)) throw new Error("链路数据缺少 chains 或 runs");

  const document = clone(value);
  for (const chain of document.chains) {
    if (Array.isArray(chain?.nodes)) {
      for (const node of chain.nodes) migrateLegacyOutputSchema(node);
    }
  }
  for (const run of document.runs) {
    if (Array.isArray(run?.chainSnapshot?.nodes)) {
      for (const node of run.chainSnapshot.nodes) migrateLegacyOutputSchema(node);
    }
  }

  const chainIds = new Set();
  for (const [index, chain] of value.chains.entries()) {
    const label = chain?.id || `第 ${index + 1} 条链路`;
    const validation = validateChain(chain, { maxParallel: 4 });
    if (!validation.valid) throw new Error(`${label} 无效: ${validation.errors[0].message}`);
    if (chainIds.has(chain.id)) throw new Error(`链路 ID 重复: ${chain.id}`);
    chainIds.add(chain.id);
  }

  const runIds = new Set();
  for (const [index, run] of value.runs.entries()) {
    const label = run?.id || `第 ${index + 1} 次运行`;
    if (!run || typeof run !== "object") throw new Error(`${label} 不是有效对象`);
    if (typeof run.id !== "string" || !run.id) throw new Error(`${label} ID 无效`);
    if (runIds.has(run.id)) throw new Error(`运行 ID 重复: ${run.id}`);
    runIds.add(run.id);
    if (!chainIds.has(run.chainId)) throw new Error(`${label} 引用了不存在的链路: ${run.chainId}`);
    if (!validateRunStatus(run.status)) throw new Error(`${label} 状态非法: ${run.status}`);
    if (typeof run.createdAt !== "string" || Number.isNaN(Date.parse(run.createdAt))) throw new Error(`${label} 创建时间无效`);
    if (typeof run.updatedAt !== "string" || Number.isNaN(Date.parse(run.updatedAt))) throw new Error(`${label} 更新时间无效`);
    if (!run.input || typeof run.input !== "object" || Array.isArray(run.input)) throw new Error(`${label} 输入格式无效`);
    const validation = validateChain(run.chainSnapshot, { maxParallel: 4 });
    if (!validation.valid) throw new Error(`${label} 快照无效: ${validation.errors[0].message}`);
    if (run.chainVersion !== run.chainSnapshot.version) throw new Error(`${label} 链路版本与快照不一致`);
    if (!run.nodes || typeof run.nodes !== "object" || Array.isArray(run.nodes)) throw new Error(`${label} 缺少节点运行状态`);
    for (const node of run.chainSnapshot.nodes) {
      const nodeRun = run.nodes[node.id];
      if (!nodeRun || typeof nodeRun !== "object") throw new Error(`${label} 缺少节点 ${node.id} 的运行状态`);
      if (!validateNodeStatus(nodeRun.status)) throw new Error(`${label} 节点 ${node.id} 状态非法: ${nodeRun.status}`);
      if (!Number.isFinite(nodeRun.progress) || nodeRun.progress < 0 || nodeRun.progress > 100) throw new Error(`${label} 节点 ${node.id} 进度无效`);
      if (!Number.isInteger(nodeRun.attempt) || nodeRun.attempt < 1) throw new Error(`${label} 节点 ${node.id} 尝试次数无效`);
      if (!Array.isArray(nodeRun.logs) || nodeRun.logs.some((log) => !log || typeof log.time !== "string" || typeof log.text !== "string")) throw new Error(`${label} 节点 ${node.id} 日志格式无效`);
      if (!nodeRun.usage || typeof nodeRun.usage !== "object" || ["elapsedMs", "tokens", "costUsd"].some((key) => !Number.isFinite(nodeRun.usage[key]) || nodeRun.usage[key] < 0)) throw new Error(`${label} 节点 ${node.id} 用量格式无效`);
      for (const field of ["startedAt", "finishedAt"]) {
        if (nodeRun[field] != null && (typeof nodeRun[field] !== "string" || Number.isNaN(Date.parse(nodeRun[field])))) throw new Error(`${label} 节点 ${node.id} ${field} 无效`);
      }
    }
  }
  return document;
}

export class MemoryStorage {
  constructor(document = emptyDocument()) {
    this.document = normalizeDocument(document);
  }

  load() {
    return clone(this.document);
  }

  save(document) {
    this.document = normalizeDocument(document);
  }
}

export class LocalStorageStorage {
  constructor(storage, { key = STORAGE_KEY } = {}) {
    if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function") {
      throw new Error("LocalStorageStorage 需要可用的 localStorage");
    }
    this.storage = storage;
    this.key = key;
  }

  load() {
    const raw = this.storage.getItem(this.key);
    if (!raw) return emptyDocument();
    try {
      return normalizeDocument(JSON.parse(raw));
    } catch (error) {
      const wrapped = new Error(`本地链路数据无法读取: ${error.message}`);
      wrapped.code = "CHAIN_STORAGE_CORRUPT";
      throw wrapped;
    }
  }

  save(document) {
    this.storage.setItem(this.key, JSON.stringify(normalizeDocument(document)));
  }
}

export function createEmptyDocument() {
  return emptyDocument();
}
