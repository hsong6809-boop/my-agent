import {
  DEFAULT_MAX_PARALLEL,
  DEFAULT_MAP_MAX_ITEMS,
  EDGE_KINDS,
  MAX_MAP_CONCURRENCY,
  MAX_MAP_ITEMS,
  MAX_MAP_TIMEOUT_MS,
  NODE_TYPES,
} from "./chain-model.js";

const MAX_PARALLEL = 16;
const MAX_LOOP_ITERATIONS = 1000;
const CONDITION_OPERATORS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "notIn",
  "exists",
  "truthy",
  "falsy",
  "contains",
]);
const FAILURE_POLICIES = new Set(["fail-fast", "continue", "collect"]);
const MERGE_RULES = new Set(["array", "object", "keyed", "concat", "collect"]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

function issue(code, message, { nodeId = null, edgeId = null, path = null } = {}) {
  return { code, message, nodeId, edgeId, path };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function safePath(path) {
  if (!isNonEmptyString(path)) return false;
  const segments = path.split(".");
  return segments.every((segment) => /^[A-Za-z0-9_-]+$/.test(segment)
    && !["__proto__", "prototype", "constructor"].includes(segment));
}

export function validateSchema(schema, path = "schema") {
  const errors = [];
  const visit = (value, location, depth) => {
    if (value === true) return;
    if (!isRecord(value)) {
      errors.push(issue("INVALID_SCHEMA", "JSON Schema 必须是对象或布尔值", { path: location }));
      return;
    }
    if (depth > 32) {
      errors.push(issue("INVALID_SCHEMA", "JSON Schema 嵌套过深", { path: location }));
      return;
    }
    if (value.type !== undefined) {
      const types = Array.isArray(value.type) ? value.type : [value.type];
      if (!types.length || types.some((type) => !SCHEMA_TYPES.has(type))) {
        errors.push(issue("INVALID_SCHEMA", "JSON Schema type 无效", { path: `${location}.type` }));
      }
    }
    if (value.required !== undefined
      && (!Array.isArray(value.required) || value.required.some((key) => !isNonEmptyString(key)))) {
      errors.push(issue("INVALID_SCHEMA", "required 必须是非空字符串数组", { path: `${location}.required` }));
    }
    if (value.properties !== undefined) {
      if (!isRecord(value.properties)) {
        errors.push(issue("INVALID_SCHEMA", "properties 必须是对象", { path: `${location}.properties` }));
      } else {
        for (const [key, child] of Object.entries(value.properties)) visit(child, `${location}.properties.${key}`, depth + 1);
      }
    }
    if (value.items !== undefined) visit(value.items, `${location}.items`, depth + 1);
    if (value.additionalProperties !== undefined && typeof value.additionalProperties !== "boolean") {
      visit(value.additionalProperties, `${location}.additionalProperties`, depth + 1);
    }
    for (const keyword of ["allOf", "anyOf", "oneOf"]) {
      if (value[keyword] !== undefined) {
        if (!Array.isArray(value[keyword]) || !value[keyword].length) {
          errors.push(issue("INVALID_SCHEMA", `${keyword} 必须是非空 Schema 数组`, { path: `${location}.${keyword}` }));
        } else {
          value[keyword].forEach((child, index) => visit(child, `${location}.${keyword}.${index}`, depth + 1));
        }
      }
    }
    if (value.not !== undefined) visit(value.not, `${location}.not`, depth + 1);
    if (value.enum !== undefined && (!Array.isArray(value.enum) || !value.enum.length)) {
      errors.push(issue("INVALID_SCHEMA", "enum 必须是非空数组", { path: `${location}.enum` }));
    }
    if (value.pattern !== undefined) {
      if (typeof value.pattern !== "string") {
        errors.push(issue("INVALID_SCHEMA", "pattern 必须是字符串", { path: `${location}.pattern` }));
      } else {
        try {
          new RegExp(value.pattern);
        } catch {
          errors.push(issue("INVALID_SCHEMA", "pattern 不是合法正则表达式", { path: `${location}.pattern` }));
        }
      }
    }
  };
  visit(schema, path, 0);
  return errors;
}

function valueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function equal(left, right) {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => equal(item, right[index]));
  }
  if (typeof left === "object") {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]));
  }
  return false;
}

function validateAgainstSchema(value, schema, location, errors, rootSchema, depth = 0, refs = new Set()) {
  if (depth > 64) {
    errors.push(issue("INVALID_SCHEMA", "JSON Schema 求值嵌套过深", { path: location }));
    return;
  }
  if (schema === true) return;
  if (schema === false) {
    errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "值不能通过 false Schema", { path: location }));
    return;
  }
  if (!isRecord(schema)) return;
  if (schema.$ref && typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
    const refKey = `${schema.$ref}:${location}`;
    if (refs.has(refKey)) {
      errors.push(issue("INVALID_SCHEMA", "JSON Schema 存在无法终止的递归引用", { path: location }));
      return;
    }
    const nextRefs = new Set(refs);
    nextRefs.add(refKey);
    const target = schema.$ref.slice(2).split("/").reduce((current, key) => current?.[key], rootSchema);
    if (target !== undefined) validateAgainstSchema(value, target, location, errors, rootSchema, depth + 1, nextRefs);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = valueType(value);
    const matches = types.some((type) => type === "integer"
      ? Number.isInteger(value)
      : type === "number"
        ? typeof value === "number" && Number.isFinite(value)
        : type === actual);
    if (!matches) errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `期望 ${types.join("|")}，实际为 ${actual}`, { path: location }));
  }
  if (Object.hasOwn(schema, "const") && !equal(value, schema.const)) {
    errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "值与 const 不一致", { path: location }));
  }
  if (schema.enum && !schema.enum.some((item) => equal(value, item))) {
    errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "值不在 enum 中", { path: location }));
  }
  if (schema.allOf) schema.allOf.forEach((child) => validateAgainstSchema(value, child, location, errors, rootSchema, depth + 1, refs));
  if (schema.anyOf && !schema.anyOf.some((child) => {
    const childErrors = [];
    validateAgainstSchema(value, child, location, childErrors, rootSchema, depth + 1, refs);
    return childErrors.length === 0;
  })) errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "值不满足 anyOf", { path: location }));
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((child) => {
      const childErrors = [];
      validateAgainstSchema(value, child, location, childErrors, rootSchema, depth + 1, refs);
      return childErrors.length === 0;
    }).length;
    if (matches !== 1) errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "值必须且只能满足一个 oneOf Schema", { path: location }));
  }
  if (schema.not) {
    const childErrors = [];
    validateAgainstSchema(value, schema.not, location, childErrors, rootSchema, depth + 1, refs);
    if (!childErrors.length) errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "值不能满足 not Schema", { path: location }));
  }
  if (isRecord(value)) {
    if (schema.required) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `缺少必填字段 ${key}`, { path: `${location}.${key}` }));
      }
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) validateAgainstSchema(value[key], child, `${location}.${key}`, errors, rootSchema, depth + 1, refs);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties ?? {}, key)) {
          errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `不允许字段 ${key}`, { path: `${location}.${key}` }));
        }
      }
    } else if (isRecord(schema.additionalProperties)) {
      for (const [key, item] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties ?? {}, key)) {
          validateAgainstSchema(item, schema.additionalProperties, `${location}.${key}`, errors, rootSchema, depth + 1, refs);
        }
      }
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `数组至少需要 ${schema.minItems} 项`, { path: location }));
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `数组最多允许 ${schema.maxItems} 项`, { path: location }));
    }
    if (schema.items) value.forEach((item, index) => validateAgainstSchema(item, schema.items, `${location}.${index}`, errors, rootSchema));
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `字符串长度至少为 ${schema.minLength}`, { path: location }));
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `字符串长度至多为 ${schema.maxLength}`, { path: location }));
    }
    if (schema.pattern) {
      const pattern = new RegExp(schema.pattern);
      if (!pattern.test(value)) errors.push(issue("OUTPUT_SCHEMA_MISMATCH", "字符串不匹配 pattern", { path: location }));
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `数值不能小于 ${schema.minimum}`, { path: location }));
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(issue("OUTPUT_SCHEMA_MISMATCH", `数值不能大于 ${schema.maximum}`, { path: location }));
    }
  }
}

export function validateValue(value, schema) {
  if (!isRecord(schema) && typeof schema !== "boolean") {
    return [issue("INVALID_SCHEMA", "JSON Schema 必须是对象或布尔值")];
  }
  const errors = [];
  validateAgainstSchema(value, schema, "$", errors, schema);
  return errors;
}

export function isStructuredCondition(condition) {
  if (!isRecord(condition)) return false;
  const keys = Object.keys(condition);
  if (keys.some((key) => !["path", "field", "operator", "op", "value", "equals", "all", "any", "not"].includes(key))) return false;
  if (keys.some((key) => ["all", "any", "not"].includes(key))) {
    if (keys.length !== 1) return false;
    if (keyIsNot(condition)) return isStructuredCondition(condition.not);
    const children = condition.all ?? condition.any;
    return Array.isArray(children) && children.length > 0 && children.every(isStructuredCondition);
  }
  const path = condition.path ?? condition.field;
  if (!safePath(path)) return false;
  const operator = condition.operator ?? condition.op ?? (Object.hasOwn(condition, "equals") ? "eq" : "eq");
  if (!CONDITION_OPERATORS.has(operator)) return false;
  if (["gt", "gte", "lt", "lte", "in", "notIn", "contains", "eq", "neq"].includes(operator)
    && !Object.hasOwn(condition, "value") && !Object.hasOwn(condition, "equals")) return false;
  return !containsFunction(condition.value);
}

function keyIsNot(condition) {
  return Object.hasOwn(condition, "not");
}

function containsFunction(value) {
  if (typeof value === "function") return true;
  if (value === null || typeof value !== "object") return false;
  return Object.values(value).some(containsFunction);
}

function readPath(value, path) {
  if (!safePath(path)) return undefined;
  return path.split(".").reduce((current, key) => {
    if (current === null || current === undefined || !Object.hasOwn(Object(current), key)) return undefined;
    return current[key];
  }, value);
}

export function evaluateCondition(condition, context, relativeTo = "output") {
  if (!isStructuredCondition(condition)) throw new Error("条件必须是受支持的结构化条件");
  if (Object.hasOwn(condition, "not")) return !evaluateCondition(condition.not, context, relativeTo);
  if (condition.all) return condition.all.every((child) => evaluateCondition(child, context, relativeTo));
  if (condition.any) return condition.any.some((child) => evaluateCondition(child, context, relativeTo));
  const rawPath = condition.path ?? condition.field;
  const rooted = ["input", "nodes", "outputs", "upstream", "output", "nodeRuns"].includes(rawPath.split(".")[0]);
  const path = rooted ? rawPath : `${relativeTo}.${rawPath}`;
  const actual = readPath(context, path);
  const expected = Object.hasOwn(condition, "value") ? condition.value : condition.equals;
  const operator = condition.operator ?? condition.op ?? "eq";
  switch (operator) {
    case "eq": return equal(actual, expected);
    case "neq": return !equal(actual, expected);
    case "gt": return actual > expected;
    case "gte": return actual >= expected;
    case "lt": return actual < expected;
    case "lte": return actual <= expected;
    case "in": return Array.isArray(expected) && expected.some((item) => equal(actual, item));
    case "notIn": return Array.isArray(expected) && !expected.some((item) => equal(actual, item));
    case "exists": return actual !== undefined;
    case "truthy": return Boolean(actual);
    case "falsy": return !actual;
    case "contains": return Array.isArray(actual)
      ? actual.some((item) => equal(item, expected))
      : typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
    default: throw new Error(`不支持的条件操作符: ${operator}`);
  }
}

function normalEdges(edges) {
  return edges.filter((edge) => edge.kind !== "loop");
}

function hasPath(byId, edges, from, to) {
  const queue = [from];
  const seen = new Set();
  while (queue.length) {
    const current = queue.shift();
    if (current === to) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of edges) {
      if (edge.from === current && byId.has(edge.to) && !seen.has(edge.to)) queue.push(edge.to);
    }
  }
  return false;
}

function findCycle(byId, edges) {
  const state = new Map();
  const trail = [];
  const visit = (nodeId) => {
    state.set(nodeId, 1);
    trail.push(nodeId);
    for (const edge of edges.filter((item) => item.from === nodeId && byId.has(item.to))) {
      if (state.get(edge.to) === 1) {
        const start = trail.indexOf(edge.to);
        return { nodes: [...trail.slice(start), edge.to], edgeId: edge.id };
      }
      if (!state.has(edge.to)) {
        const cycle = visit(edge.to);
        if (cycle) return cycle;
      }
    }
    trail.pop();
    state.set(nodeId, 2);
    return null;
  };
  for (const nodeId of byId.keys()) {
    if (!state.has(nodeId)) {
      const cycle = visit(nodeId);
      if (cycle) return cycle;
    }
  }
  return null;
}

function validateMap(node, byId, errors, warnings) {
  const config = node.config;
  for (const key of ["maxItems", "concurrency", "timeout", "failurePolicy", "mergeRule"]) {
    if (config[key] === undefined) errors.push(issue("MAP_CONFIG_REQUIRED", `Map 必须配置 ${key}`, { nodeId: node.id, path: `config.${key}` }));
  }
  if (!Number.isInteger(config.maxItems) || config.maxItems < 1 || config.maxItems > MAX_MAP_ITEMS) {
    errors.push(issue("MAP_MAX_ITEMS", `Map maxItems 必须是 1～${MAX_MAP_ITEMS} 的整数`, { nodeId: node.id, path: "config.maxItems" }));
  }
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > MAX_MAP_CONCURRENCY) {
    errors.push(issue("MAP_CONCURRENCY", `Map concurrency 必须是 1～${MAX_MAP_CONCURRENCY} 的整数`, { nodeId: node.id, path: "config.concurrency" }));
  } else if (Number.isInteger(config.maxItems) && config.concurrency > config.maxItems) {
    errors.push(issue("MAP_CONCURRENCY", "Map concurrency 不能大于 maxItems", { nodeId: node.id, path: "config.concurrency" }));
  }
  if (!Number.isFinite(config.timeout) || config.timeout <= 0 || config.timeout > MAX_MAP_TIMEOUT_MS) {
    errors.push(issue("MAP_TIMEOUT", `Map 单项 timeout 必须大于 0 且不超过 ${MAX_MAP_TIMEOUT_MS}ms`, { nodeId: node.id, path: "config.timeout" }));
  }
  if (!FAILURE_POLICIES.has(config.failurePolicy)) {
    errors.push(issue("MAP_FAILURE_POLICY", "Map failurePolicy 必须是 fail-fast、continue 或 collect", { nodeId: node.id, path: "config.failurePolicy" }));
  }
  if (!MERGE_RULES.has(config.mergeRule)) {
    errors.push(issue("MAP_MERGE_RULE", "Map mergeRule 无效", { nodeId: node.id, path: "config.mergeRule" }));
  }
  if (config.listSource !== undefined) {
    const source = typeof config.listSource === "string" ? config.listSource : config.listSource;
    const path = typeof source === "string" ? source : source?.path;
    if (!safePath(path)) errors.push(issue("MAP_LIST_SOURCE", "Map listSource 必须使用结构化字段路径", { nodeId: node.id, path: "config.listSource" }));
    if (isRecord(source) && source.nodeId !== undefined && !byId.has(source.nodeId)) {
      errors.push(issue("MAP_LIST_SOURCE", `Map 列表来源节点不存在: ${source.nodeId}`, { nodeId: node.id, path: "config.listSource.nodeId" }));
    }
  } else if (!Array.isArray(config.items)) {
    errors.push(issue("MAP_LIST_SOURCE", "Map 必须配置 listSource 或静态 items", { nodeId: node.id, path: "config.listSource" }));
  }
  const subflow = config.subflow;
  let selectedIds = null;
  if (Array.isArray(subflow) && subflow.every((id) => typeof id === "string")) selectedIds = subflow;
  if (isRecord(subflow) && Array.isArray(subflow.nodeIds)) selectedIds = subflow.nodeIds;
  if (isRecord(subflow) && typeof subflow.nodeId === "string") selectedIds = [subflow.nodeId];
  if (selectedIds) {
    if (!selectedIds.length) errors.push(issue("MAP_SUBFLOW_EMPTY", "Map 子流程不能为空", { nodeId: node.id, path: "config.subflow" }));
    for (const id of selectedIds) {
      if (!byId.has(id)) errors.push(issue("MAP_SUBFLOW_NODE", `Map 子流程节点不存在: ${id}`, { nodeId: node.id, path: "config.subflow" }));
    }
  } else if (Array.isArray(subflow) && subflow.every(isRecord)) {
    const nested = validateChainDefinition({ name: `${node.name}-map`, nodes: subflow, edges: config.subflowEdges ?? [] }, { nested: true });
    errors.push(...nested.errors.map((item) => ({ ...item, nodeId: item.nodeId ?? node.id })));
    warnings.push(...nested.warnings.map((item) => ({ ...item, nodeId: item.nodeId ?? node.id })));
  } else if (isRecord(subflow) && Array.isArray(subflow.nodes)) {
    const nested = validateChainDefinition({ ...subflow, name: subflow.name ?? `${node.name}-map` }, { nested: true });
    errors.push(...nested.errors.map((item) => ({ ...item, nodeId: item.nodeId ?? node.id })));
    warnings.push(...nested.warnings.map((item) => ({ ...item, nodeId: item.nodeId ?? node.id })));
  } else if (!(isRecord(subflow) && (isNonEmptyString(subflow.versionId) || isNonEmptyString(subflow.chainVersionId)))) {
    errors.push(issue("MAP_SUBFLOW_REQUIRED", "Map 必须引用当前链路节点或固定子链路版本", { nodeId: node.id, path: "config.subflow" }));
  }
  if (config.maxItems === undefined && config.concurrency === undefined) {
    warnings.push(issue("MAP_DEFAULT_LIMIT", `未配置展开上限时仍受 ${DEFAULT_MAP_MAX_ITEMS} 项安全上限约束`, { nodeId: node.id }));
  }
}

export function validateChainDefinition(definition, options = {}) {
  const errors = [];
  const warnings = [];
  if (!isRecord(definition)) {
    return { valid: false, errors: [issue("INVALID_DEFINITION", "链路定义必须是对象")], warnings };
  }
  if (!isNonEmptyString(definition.name)) errors.push(issue("INVALID_NAME", "链路名称不能为空"));
  for (const key of ["inputSchema", "outputSchema"]) {
    if (definition[key] !== undefined) {
      errors.push(...validateSchema(definition[key], key).map((item) => ({ ...item, path: item.path })));
    }
  }
  if (!Array.isArray(definition.nodes) || !definition.nodes.length) {
    errors.push(issue("EMPTY_CHAIN", "链路至少需要一个节点"));
  }
  const rawNodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  if (rawNodes.length > 200) errors.push(issue("TOO_MANY_NODES", "链路最多支持 200 个节点"));
  const byId = new Map();
  for (const [index, node] of rawNodes.entries()) {
    if (!isRecord(node)) {
      errors.push(issue("INVALID_NODE", `第 ${index + 1} 个节点不是有效对象`, { path: `nodes.${index}` }));
      continue;
    }
    if (!isNonEmptyString(node.id)) {
      errors.push(issue("INVALID_NODE_ID", "节点 ID 必须是非空字符串", { path: `nodes.${index}.id` }));
      continue;
    }
    if (byId.has(node.id)) errors.push(issue("DUPLICATE_NODE_ID", `节点 ID 重复: ${node.id}`, { nodeId: node.id }));
    byId.set(node.id, node);
    if (!isNonEmptyString(node.name)) errors.push(issue("INVALID_NODE_NAME", "节点名称不能为空", { nodeId: node.id }));
    if (!NODE_TYPES.includes(node.type)) errors.push(issue("UNKNOWN_NODE_TYPE", `不支持的节点类型: ${node.type}`, { nodeId: node.id }));
    if (!isRecord(node.config)) errors.push(issue("INVALID_NODE_CONFIG", "节点 config 必须是对象", { nodeId: node.id }));
    for (const key of ["inputSchema", "outputSchema"]) {
      if (node[key] !== undefined) errors.push(...validateSchema(node[key], `nodes.${node.id}.${key}`).map((item) => ({ ...item, nodeId: node.id })));
    }
    if (node.timeout !== undefined && (!Number.isFinite(node.timeout) || node.timeout <= 0)) {
      errors.push(issue("INVALID_TIMEOUT", "节点 timeout 必须是正数（毫秒）", { nodeId: node.id }));
    }
    if (node.retries !== undefined && (!Number.isInteger(node.retries) || node.retries < 0 || node.retries > 10)) {
      errors.push(issue("INVALID_RETRIES", "节点 retries 必须是 0～10 的整数", { nodeId: node.id }));
    }
    if (node.permissions !== undefined && (!Array.isArray(node.permissions) || node.permissions.some((item) => !isNonEmptyString(item)))) {
      errors.push(issue("INVALID_PERMISSIONS", "节点权限必须是非空字符串数组", { nodeId: node.id }));
    }
    if (node.dependsOn !== undefined && (!Array.isArray(node.dependsOn) || node.dependsOn.some((id) => !isNonEmptyString(id)))) {
      errors.push(issue("INVALID_DEPENDENCIES", "dependsOn 必须是节点 ID 数组", { nodeId: node.id }));
    }
    if (node.type === "script") {
      const sandbox = node.config?.sandbox ?? {};
      const elevated = [
        ["network", "script.network"],
        ["environment", "script.environment"],
        ["projectWrite", "script.projectWrite"],
      ].filter(([key]) => sandbox[key] === true);
      for (const [key, permission] of elevated) {
        if (!node.permissions?.includes(permission)) {
          errors.push(issue("SCRIPT_PERMISSION_REQUIRED", `Script 启用 ${key} 前必须声明 ${permission} 权限`, { nodeId: node.id, path: `config.sandbox.${key}` }));
        }
      }
      if (elevated.length) warnings.push(issue("SCRIPT_PRIVILEGE_REVIEW", "Script 包含权限提升，固定前需要用户确认", { nodeId: node.id }));
    }
    if (node.type === "subchain") {
      const versionId = node.config?.chainVersionId ?? node.config?.versionId;
      if (!isNonEmptyString(versionId)) errors.push(issue("SUBCHAIN_VERSION_REQUIRED", "Subchain 必须固定 chainVersionId", { nodeId: node.id }));
    }
    if (node.type === "agent" && !isNonEmptyString(node.config?.model)) {
      warnings.push(issue("AGENT_MODEL_UNSPECIFIED", "Agent 未固定模型版本", { nodeId: node.id }));
    }
  }

  for (const node of byId.values()) {
    if (node.type === "map" && isRecord(node.config)) validateMap(node, byId, errors, warnings);
  }

  const rawEdges = definition.edges === undefined ? [] : definition.edges;
  if (!Array.isArray(rawEdges)) {
    errors.push(issue("INVALID_EDGES", "edges 必须是数组"));
  }
  const edges = Array.isArray(rawEdges) ? rawEdges : [];
  const edgeIds = new Set();
  const validEdges = [];
  for (const [index, edge] of edges.entries()) {
    if (!isRecord(edge)) {
      errors.push(issue("INVALID_EDGE", `第 ${index + 1} 条边不是有效对象`, { path: `edges.${index}` }));
      continue;
    }
    if (!isNonEmptyString(edge.id)) {
      errors.push(issue("INVALID_EDGE_ID", "边 ID 必须是非空字符串", { path: `edges.${index}.id` }));
      continue;
    }
    if (edgeIds.has(edge.id)) errors.push(issue("DUPLICATE_EDGE_ID", `边 ID 重复: ${edge.id}`, { edgeId: edge.id }));
    edgeIds.add(edge.id);
    if (!byId.has(edge.from)) errors.push(issue("MISSING_EDGE_SOURCE", `边来源节点不存在: ${edge.from}`, { edgeId: edge.id, nodeId: edge.from }));
    if (!byId.has(edge.to)) errors.push(issue("MISSING_EDGE_TARGET", `边目标节点不存在: ${edge.to}`, { edgeId: edge.id, nodeId: edge.to }));
    if (!EDGE_KINDS.includes(edge.kind)) errors.push(issue("UNKNOWN_EDGE_KIND", `不支持的边类型: ${edge.kind}`, { edgeId: edge.id }));
    if (edge.kind === "condition" && !isStructuredCondition(edge.condition)) {
      errors.push(issue("INVALID_CONDITION", "条件边必须使用结构化条件", { edgeId: edge.id, nodeId: edge.to }));
    }
    if (edge.kind === "loop") {
      if (!isStructuredCondition(edge.condition)) errors.push(issue("LOOP_CONDITION_REQUIRED", "Loop 必须配置结构化退出条件", { edgeId: edge.id, nodeId: edge.to }));
      if (!Number.isInteger(edge.maxIterations) || edge.maxIterations < 1 || edge.maxIterations > MAX_LOOP_ITERATIONS) {
        errors.push(issue("LOOP_MAX_ITERATIONS", `Loop maxIterations 必须是 1～${MAX_LOOP_ITERATIONS} 的整数`, { edgeId: edge.id, nodeId: edge.to }));
      }
    }
    if (byId.has(edge.from) && byId.has(edge.to) && EDGE_KINDS.includes(edge.kind)) validEdges.push(edge);
  }

  for (const node of byId.values()) {
    const dependencies = Array.isArray(node.dependsOn) ? node.dependsOn : [];
    const seen = new Set();
    for (const dependency of dependencies) {
      if (seen.has(dependency)) errors.push(issue("DUPLICATE_DEPENDENCY", `重复依赖: ${dependency}`, { nodeId: node.id }));
      seen.add(dependency);
      if (dependency === node.id) errors.push(issue("SELF_DEPENDENCY", "节点不能依赖自己", { nodeId: node.id }));
      if (!byId.has(dependency)) errors.push(issue("MISSING_DEPENDENCY", `依赖节点不存在: ${dependency}`, { nodeId: node.id }));
    }
  }

  const implicitEdges = [];
  for (const node of byId.values()) {
    if (!Array.isArray(node.dependsOn)) continue;
    for (const dependency of node.dependsOn) {
      if (byId.has(dependency)) implicitEdges.push({ id: `dependsOn:${dependency}:${node.id}`, from: dependency, to: node.id, kind: "dependency" });
    }
  }
  const forwardEdges = [...normalEdges(validEdges), ...implicitEdges];
  const cycle = findCycle(byId, forwardEdges);
  if (cycle) errors.push(issue("CYCLE", `普通依赖禁止成环: ${cycle.nodes.join(" → ")}`, { nodeId: cycle.nodes[0], edgeId: cycle.edgeId }));
  for (const edge of validEdges.filter((item) => item.kind === "loop")) {
    if (!hasPath(byId, forwardEdges, edge.to, edge.from)) {
      errors.push(issue("LOOP_NOT_BACK_EDGE", "Loop 必须是可沿普通依赖回到来源节点的回边", { edgeId: edge.id, nodeId: edge.to }));
    }
  }

  const incoming = new Map([...byId.keys()].map((id) => [id, []]));
  const outgoing = new Map([...byId.keys()].map((id) => [id, []]));
  for (const edge of forwardEdges) {
    incoming.get(edge.to).push(edge);
    outgoing.get(edge.from).push(edge);
  }
  const roots = [...byId.keys()].filter((id) => incoming.get(id).length === 0);
  const terminals = [...byId.keys()].filter((id) => outgoing.get(id).length === 0);
  if (byId.size && !roots.length) errors.push(issue("NO_ENTRY", "普通依赖图没有入口节点"));
  if (byId.size && !terminals.length) errors.push(issue("NO_EXIT", "普通依赖图没有出口节点"));
  const reachable = new Set();
  const queue = [...roots];
  while (queue.length) {
    const id = queue.shift();
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const edge of outgoing.get(id) ?? []) queue.push(edge.to);
  }
  for (const id of byId.keys()) {
    if (!reachable.has(id)) warnings.push(issue("UNREACHABLE_NODE", "节点不能从入口沿普通依赖到达", { nodeId: id }));
  }

  const maxParallel = options.maxParallel ?? definition.maxParallel ?? DEFAULT_MAX_PARALLEL;
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > MAX_PARALLEL) {
    errors.push(issue("INVALID_CONCURRENCY", `链路并行上限必须是 1～${MAX_PARALLEL} 的整数`));
  }
  if (!Array.isArray(definition.tests ?? [])) errors.push(issue("INVALID_TESTS", "tests 必须是数组"));
  if ((definition.tests ?? []).length === 0 && !options.nested) warnings.push(issue("NO_TESTS", "链路尚未配置标准测试用例"));
  if (!isRecord(definition.acceptance ?? {})) errors.push(issue("INVALID_ACCEPTANCE", "acceptance 必须是对象"));
  const minPassRate = definition.acceptance?.minPassRate;
  if (minPassRate !== undefined && (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1)) {
    errors.push(issue("INVALID_PASS_RATE", "最低通过率必须是 0～1 的数值"));
  }
  return { valid: errors.length === 0, errors, warnings };
}

export const validateChain = validateChainDefinition;
