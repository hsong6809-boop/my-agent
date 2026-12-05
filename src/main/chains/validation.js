const Ajv = require("ajv").default;
const { CONDITION_OPERATORS, isSafePath } = require("./conditions");
const { NODE_TYPES, PERMISSION_WHITELIST } = require("./models");

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const RESERVED_IDS = new Set(["__proto__", "prototype", "constructor"]);
const EDGE_KINDS = new Set(["depends", "condition", "loop"]);
const MAP_FAILURE_STRATEGIES = new Set(["fail_fast", "fail-fast", "fail", "continue", "skip", "collect"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function issue(code, message, { nodeId = null, edgeId = null, field = "$" } = {}) {
  return { code, message, nodeId, edgeId, field };
}

function createAjv() {
  return new Ajv({ allErrors: true, strict: false, logger: false, addUsedSchema: false });
}

function validateSchema(schema, errors, { nodeId = null, field = "$" } = {}) {
  if (typeof schema !== "boolean" && !isRecord(schema)) {
    errors.push(issue("INVALID_SCHEMA", "必须是 JSON Schema 对象或布尔值", { nodeId, field }));
    return false;
  }
  if (isRecord(schema) && schema.$async) {
    errors.push(issue("INVALID_SCHEMA", "不支持异步 JSON Schema", { nodeId, field }));
    return false;
  }
  const ajv = createAjv();
  if (!ajv.validateSchema(schema)) {
    errors.push(issue("INVALID_SCHEMA", `JSON Schema 无效: ${ajv.errorsText(ajv.errors)}`, { nodeId, field }));
    return false;
  }
  try {
    ajv.compile(schema);
    return true;
  } catch (error) {
    errors.push(issue("INVALID_SCHEMA", `JSON Schema 无法编译: ${error.message}`, { nodeId, field }));
    return false;
  }
}

function validateCondition(condition, errors, { nodeId = null, edgeId, field }) {
  if (!isRecord(condition)) {
    errors.push(issue("INVALID_CONDITION", "条件必须是 {field, op, value} 结构", { nodeId, edgeId, field }));
    return;
  }
  const allowed = new Set(["field", "op", "value"]);
  for (const key of Object.keys(condition)) {
    if (!allowed.has(key)) {
      errors.push(issue("INVALID_CONDITION", `条件包含不允许的字段 ${key}`, { nodeId, edgeId, field: `${field}.${key}` }));
    }
  }
  if (!isSafePath(condition.field)) {
    errors.push(issue("INVALID_CONDITION", "条件 field 必须是安全的点路径", { nodeId, edgeId, field: `${field}.field` }));
  }
  if (!CONDITION_OPERATORS.includes(condition.op)) {
    errors.push(issue("INVALID_CONDITION", "条件 op 不受支持", { nodeId, edgeId, field: `${field}.op` }));
  }
  if (!["exists", "truthy"].includes(condition.op) && !Object.prototype.hasOwnProperty.call(condition, "value")) {
    errors.push(issue("INVALID_CONDITION", "条件缺少 value", { nodeId, edgeId, field: `${field}.value` }));
  }
  if (["in", "not_in"].includes(condition.op) && !Array.isArray(condition.value)) {
    errors.push(issue("INVALID_CONDITION", "in/not_in 的 value 必须是数组", { nodeId, edgeId, field: `${field}.value` }));
  }
}

// 架构师由模型生成，权限常写成自然语言或等价别名（"读取文件"、"network"、"spawn"），
// 这里统一归一化到标准 token。无法识别的原样保留并交给白名单校验报错，
// 不静默丢弃，避免出现"看起来授权了但其实没生效"的假象。
const PERMISSION_ALIASES = Object.freeze({
  fsread: "fs.read",
  readfile: "fs.read",
  fileread: "fs.read",
  读取文件: "fs.read",
  读文件: "fs.read",
  fswrite: "fs.write",
  writefile: "fs.write",
  filewrite: "fs.write",
  projectwrite: "fs.write",
  写入文件: "fs.write",
  写文件: "fs.write",
  写入项目: "fs.write",
  项目目录写入: "fs.write",
  networkfetch: "network.fetch",
  network: "network.fetch",
  net: "network.fetch",
  http: "network.fetch",
  fetch: "network.fetch",
  网络: "network.fetch",
  网络访问: "network.fetch",
  联网: "network.fetch",
  envread: "env.read",
  environment: "env.read",
  env: "env.read",
  环境变量: "env.read",
  读取环境变量: "env.read",
  processspawn: "process.spawn",
  spawn: "process.spawn",
  执行进程: "process.spawn",
  启动进程: "process.spawn",
  mcpuse: "mcp.use",
  mcp: "mcp.use",
  tool: "mcp.use",
  tools: "mcp.use",
  外部工具: "mcp.use",
  调用mcp: "mcp.use",
  skillexecute: "skill.execute",
  skill: "skill.execute",
  skills: "skill.execute",
  技能: "skill.execute",
  执行技能: "skill.execute",
  desktopautomate: "desktop.automate",
  desktop: "desktop.automate",
  桌面: "desktop.automate",
  桌面自动化: "desktop.automate",
});

const BOOLEAN_PERMISSION_FIELDS = Object.freeze({
  network: "network.fetch",
  environment: "env.read",
  fileRead: "fs.read",
  fileWrite: "fs.write",
  projectWrite: "fs.write",
  mcp: "mcp.use",
  skills: "skill.execute",
  spawn: "process.spawn",
  desktop: "desktop.automate",
  fs: "fs.read",
});

function normalizePermissionToken(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
  if (!key) return null;
  return PERMISSION_ALIASES[key] ?? null;
}

function permissionTokens(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => normalizePermissionToken(item) ?? item.trim());
  }
  if (!isRecord(value)) return [];
  const tokens = [];
  for (const [key, granted] of Object.entries(value)) {
    if (key === "tools") {
      if (Array.isArray(granted) && granted.length) tokens.push("mcp.use");
      continue;
    }
    if (granted !== true) continue;
    tokens.push(BOOLEAN_PERMISSION_FIELDS[key] ?? normalizePermissionToken(key) ?? String(key));
  }
  return [...new Set(tokens)];
}

function validatePermissions(value, errors, { nodeId = null, field, granted = null }) {
  if (!Array.isArray(value) && !isRecord(value)) {
    errors.push(issue("INVALID_PERMISSIONS", "权限必须是数组或布尔权限对象", { nodeId, field }));
    return;
  }
  const tokens = permissionTokens(value);
  const seen = new Set();
  for (let index = 0; index < tokens.length; index += 1) {
    const permission = tokens[index];
    if (!PERMISSION_WHITELIST.includes(permission)) {
      errors.push(issue("UNKNOWN_PERMISSION", `权限不在白名单: ${String(permission)}（可用: ${PERMISSION_WHITELIST.join(" / ")}）`, { nodeId, field: `${field}[${index}]` }));
      continue;
    }
    if (seen.has(permission)) {
      errors.push(issue("DUPLICATE_PERMISSION", `权限重复: ${permission}`, { nodeId, field: `${field}[${index}]` }));
    }
    seen.add(permission);
    if (granted && !granted.has(permission)) {
      errors.push(issue("PERMISSION_NOT_GRANTED", `节点权限未在链路权限中声明: ${permission}`, { nodeId, field: `${field}[${index}]` }));
    }
  }
}

function executorRegistry(executors) {
  if (executors instanceof Map || executors instanceof Set) return executors;
  if (Array.isArray(executors)) return new Set(executors.map((item) => typeof item === "string" ? item : item?.type));
  if (isRecord(executors)) return new Set(Object.keys(executors));
  return null;
}

/** @param {any} definition @param {{ executors?: any }} [options] */
function validateDefinition(definition, { executors } = {}) {
  const errors = [];
  const warnings = [];
  const typeCounts = {};
  let nodeCount = 0;
  if (!isRecord(definition)) {
    errors.push(issue("INVALID_DEFINITION", "链路定义必须是对象"));
    return { valid: false, errors, warnings, nodeCount, typeCounts };
  }

  if (typeof definition.name !== "string" || !definition.name.trim() || definition.name.trim().length > 200) {
    errors.push(issue("INVALID_NAME", "链路名称必须是 1–200 字符的非空字符串", { field: "name" }));
  }
  if (definition.description !== undefined && typeof definition.description !== "string") {
    errors.push(issue("INVALID_DESCRIPTION", "链路描述必须是字符串", { field: "description" }));
  }
  validateSchema(definition.inputSchema, errors, { field: "inputSchema" });
  validateSchema(definition.outputSchema, errors, { field: "outputSchema" });

  const maxParallel = definition.maxParallel ?? 4;
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 16) {
    errors.push(issue("INVALID_MAX_PARALLEL", "maxParallel 必须是 1–16 的整数", { field: "maxParallel" }));
  }
  validatePermissions(definition.permissions ?? [], errors, { field: "permissions" });
  const granted = new Set(permissionTokens(definition.permissions));

  if (!Array.isArray(definition.nodes) || definition.nodes.length === 0) {
    errors.push(issue("INVALID_NODES", "nodes 必须是非空数组", { field: "nodes" }));
  }
  if (!Array.isArray(definition.edges)) {
    errors.push(issue("INVALID_EDGES", "edges 必须是数组", { field: "edges" }));
  }
  if (definition.tests !== undefined && !Array.isArray(definition.tests)) {
    errors.push(issue("INVALID_TESTS", "tests 必须是数组", { field: "tests" }));
  }
  if (definition.acceptance !== undefined && !isRecord(definition.acceptance)) {
    errors.push(issue("INVALID_ACCEPTANCE", "acceptance 必须是对象", { field: "acceptance" }));
  }

  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  const edges = Array.isArray(definition.edges) ? definition.edges : [];
  const nodeIds = new Set();
  const nodeMap = new Map();
  const registry = executorRegistry(executors);

  nodes.forEach((node, index) => {
    const field = `nodes[${index}]`;
    const nodeId = isRecord(node) && typeof node.id === "string" ? node.id : null;
    if (!isRecord(node)) {
      errors.push(issue("INVALID_NODE", "节点必须是对象", { field }));
      return;
    }
    nodeCount += 1;
    if (typeof node.id !== "string" || !ID_PATTERN.test(node.id) || RESERVED_IDS.has(node.id)) {
      errors.push(issue("INVALID_NODE_ID", "节点 id 格式非法或使用了保留字", { nodeId, field: `${field}.id` }));
    } else if (nodeIds.has(node.id)) {
      errors.push(issue("DUPLICATE_NODE_ID", `节点 id 重复: ${node.id}`, { nodeId, field: `${field}.id` }));
    } else {
      nodeIds.add(node.id);
      nodeMap.set(node.id, node);
    }
    if (typeof node.name !== "string" || !node.name.trim() || node.name.trim().length > 200) {
      errors.push(issue("INVALID_NODE_NAME", "节点名称必须是非空字符串", { nodeId, field: `${field}.name` }));
    }
    if (!NODE_TYPES.includes(node.type)) {
      errors.push(issue("INVALID_NODE_TYPE", `节点类型不受支持: ${String(node.type)}`, { nodeId, field: `${field}.type` }));
    } else {
      typeCounts[node.type] = (typeCounts[node.type] ?? 0) + 1;
      if (registry && !registry.has(node.type)) {
        errors.push(issue("MISSING_EXECUTOR", `节点类型 ${node.type} 没有执行器`, { nodeId, field: `${field}.type` }));
      }
    }
    if (!isRecord(node.config)) {
      errors.push(issue("INVALID_NODE_CONFIG", "节点 config 必须是对象", { nodeId, field: `${field}.config` }));
    }
    validateSchema(node.inputSchema, errors, { nodeId, field: `${field}.inputSchema` });
    validateSchema(node.outputSchema, errors, { nodeId, field: `${field}.outputSchema` });
    if (node.dependsOn !== undefined && !Array.isArray(node.dependsOn)) {
      errors.push(issue("INVALID_DEPENDENCIES", "dependsOn 必须是字符串数组", { nodeId, field: `${field}.dependsOn` }));
    }
    if (typeof node.timeout !== "number" || !Number.isFinite(node.timeout) || node.timeout <= 0) {
      errors.push(issue("INVALID_TIMEOUT", "节点 timeout 必须是正有限毫秒数", { nodeId, field: `${field}.timeout` }));
    }
    if (!Number.isInteger(node.retries) || node.retries < 0 || node.retries > 10) {
      errors.push(issue("INVALID_RETRIES", "节点 retries 必须是 0–10 的整数", { nodeId, field: `${field}.retries` }));
    }
    validatePermissions(node.permissions ?? [], errors, { nodeId, field: `${field}.permissions`, granted });

    if (node.type === "map") {
      const config = isRecord(node.config) ? node.config : {};
      const maxItems = config.maxItems ?? 20;
      if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 100) {
        errors.push(issue("INVALID_MAP_MAX_ITEMS", "Map maxItems 必须是 1–100 的整数", { nodeId, field: `${field}.config.maxItems` }));
      }
      if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 16) {
        errors.push(issue("INVALID_MAP_CONCURRENCY", "Map concurrency 必须是 1–16 的整数", { nodeId, field: `${field}.config.concurrency` }));
      }
      const itemTimeout = config.itemTimeoutMs ?? config.itemTimeout ?? config.timeout;
      if (typeof itemTimeout !== "number" || !Number.isFinite(itemTimeout) || itemTimeout <= 0) {
        errors.push(issue("INVALID_MAP_TIMEOUT", "Map itemTimeoutMs/timeout 必须是正有限毫秒数", { nodeId, field: `${field}.config.itemTimeoutMs` }));
      }
      if (!MAP_FAILURE_STRATEGIES.has(config.failureStrategy)) {
        errors.push(issue("INVALID_MAP_FAILURE_STRATEGY", "Map failureStrategy 必须是 fail、skip 或 collect", { nodeId, field: `${field}.config.failureStrategy` }));
      }
    }
  });

  nodes.forEach((node, index) => {
    if (!isRecord(node) || !Array.isArray(node.dependsOn)) return;
    const seen = new Set();
    node.dependsOn.forEach((dependency, dependencyIndex) => {
      const field = `nodes[${index}].dependsOn[${dependencyIndex}]`;
      if (typeof dependency !== "string" || !ID_PATTERN.test(dependency) || RESERVED_IDS.has(dependency)) {
        errors.push(issue("INVALID_DEPENDENCY_ID", "依赖 id 格式非法", { nodeId: node.id, field }));
        return;
      }
      if (dependency === node.id) {
        errors.push(issue("SELF_DEPENDENCY", "节点不能依赖自身", { nodeId: node.id, field }));
      }
      if (seen.has(dependency)) {
        errors.push(issue("DUPLICATE_DEPENDENCY", `依赖重复: ${dependency}`, { nodeId: node.id, field }));
      }
      seen.add(dependency);
      if (!nodeIds.has(dependency)) {
        errors.push(issue("MISSING_DEPENDENCY", `依赖节点不存在: ${dependency}`, { nodeId: node.id, field }));
      }
    });
  });

  const edgeIds = new Set();
  const edgeKeys = new Set();
  const adjacency = new Map([...nodeIds].map((id) => [id, new Set()]));
  const indegree = new Map([...nodeIds].map((id) => [id, 0]));
  const outdegree = new Map([...nodeIds].map((id) => [id, 0]));
  const addGraphEdge = (from, to) => {
    if (!adjacency.has(from) || !adjacency.has(to)) return;
    if (!adjacency.get(from).has(to)) {
      adjacency.get(from).add(to);
      indegree.set(to, indegree.get(to) + 1);
      outdegree.set(from, outdegree.get(from) + 1);
    }
  };

  for (const node of nodes) {
    if (isRecord(node) && Array.isArray(node.dependsOn)) {
      for (const dependency of node.dependsOn) addGraphEdge(dependency, node.id);
    }
  }

  edges.forEach((edge, index) => {
    const field = `edges[${index}]`;
    const edgeId = isRecord(edge) && typeof edge.id === "string" ? edge.id : null;
    const nodeId = isRecord(edge) && typeof edge.from === "string" ? edge.from : null;
    if (!isRecord(edge)) {
      errors.push(issue("INVALID_EDGE", "边必须是对象", { field }));
      return;
    }
    if (typeof edge.id !== "string" || !ID_PATTERN.test(edge.id) || RESERVED_IDS.has(edge.id)) {
      errors.push(issue("INVALID_EDGE_ID", "边 id 格式非法或使用了保留字", { nodeId, edgeId, field: `${field}.id` }));
    } else if (edgeIds.has(edge.id)) {
      errors.push(issue("DUPLICATE_EDGE_ID", `边 id 重复: ${edge.id}`, { nodeId, edgeId, field: `${field}.id` }));
    } else {
      edgeIds.add(edge.id);
    }
    if (!nodeIds.has(edge.from)) {
      errors.push(issue("MISSING_EDGE_SOURCE", `边起点不存在: ${String(edge.from)}`, { nodeId, edgeId, field: `${field}.from` }));
    }
    if (!nodeIds.has(edge.to)) {
      errors.push(issue("MISSING_EDGE_TARGET", `边终点不存在: ${String(edge.to)}`, { nodeId, edgeId, field: `${field}.to` }));
    }
    if (edge.from === edge.to) {
      errors.push(issue("SELF_DEPENDENCY", "边不能连接节点自身", { nodeId, edgeId, field }));
    }
    if (!EDGE_KINDS.has(edge.kind)) {
      errors.push(issue("INVALID_EDGE_KIND", "边 kind 必须是 depends、condition 或 loop", { nodeId, edgeId, field: `${field}.kind` }));
    }
    const key = `${String(edge.from)}\u0000${String(edge.to)}\u0000${String(edge.kind)}`;
    if (edgeKeys.has(key)) {
      errors.push(issue("DUPLICATE_EDGE", "起点、终点和 kind 相同的边重复", { nodeId, edgeId, field }));
    }
    edgeKeys.add(key);

    if (edge.kind === "condition" || edge.kind === "loop") {
      validateCondition(edge.condition, errors, { nodeId, edgeId, field: `${field}.condition` });
    } else if (edge.condition !== undefined && edge.condition !== null) {
      warnings.push(issue("CONDITION_IGNORED", "depends 边上的 condition 不会生效", { nodeId, edgeId, field: `${field}.condition` }));
    }
    if (edge.kind === "loop") {
      if (!Number.isInteger(edge.maxIterations) || edge.maxIterations < 1 || edge.maxIterations > 100) {
        errors.push(issue("INVALID_LOOP_ITERATIONS", "Loop maxIterations 必须是 1–100 的整数", { nodeId, edgeId, field: `${field}.maxIterations` }));
      }
    } else {
      addGraphEdge(edge.from, edge.to);
    }
  });

  const visiting = new Set();
  const visited = new Set();
  const visit = (id, path, edgeId = null) => {
    if (visiting.has(id)) {
      errors.push(issue("CYCLE", `普通依赖存在环: ${[...path, id].join(" -> ")}`, { nodeId: id, edgeId, field: "edges" }));
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of adjacency.get(id) ?? []) visit(next, [...path, id], edgeId);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of nodeIds) visit(id, [], null);

  const canReach = (from, target) => {
    const pending = [from];
    const seen = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      pending.push(...(adjacency.get(current) ?? []));
    }
    return false;
  };
  for (const edge of edges) {
    if (isRecord(edge) && edge.kind === "loop" && nodeIds.has(edge.from) && nodeIds.has(edge.to) && !canReach(edge.to, edge.from)) {
      errors.push(issue("LOOP_NOT_BACK_EDGE", "Loop 必须是普通图中可返回起点的回边", { nodeId: edge.from, edgeId: edge.id, field: "edges" }));
    }
  }

  if (nodeIds.size && ![...indegree.values()].some((value) => value === 0)) {
    errors.push(issue("NO_ENTRY", "普通图至少需要一个入口节点", { field: "nodes" }));
  }
  if (nodeIds.size && ![...outdegree.values()].some((value) => value === 0)) {
    errors.push(issue("NO_EXIT", "普通图至少需要一个出口节点", { field: "nodes" }));
  }

  return { valid: errors.length === 0, errors, warnings, nodeCount, typeCounts };
}

function validateSchemaValue(schema, value, { field = "value", code = "SCHEMA_VALIDATION_FAILED" } = {}) {
  if (typeof schema !== "boolean" && !isRecord(schema)) {
    return { valid: false, errors: [issue(code, "JSON Schema 无效", { field })] };
  }
  const ajv = createAjv();
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (error) {
    return { valid: false, errors: [issue(code, `JSON Schema 无法编译: ${error.message}`, { field })] };
  }
  const valid = Boolean(validate(value));
  return {
    valid,
    errors: valid ? [] : (validate.errors ?? []).map((error) => issue(code, error.message ?? "数据不符合 Schema", {
      field: `${field}${error.instancePath ?? ""}`,
    })),
  };
}

module.exports = { validateDefinition, validateSchemaValue, permissionTokens, normalizePermissionToken };
