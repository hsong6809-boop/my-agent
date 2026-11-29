import { NODE_STATUSES, RUN_STATUSES } from "./models";
import { isValidOutputSchema } from "./prompt";

const STAGE_IDS = new Set(["plan", "execute", "merge", "review", "deliver", "custom"]);

function issue(code, message, nodeId = null) {
  return { code, message, nodeId };
}

export function validateChain(chain, { knownRoles = null, maxNodes = 24, maxParallel = 4 } = {}) {
  const errors = [];
  if (!chain || typeof chain !== "object") return { valid: false, errors: [issue("INVALID_CHAIN", "链路定义必须是对象")] };
  if (typeof chain.id !== "string" || !chain.id.trim()) errors.push(issue("INVALID_CHAIN_ID", "链路 ID 不能为空"));
  if (typeof chain.title !== "string" || !chain.title.trim()) errors.push(issue("INVALID_TITLE", "链路名称不能为空"));
  if (typeof chain.goal !== "string" || !chain.goal.trim()) errors.push(issue("INVALID_GOAL", "链路目标不能为空"));
  if (!Number.isInteger(chain.version) || chain.version < 1) errors.push(issue("INVALID_VERSION", "链路版本必须是正整数"));
  if (typeof chain.createdAt !== "string" || Number.isNaN(Date.parse(chain.createdAt))) errors.push(issue("INVALID_CREATED_AT", "链路创建时间无效"));
  if (typeof chain.updatedAt !== "string" || Number.isNaN(Date.parse(chain.updatedAt))) errors.push(issue("INVALID_UPDATED_AT", "链路更新时间无效"));
  if (!Array.isArray(chain.nodes) || chain.nodes.length === 0) errors.push(issue("EMPTY_CHAIN", "链路至少需要一个节点"));
  if (Array.isArray(chain.nodes) && chain.nodes.length > maxNodes) errors.push(issue("TOO_MANY_NODES", `链路最多支持 ${maxNodes} 个节点`));
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 4) errors.push(issue("INVALID_CONCURRENCY", "并行上限必须是 1～4 的整数"));

  const rawNodes = Array.isArray(chain.nodes) ? chain.nodes : [];
  const invalidNodeCount = rawNodes.filter((node) => !node || typeof node !== "object").length;
  if (invalidNodeCount) errors.push(issue("INVALID_NODE", `${invalidNodeCount} 个节点不是有效对象`));
  const nodes = rawNodes.filter((node) => node && typeof node === "object");
  const byId = new Map();
  for (const node of nodes) {
    if (!node || typeof node !== "object") {
      errors.push(issue("INVALID_NODE", "节点必须是对象"));
      continue;
    }
    if (typeof node.id !== "string" || !node.id.trim()) {
      errors.push(issue("INVALID_NODE_ID", "节点 ID 不能为空"));
      continue;
    }
    if (byId.has(node.id)) errors.push(issue("DUPLICATE_NODE_ID", `节点 ID 重复: ${node.id}`, node.id));
    byId.set(node.id, node);
    if (typeof node.title !== "string" || !node.title.trim()) errors.push(issue("INVALID_NODE_TITLE", "节点名称不能为空", node.id));
    if (typeof node.role !== "string" || !node.role.trim()) errors.push(issue("INVALID_ROLE", "节点角色不能为空", node.id));
    if (knownRoles && !knownRoles.has(node.role)) errors.push(issue("UNKNOWN_ROLE", `未知角色: ${node.role}`, node.id));
    if (typeof node.prompt !== "string" || !node.prompt.trim()) errors.push(issue("EMPTY_PROMPT", "节点提示词不能为空", node.id));
    if (!STAGE_IDS.has(node.stage)) errors.push(issue("INVALID_STAGE", `未知阶段: ${node.stage}`, node.id));
    if (!isValidOutputSchema(node.outputSchema)) errors.push(issue("INVALID_OUTPUT_SCHEMA", "输出契约必须是合法 JSON Schema", node.id));
    if (typeof node.model !== "string" || !node.model.trim()) errors.push(issue("INVALID_MODEL", "节点模型不能为空", node.id));
    if (!Array.isArray(node.tools) || node.tools.some((tool) => typeof tool !== "string")) errors.push(issue("INVALID_TOOLS", "节点工具权限必须是字符串数组", node.id));
    if (!Number.isFinite(node.timeout) || node.timeout <= 0) errors.push(issue("INVALID_TIMEOUT", "节点超时必须大于 0", node.id));
    if (!Number.isInteger(node.retries) || node.retries < 0) errors.push(issue("INVALID_RETRIES", "节点重试次数必须是非负整数", node.id));
    if (!Array.isArray(node.dependsOn)) errors.push(issue("INVALID_DEPENDENCIES", "节点依赖必须是数组", node.id));
  }

  for (const node of nodes) {
    if (!node || !Array.isArray(node.dependsOn)) continue;
    const seen = new Set();
    for (const dependencyId of node.dependsOn) {
      if (typeof dependencyId !== "string" || !dependencyId.trim()) {
        errors.push(issue("INVALID_DEPENDENCY_ID", "依赖节点 ID 必须是非空字符串", node.id));
        continue;
      }
      if (dependencyId === node.id) errors.push(issue("SELF_DEPENDENCY", "节点不能依赖自己", node.id));
      if (seen.has(dependencyId)) errors.push(issue("DUPLICATE_DEPENDENCY", `重复依赖: ${dependencyId}`, node.id));
      seen.add(dependencyId);
      if (!byId.has(dependencyId)) errors.push(issue("MISSING_DEPENDENCY", `依赖节点不存在: ${dependencyId}`, node.id));
    }
  }

  const visiting = new Set();
  const visited = new Set();
  const visit = (nodeId, trail) => {
    if (visiting.has(nodeId)) {
      errors.push(issue("CYCLE", `链路存在环: ${[...trail, nodeId].join(" → ")}`, nodeId));
      return;
    }
    if (visited.has(nodeId)) return;
    visiting.add(nodeId);
    const node = byId.get(nodeId);
    for (const dependencyId of node?.dependsOn ?? []) {
      if (byId.has(dependencyId)) visit(dependencyId, [...trail, nodeId]);
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };
  for (const node of nodes) {
    if (typeof node.id === "string" && node.id) visit(node.id, []);
  }

  const roots = nodes.filter((node) => Array.isArray(node.dependsOn) && node.dependsOn.length === 0);
  const dependedOn = new Set(nodes.flatMap((node) => Array.isArray(node.dependsOn) ? node.dependsOn : []));
  const terminals = nodes.filter((node) => !dependedOn.has(node.id));
  if (nodes.length && roots.length === 0) errors.push(issue("NO_ROOT", "链路没有入口节点"));
  if (nodes.length && terminals.length === 0) errors.push(issue("NO_TERMINAL", "链路没有出口节点"));

  const layers = topologicalLayers(chain);
  const wideLayer = layers.find((layer) => layer.length > maxParallel);
  if (wideLayer) {
    errors.push(issue("PARALLEL_LIMIT", `同一层最多并行 ${maxParallel} 个节点`, wideLayer[0]));
  }

  return { valid: errors.length === 0, errors };
}

export function topologicalLayers(chain) {
  const nodes = Array.isArray(chain?.nodes) ? chain.nodes.filter((node) => node && typeof node.id === "string" && node.id) : [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const remaining = new Set(nodes.map((node) => node.id));
  const completed = new Set();
  const layers = [];
  while (remaining.size) {
    const layer = nodes.filter((node) => {
      const dependencies = Array.isArray(node.dependsOn) ? node.dependsOn : [];
      return remaining.has(node.id) && dependencies.every((id) => completed.has(id) || !byId.has(id));
    });
    if (!layer.length) break;
    layers.push(layer.map((node) => node.id));
    for (const node of layer) {
      remaining.delete(node.id);
      completed.add(node.id);
    }
  }
  return layers;
}

export function downstreamNodeIds(chain, nodeId) {
  const result = new Set([nodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of chain.nodes) {
      const dependencies = Array.isArray(node?.dependsOn) ? node.dependsOn : [];
      if (node?.id && !result.has(node.id) && dependencies.some((id) => result.has(id))) {
        result.add(node.id);
        changed = true;
      }
    }
  }
  return result;
}

export function validateRunStatus(status) {
  return RUN_STATUSES.includes(status);
}

export function validateNodeStatus(status) {
  return NODE_STATUSES.includes(status);
}
