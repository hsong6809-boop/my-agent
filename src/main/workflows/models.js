const { createHash } = require("crypto");
const Ajv = require("ajv").default;
const { RuntimeError, errorRecord } = require("../runtime/errors");

const WORKFLOW_SCHEMA_VERSION = 1;
const DEFINITION_STATUSES = Object.freeze(["draft", "active", "archived"]);
const WORKFLOW_RUN_STATUSES = Object.freeze([
  "queued",
  "running",
  "recovering",
  "needs_confirmation",
  "succeeded",
  "failed",
  "cancelled",
]);
const WORKFLOW_NODE_STATUSES = Object.freeze([
  "pending",
  "queued",
  "running",
  "waiting_permission",
  "retrying",
  "needs_confirmation",
  "succeeded",
  "failed",
  "cancelled",
]);
const TERMINAL_RUN_STATUSES = Object.freeze(["succeeded", "failed", "cancelled"]);
const TERMINAL_NODE_STATUSES = Object.freeze(["succeeded", "failed", "cancelled"]);
const RESERVATION_STATUSES = Object.freeze(["reserved", "settled", "released"]);
const DEFAULT_WORKFLOW_BUDGET = Object.freeze({
  maxSteps: 50,
  maxDurationMs: 60 * 60 * 1000,
  maxTokens: 1_000_000,
  maxCostUsd: 10,
  maxParallel: 2,
});
const DEFAULT_NODE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_INPUT_BYTES = 64 * 1024;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const FORBIDDEN_FIELDS = new Set(["__proto__", "prototype", "constructor"]);

const WORKFLOW_DEFINITION_SCHEMA = Object.freeze({
  type: "object",
  required: ["schemaVersion", "id", "projectId", "name", "version", "status", "nodes", "budget", "createdAt", "updatedAt"],
  properties: {
    schemaVersion: { const: WORKFLOW_SCHEMA_VERSION },
    id: { type: "string", pattern: ID_PATTERN.source },
    projectId: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    description: { type: "string" },
    version: { type: "integer", minimum: 1 },
    status: { enum: DEFINITION_STATUSES },
    maxInputBytes: { type: "integer", minimum: 1 },
    failFast: { type: "boolean" },
    nodes: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["id", "title", "agentName", "prompt", "dependsOn", "inputFrom", "retry", "timeoutMs", "budget"],
        properties: {
          id: { type: "string", pattern: ID_PATTERN.source },
          title: { type: "string", minLength: 1 },
          agentName: { type: "string", minLength: 1 },
          prompt: { type: "string", minLength: 1 },
          dependsOn: { type: "array", items: { type: "string" }, uniqueItems: true },
          inputFrom: { type: "array", items: { type: "object", required: ["stepId", "path", "alias"] } },
          retry: { type: "object", required: ["maxAttempts", "backoffMs", "maxBackoffMs"] },
          timeoutMs: { type: "integer", minimum: 1 },
          budget: { type: "object" },
          idempotencyKey: { type: "string", minLength: 1 },
          outputSchema: {},
        },
      },
    },
    budget: {
      type: "object",
      required: ["maxSteps", "maxDurationMs", "maxTokens", "maxCostUsd", "maxParallel"],
    },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
});

const WORKFLOW_RUN_SCHEMA = Object.freeze({
  type: "object",
  required: [
    "schemaVersion",
    "id",
    "definitionId",
    "definitionVersion",
    "definitionHash",
    "projectId",
    "status",
    "input",
    "deadlineAt",
    "budget",
    "usage",
    "reservations",
    "nodes",
    "eventSeq",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    schemaVersion: { const: WORKFLOW_SCHEMA_VERSION },
    id: { type: "string", minLength: 1 },
    definitionId: { type: "string", minLength: 1 },
    definitionVersion: { type: "integer", minimum: 1 },
    definitionHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    projectId: { type: "string", minLength: 1 },
    status: { enum: WORKFLOW_RUN_STATUSES },
    input: {},
    deadlineAt: { type: "string", format: "date-time" },
    budget: { type: "object" },
    usage: { type: "object", required: ["steps", "totalTokens", "costUsd", "elapsedMs"] },
    reservations: { type: "array" },
    nodes: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["nodeId", "status", "attempt", "usage"],
        properties: {
          nodeId: { type: "string" },
          status: { enum: WORKFLOW_NODE_STATUSES },
          attempt: { type: "integer", minimum: 0 },
          launchKey: { type: ["string", "null"] },
          childTaskId: { type: ["string", "null"] },
          childSessionId: { type: ["string", "null"] },
          subagentId: { type: ["string", "null"] },
          inputSnapshot: {},
          inputHash: { type: ["string", "null"] },
          rawResult: {},
          output: {},
          resultHash: { type: ["string", "null"] },
          validation: {},
          error: {},
          usage: { type: "object" },
          startedAt: { type: ["string", "null"] },
          finishedAt: { type: ["string", "null"] },
        },
      },
    },
    eventSeq: { type: "integer", minimum: 0 },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
    startedAt: { type: ["string", "null"] },
    finishedAt: { type: ["string", "null"] },
    error: {},
  },
});

const WORKFLOW_RUN_TRANSITIONS = Object.freeze({
  queued: Object.freeze(["running", "recovering", "needs_confirmation", "succeeded", "failed", "cancelled"]),
  running: Object.freeze(["recovering", "needs_confirmation", "succeeded", "failed", "cancelled"]),
  recovering: Object.freeze(["running", "queued", "needs_confirmation", "succeeded", "failed", "cancelled"]),
  needs_confirmation: Object.freeze(["recovering", "running", "queued", "failed", "cancelled"]),
  succeeded: Object.freeze([]),
  failed: Object.freeze(["queued", "recovering"]),
  cancelled: Object.freeze([]),
});

const WORKFLOW_NODE_TRANSITIONS = Object.freeze({
  // failed 允许从 pending 直接进入：启动前失败（预算耗尽、输入快照构建失败）必须干净落地而不是破坏 run loop。
  pending: Object.freeze(["queued", "failed", "needs_confirmation", "cancelled"]),
  queued: Object.freeze(["running", "needs_confirmation", "failed", "cancelled"]),
  running: Object.freeze(["waiting_permission", "retrying", "needs_confirmation", "succeeded", "failed", "cancelled"]),
  waiting_permission: Object.freeze(["running", "retrying", "needs_confirmation", "succeeded", "failed", "cancelled"]),
  retrying: Object.freeze(["queued", "running", "needs_confirmation", "failed", "cancelled"]),
  needs_confirmation: Object.freeze(["queued", "running", "failed", "cancelled"]),
  succeeded: Object.freeze([]),
  failed: Object.freeze(["pending", "queued", "retrying", "needs_confirmation", "cancelled"]),
  // fail-fast 会把兄弟节点置为 cancelled；failed run 人工重跑时必须允许重置为 pending。
  cancelled: Object.freeze(["pending"]),
});

class WorkflowError extends RuntimeError {
  constructor(code, message, options = {}) {
    super(code, message, options);
    this.name = "WorkflowError";
  }
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/** @param {Date | string | number} [value] */
function iso(value = new Date()) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function hashJson(value) {
  const serialized = JSON.stringify(canonicalize(value === undefined ? { $undefined: true } : value));
  return createHash("sha256").update(serialized).digest("hex");
}

function workflowDefinitionHash(definition) {
  return hashJson({
    id: definition.id,
    projectId: definition.projectId,
    name: definition.name,
    description: definition.description,
    status: definition.status,
    nodes: definition.nodes,
    budget: definition.budget,
    maxInputBytes: definition.maxInputBytes,
    failFast: definition.failFast,
  });
}

function invalid(message, details) {
  return new WorkflowError("INVALID_WORKFLOW", message, { status: 400, details });
}

function requireRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(`${label} 必须是对象`);
  return value;
}

/** @param {{ pattern?: RegExp }} [options] */
function requireString(value, label, options = {}) {
  const { pattern } = options;
  if (typeof value !== "string" || !value.trim()) throw invalid(`${label} 不能为空`);
  if (pattern && !pattern.test(value)) throw invalid(`${label} 格式非法`);
  return value;
}

function nonNegative(value, fallback, label, { integer = false } = {}) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
    throw invalid(`${label} 必须是非负${integer ? "整数" : "有限数字"}`);
  }
  return value;
}

function positive(value, fallback, label, { integer = true } = {}) {
  const normalized = nonNegative(value, fallback, label, { integer });
  if (normalized < 1) throw invalid(`${label} 必须大于 0`);
  return normalized;
}

function normalizeWorkflowBudget(value = {}, fallback = DEFAULT_WORKFLOW_BUDGET) {
  const budget = requireRecord(value, "工作流预算");
  return {
    maxSteps: positive(budget.maxSteps, fallback.maxSteps, "budget.maxSteps"),
    maxDurationMs: positive(budget.maxDurationMs, fallback.maxDurationMs, "budget.maxDurationMs"),
    maxTokens: positive(budget.maxTokens, fallback.maxTokens, "budget.maxTokens"),
    maxCostUsd: positive(budget.maxCostUsd, fallback.maxCostUsd, "budget.maxCostUsd"),
    maxParallel: positive(budget.maxParallel, fallback.maxParallel, "budget.maxParallel"),
  };
}

function normalizeNodeBudget(value = {}) {
  const budget = requireRecord(value, "节点预算");
  const normalized = {};
  if (budget.maxSteps !== undefined) normalized.maxSteps = positive(budget.maxSteps, 1, "budget.maxSteps");
  if (budget.maxTokens !== undefined) normalized.maxTokens = positive(budget.maxTokens, 1, "budget.maxTokens");
  if (budget.maxCostUsd !== undefined) normalized.maxCostUsd = positive(budget.maxCostUsd, 1, "budget.maxCostUsd");
  return normalized;
}

function normalizeRetry(value = {}, idempotent = false) {
  const retry = requireRecord(value, "节点重试");
  return {
    maxAttempts: positive(retry.maxAttempts, idempotent ? 2 : 1, "retry.maxAttempts"),
    backoffMs: nonNegative(retry.backoffMs, 250, "retry.backoffMs"),
    maxBackoffMs: nonNegative(retry.maxBackoffMs, 5000, "retry.maxBackoffMs"),
  };
}

function parseJsonPath(path) {
  const original = path;
  if (typeof path !== "string" || !path) throw invalid("inputFrom.path 必须是非空字符串");
  let remaining = path;
  if (remaining === "$") return [];
  if (remaining.startsWith("$.")) remaining = remaining.slice(2);
  else if (remaining.startsWith("$")) throw invalid(`JSON path 格式非法: ${original}`);
  const segments = [];
  while (remaining) {
    if (remaining.startsWith("[")) {
      const match = remaining.match(/^\[(0|[1-9][0-9]*)\]/);
      if (!match) throw invalid(`JSON path 只支持非负数组索引: ${original}`);
      segments.push(Number(match[1]));
      remaining = remaining.slice(match[0].length);
    } else {
      const match = remaining.match(/^[^.[\]]+/);
      if (!match) throw invalid(`JSON path 格式非法: ${original}`);
      const field = match[0];
      if (!FIELD_PATTERN.test(field) || FORBIDDEN_FIELDS.has(field)) {
        throw invalid(`JSON path 只支持普通字段: ${original}`);
      }
      segments.push(field);
      remaining = remaining.slice(field.length);
    }
    if (!remaining) break;
    if (remaining.startsWith(".")) {
      remaining = remaining.slice(1);
      if (!remaining || remaining.startsWith(".")) throw invalid(`JSON path 格式非法: ${original}`);
    } else if (!remaining.startsWith("[")) {
      throw invalid(`JSON path 格式非法: ${original}`);
    }
  }
  if (!segments.length) throw invalid(`JSON path 格式非法: ${original}`);
  return segments;
}

function readJsonPath(value, path) {
  const segments = Array.isArray(path) ? path : parseJsonPath(path);
  let current = value;
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment >= current.length) return { found: false, value: undefined };
      current = current[segment];
    } else {
      if (!current || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, segment)) {
        return { found: false, value: undefined };
      }
      current = current[segment];
    }
  }
  return { found: true, value: current };
}

function getJsonPath(value, path) {
  const result = readJsonPath(value, path);
  if (!result.found) throw new WorkflowError("INPUT_PATH_NOT_FOUND", `JSON path 不存在: ${path}`, { status: 400 });
  return clone(result.value);
}

function assertNoRemoteRefs(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Object.hasOwn(value, "$ref") && (typeof value.$ref !== "string" || !value.$ref.startsWith("#"))) {
    throw invalid("outputSchema 不允许远程 $ref");
  }
  for (const nested of Object.values(value)) assertNoRemoteRefs(nested, seen);
}

function validateOutputSchema(schema) {
  assertNoRemoteRefs(schema);
  try {
    // strictRequired 关闭：required 不带 properties 是合法 JSON Schema，且需与运行时校验配置一致。
    const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, validateSchema: true });
    ajv.compile(schema);
  } catch (error) {
    throw new WorkflowError("INVALID_OUTPUT_SCHEMA", `outputSchema 无效: ${error.message}`, { status: 400 });
  }
  return clone(schema);
}

function normalizeNode(node, index) {
  const value = requireRecord(node, `节点 ${index}`);
  const id = requireString(value.id, `节点 ${index} id`, { pattern: ID_PATTERN });
  const dependsOn = value.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.some((dependency) => typeof dependency !== "string" || !dependency)) {
    throw invalid(`节点 ${id} 的 dependsOn 必须是字符串数组`);
  }
  if (new Set(dependsOn).size !== dependsOn.length) throw invalid(`节点 ${id} 的 dependsOn 不能重复`);
  if (dependsOn.includes(id)) throw invalid(`节点 ${id} 不能依赖自身`);
  const inputFrom = value.inputFrom ?? [];
  if (!Array.isArray(inputFrom)) throw invalid(`节点 ${id} 的 inputFrom 必须是数组`);
  const normalizedInputs = inputFrom.map((reference, referenceIndex) => {
    const input = requireRecord(reference, `节点 ${id} inputFrom[${referenceIndex}]`);
    const stepId = requireString(input.stepId, `节点 ${id} inputFrom.stepId`);
    const path = requireString(input.path, `节点 ${id} inputFrom.path`);
    const segments = parseJsonPath(path);
    if (!dependsOn.includes(stepId)) throw invalid(`节点 ${id} 的 inputFrom 只能引用直接依赖 ${stepId}`);
    const alias = input.alias === undefined ? String(segments.at(-1) ?? stepId) : requireString(input.alias, `节点 ${id} inputFrom.alias`);
    if (!FIELD_PATTERN.test(alias) || FORBIDDEN_FIELDS.has(alias)) throw invalid(`节点 ${id} 的 inputFrom.alias 格式非法`);
    return { stepId, path, alias };
  });
  if (new Set(normalizedInputs.map((input) => input.alias)).size !== normalizedInputs.length) {
    throw invalid(`节点 ${id} 的 inputFrom.alias 不能重复`);
  }
  const idempotencyKey = value.idempotencyKey === undefined || value.idempotencyKey === null
    ? null
    : requireString(value.idempotencyKey, `节点 ${id} idempotencyKey`);
  const idempotent = value.idempotent === true || Boolean(idempotencyKey);
  if (value.idempotent !== undefined && typeof value.idempotent !== "boolean") throw invalid(`节点 ${id} idempotent 必须是布尔值`);
  const normalized = {
    ...clone(value),
    id,
    title: requireString(value.title ?? id, `节点 ${id} title`),
    agentName: requireString(value.agentName, `节点 ${id} agentName`),
    prompt: requireString(value.prompt, `节点 ${id} prompt`),
    dependsOn: [...dependsOn],
    inputFrom: normalizedInputs,
    retry: normalizeRetry(value.retry, idempotent),
    timeoutMs: positive(value.timeoutMs, DEFAULT_NODE_TIMEOUT_MS, `节点 ${id} timeoutMs`),
    budget: normalizeNodeBudget(value.budget),
    idempotencyKey,
    idempotent,
  };
  if (value.outputSchema !== undefined) normalized.outputSchema = validateOutputSchema(value.outputSchema);
  else delete normalized.outputSchema;
  return normalized;
}

function assertAcyclic(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (id, path) => {
    if (visiting.has(id)) throw invalid(`工作流存在循环依赖: ${[...path, id].join(" -> ")}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) {
      if (!byId.has(dependency)) throw invalid(`节点 ${id} 依赖不存在的节点 ${dependency}`);
      visit(dependency, [...path, id]);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const node of nodes) visit(node.id, []);
}

function createWorkflowDefinition(input = {}) {
  const value = requireRecord(input, "工作流定义");
  if (value.schemaVersion !== undefined && value.schemaVersion !== WORKFLOW_SCHEMA_VERSION) {
    throw invalid(`不支持的 schemaVersion: ${value.schemaVersion}`);
  }
  if (!Array.isArray(value.nodes) || !value.nodes.length) throw invalid("工作流 nodes 不能为空");
  const nodes = value.nodes.map(normalizeNode);
  const ids = new Set();
  for (const node of nodes) {
    if (ids.has(node.id)) throw invalid(`工作流节点 id 重复: ${node.id}`);
    ids.add(node.id);
  }
  assertAcyclic(nodes);
  for (const node of nodes) {
    for (const reference of node.inputFrom) {
      if (!ids.has(reference.stepId)) throw invalid(`节点 ${node.id} 引用了不存在的依赖 ${reference.stepId}`);
    }
  }
  const now = iso(value.createdAt);
  const definition = {
    ...clone(value),
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: requireString(value.id, "工作流 id", { pattern: ID_PATTERN }),
    projectId: requireString(value.projectId, "工作流 projectId"),
    name: requireString(value.name, "工作流 name"),
    description: typeof value.description === "string" ? value.description : "",
    version: positive(value.version, 1, "工作流 version"),
    status: value.status ?? "draft",
    nodes,
    budget: normalizeWorkflowBudget(value.budget),
    maxInputBytes: positive(value.maxInputBytes, DEFAULT_MAX_INPUT_BYTES, "maxInputBytes"),
    failFast: value.failFast ?? true,
    createdAt: now,
    updatedAt: iso(value.updatedAt ?? now),
  };
  if (!DEFINITION_STATUSES.includes(definition.status)) throw invalid(`工作流定义状态非法: ${definition.status}`);
  if (typeof definition.failFast !== "boolean") throw invalid("failFast 必须是布尔值");
  return definition;
}

function validateWorkflowDefinition(definition) {
  return createWorkflowDefinition(definition);
}

function normalizeUsage(value = {}, defaultSteps = 0) {
  const usage = requireRecord(value, "用量");
  const inputTokens = nonNegative(usage.inputTokens, 0, "usage.inputTokens");
  const outputTokens = nonNegative(usage.outputTokens, 0, "usage.outputTokens");
  return {
    steps: nonNegative(usage.steps, defaultSteps, "usage.steps"),
    inputTokens,
    outputTokens,
    totalTokens: nonNegative(usage.totalTokens, inputTokens + outputTokens, "usage.totalTokens"),
    costUsd: nonNegative(usage.costUsd, 0, "usage.costUsd"),
    elapsedMs: nonNegative(usage.elapsedMs, 0, "usage.elapsedMs"),
    costKnown: usage.costKnown ?? usage.costUsd !== undefined,
  };
}

function normalizeRunNode(node, index) {
  const value = requireRecord(node, `运行节点 ${index}`);
  const status = value.status ?? "pending";
  if (!WORKFLOW_NODE_STATUSES.includes(status)) throw invalid(`运行节点状态非法: ${status}`);
  const now = iso();
  return {
    ...clone(value),
    nodeId: requireString(value.nodeId ?? value.id, `运行节点 ${index} nodeId`),
    status,
    attempt: nonNegative(value.attempt, 0, "node.attempt", { integer: true }),
    launchKey: value.launchKey ?? null,
    childTaskId: value.childTaskId ?? null,
    childSessionId: value.childSessionId ?? null,
    subagentId: value.subagentId ?? null,
    inputSnapshot: value.inputSnapshot ?? null,
    inputHash: value.inputHash ?? null,
    rawResult: value.rawResult ?? null,
    output: value.output ?? null,
    resultHash: value.resultHash ?? null,
    validation: value.validation ?? null,
    error: value.error ?? null,
    usage: normalizeUsage(value.usage),
    startedAt: value.startedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    nextRetryAt: value.nextRetryAt ?? null,
    updatedAt: value.updatedAt ?? now,
  };
}

function normalizeReservation(reservation, index) {
  const value = requireRecord(reservation, `预算预占 ${index}`);
  const status = value.status ?? "reserved";
  if (!RESERVATION_STATUSES.includes(status)) throw invalid(`预算预占状态非法: ${status}`);
  return {
    ...clone(value),
    nodeId: requireString(value.nodeId, "reservation.nodeId"),
    attempt: nonNegative(value.attempt, 0, "reservation.attempt", { integer: true }),
    maxSteps: nonNegative(value.maxSteps, 0, "reservation.maxSteps", { integer: true }),
    maxTokens: nonNegative(value.maxTokens, 0, "reservation.maxTokens", { integer: true }),
    maxCostUsd: nonNegative(value.maxCostUsd, 0, "reservation.maxCostUsd"),
    status,
    actualSteps: nonNegative(value.actualSteps, 0, "reservation.actualSteps", { integer: true }),
    actualTokens: nonNegative(value.actualTokens, 0, "reservation.actualTokens", { integer: true }),
    actualCostUsd: nonNegative(value.actualCostUsd, 0, "reservation.actualCostUsd"),
    releasedTokens: nonNegative(value.releasedTokens, 0, "reservation.releasedTokens", { integer: true }),
    releasedCostUsd: nonNegative(value.releasedCostUsd, 0, "reservation.releasedCostUsd"),
    releasedSteps: nonNegative(value.releasedSteps, 0, "reservation.releasedSteps", { integer: true }),
    settledAt: value.settledAt ?? null,
  };
}

function definitionFromRunInput(input) {
  if (input.definitionSnapshot) return createWorkflowDefinition(input.definitionSnapshot);
  if (input.definition) return createWorkflowDefinition(input.definition);
  if (!Array.isArray(input.nodes)) return null;
  return createWorkflowDefinition({
    id: input.definitionId ?? "run-definition",
    projectId: input.projectId ?? "project",
    name: input.definitionId ?? "Workflow",
    version: input.definitionVersion ?? 1,
    nodes: input.nodes.map((node) => ({
      ...node,
      id: node.nodeId ?? node.id,
      title: node.title ?? node.nodeId ?? node.id,
    })),
    budget: input.definitionBudget ?? input.budget,
  });
}

function createWorkflowRun(input = {}) {
  const value = requireRecord(input, "工作流运行");
  const definition = definitionFromRunInput(value);
  if (!definition) throw invalid("工作流运行缺少 definitionSnapshot");
  const status = value.status ?? "queued";
  if (!WORKFLOW_RUN_STATUSES.includes(status)) throw invalid(`工作流运行状态非法: ${status}`);
  const runNodes = value.nodes ?? definition.nodes.map((node) => ({ nodeId: node.id }));
  if (!Array.isArray(runNodes) || runNodes.length !== definition.nodes.length) {
    throw invalid("工作流运行节点必须与定义快照一一对应");
  }
  const nodes = runNodes.map(normalizeRunNode);
  const definitionIds = definition.nodes.map((node) => node.id);
  if (new Set(nodes.map((node) => node.nodeId)).size !== nodes.length || nodes.some((node) => !definitionIds.includes(node.nodeId))) {
    throw invalid("工作流运行节点 id 与定义快照不一致");
  }
  const now = iso(value.createdAt);
  const budget = normalizeWorkflowBudget(value.budget ?? definition.budget, definition.budget);
  for (const key of Object.keys(DEFAULT_WORKFLOW_BUDGET)) {
    if (budget[key] > definition.budget[key]) throw invalid(`运行预算 ${key} 不能超过定义预算`);
  }
  const run = {
    ...clone(value),
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: requireString(value.id ?? `run-${Date.now()}`, "工作流运行 id"),
    definitionId: value.definitionId ?? definition.id,
    definitionVersion: positive(value.definitionVersion, definition.version, "definitionVersion"),
    definitionHash: value.definitionHash ?? workflowDefinitionHash(definition),
    definitionSnapshot: clone(definition),
    projectId: value.projectId ?? definition.projectId,
    status,
    input: clone(value.input ?? {}),
    deadlineAt: iso(value.deadlineAt ?? new Date(Date.parse(now) + budget.maxDurationMs)),
    budget,
    usage: normalizeUsage(value.usage),
    reservations: (value.reservations ?? []).map(normalizeReservation),
    nodes,
    eventSeq: nonNegative(value.eventSeq, 0, "eventSeq", { integer: true }),
    createdAt: now,
    updatedAt: iso(value.updatedAt ?? now),
    startedAt: value.startedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    error: value.error ?? null,
  };
  if (run.definitionId !== definition.id || run.projectId !== definition.projectId) {
    throw invalid("工作流运行与定义快照的项目或 ID 不一致");
  }
  if (!/^[a-f0-9]{64}$/.test(run.definitionHash)) throw invalid("definitionHash 必须是 SHA-256 十六进制字符串");
  return run;
}

function validateWorkflowRun(run) {
  return createWorkflowRun(run);
}

/** @param {{ at?: Date | string | number, expectedStatus?: string }} [options] */
function transitionWorkflowRun(run, nextStatus, options = {}) {
  const { at = new Date(), expectedStatus } = options;
  const current = run.status;
  if (expectedStatus !== undefined && expectedStatus !== current) {
    throw new WorkflowError("WORKFLOW_CAS_CONFLICT", "工作流运行状态不匹配", {
      status: 409,
      details: { expectedStatus, actualStatus: current },
    });
  }
  if (!WORKFLOW_RUN_TRANSITIONS[current]?.includes(nextStatus)) {
    throw new WorkflowError("INVALID_WORKFLOW_TRANSITION", `工作流状态不能从 ${current} 切换到 ${nextStatus}`, {
      status: 409,
      details: { current, nextStatus },
    });
  }
  const next = clone(run);
  next.status = nextStatus;
  next.updatedAt = iso(at);
  if (TERMINAL_RUN_STATUSES.includes(nextStatus)) next.finishedAt = next.updatedAt;
  return next;
}

/** @param {{ at?: Date | string | number, expectedStatus?: string }} [options] */
function transitionWorkflowNode(node, nextStatus, options = {}) {
  const { at = new Date(), expectedStatus } = options;
  const current = node.status;
  if (expectedStatus !== undefined && expectedStatus !== current) {
    throw new WorkflowError("WORKFLOW_CAS_CONFLICT", "工作流节点状态不匹配", {
      status: 409,
      details: { nodeId: node.nodeId, expectedStatus, actualStatus: current },
    });
  }
  if (!WORKFLOW_NODE_TRANSITIONS[current]?.includes(nextStatus)) {
    throw new WorkflowError("INVALID_WORKFLOW_TRANSITION", `节点状态不能从 ${current} 切换到 ${nextStatus}`, {
      status: 409,
      details: { nodeId: node.nodeId, current, nextStatus },
    });
  }
  const next = clone(node);
  next.status = nextStatus;
  next.updatedAt = iso(at);
  if (TERMINAL_NODE_STATUSES.includes(nextStatus)) next.finishedAt = next.updatedAt;
  return next;
}

function readyWorkflowNodes(run, now = Date.now()) {
  const byId = new Map(run.nodes.map((node) => [node.nodeId, node]));
  return run.definitionSnapshot.nodes.filter((definition) => {
    const node = byId.get(definition.id);
    if (!node) return false;
    if (node.status === "pending") return definition.dependsOn.every((dependency) => byId.get(dependency)?.status === "succeeded");
    return node.status === "retrying" && (!node.nextRetryAt || Date.parse(node.nextRetryAt) <= now);
  });
}

function affectedWorkflowNodes(definition, nodeIds) {
  const selected = new Set(nodeIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of definition.nodes) {
      if (!selected.has(node.id) && node.dependsOn.some((dependency) => selected.has(dependency))) {
        selected.add(node.id);
        changed = true;
      }
    }
  }
  return selected;
}

function buildNodeInputSnapshot(run, nodeDefinition) {
  const byId = new Map(run.nodes.map((node) => [node.nodeId, node]));
  const dependencies = {};
  for (const dependencyId of nodeDefinition.dependsOn) {
    const dependency = byId.get(dependencyId);
    if (!dependency || dependency.status !== "succeeded") throw invalid(`节点 ${nodeDefinition.id} 的直接依赖未成功: ${dependencyId}`);
    dependencies[dependencyId] = {
      rawResult: clone(dependency.rawResult),
      output: clone(dependency.output),
      resultHash: dependency.resultHash,
      validation: clone(dependency.validation),
    };
  }
  const inputs = {};
  const sources = {};
  for (const reference of nodeDefinition.inputFrom) {
    const dependency = byId.get(reference.stepId);
    const dependencyDefinition = run.definitionSnapshot.nodes.find((node) => node.id === reference.stepId);
    const source = dependencyDefinition.outputSchema === undefined ? "rawResult" : "output";
    const result = readJsonPath(source === "output" ? dependency.output : dependency.rawResult, reference.path);
    if (!result.found) {
      throw new WorkflowError("INPUT_PATH_NOT_FOUND", `节点 ${nodeDefinition.id} 的输入路径不存在: ${reference.stepId}.${reference.path}`, {
        status: 400,
      });
    }
    inputs[reference.alias] = clone(result.value);
    sources[reference.alias] = { stepId: reference.stepId, path: reference.path, source, resultHash: dependency.resultHash };
  }
  const snapshot = { workflowInput: clone(run.input), inputs, sources, dependencies };
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  if (bytes > run.definitionSnapshot.maxInputBytes) {
    throw new WorkflowError("WORKFLOW_INPUT_TOO_LARGE", `节点 ${nodeDefinition.id} 输入超过 ${run.definitionSnapshot.maxInputBytes} 字节`, {
      status: 400,
      details: { nodeId: nodeDefinition.id, bytes, limit: run.definitionSnapshot.maxInputBytes },
    });
  }
  return { snapshot, hash: hashJson(snapshot), bytes };
}

function verifyWorkflowRun(run) {
  const errors = [];
  if (workflowDefinitionHash(run.definitionSnapshot) !== run.definitionHash) errors.push("definitionHash 与定义快照不一致");
  const definitionIds = run.definitionSnapshot.nodes.map((node) => node.id);
  if (run.nodes.length !== definitionIds.length || run.nodes.some((node) => !definitionIds.includes(node.nodeId))) {
    errors.push("运行节点与定义快照不一致");
  }
  for (const node of run.nodes) {
    if (node.status !== "succeeded") continue;
    if (node.inputSnapshot === null || node.inputHash !== hashJson(node.inputSnapshot)) errors.push(`节点 ${node.nodeId} 输入哈希不匹配`);
    if (node.resultHash !== hashJson(node.rawResult)) errors.push(`节点 ${node.nodeId} 结果哈希不匹配`);
    const definition = run.definitionSnapshot.nodes.find((item) => item.id === node.nodeId);
    if (definition.outputSchema === undefined) {
      if (node.output !== null || node.validation?.validated !== false) errors.push(`节点 ${node.nodeId} 未标记为未校验原始结果`);
    } else {
      try {
        const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, validateSchema: true });
        const validate = ajv.compile(definition.outputSchema);
        if (!validate(node.rawResult) || node.validation?.valid !== true || hashJson(node.output) !== hashJson(node.rawResult)) {
          errors.push(`节点 ${node.nodeId} 输出校验失败`);
        }
      } catch (error) {
        errors.push(`节点 ${node.nodeId} 输出 schema 无效: ${error.message}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function assertWorkflowRunSnapshot(run) {
  const result = verifyWorkflowRun(run);
  if (!result.valid) {
    throw new WorkflowError("WORKFLOW_SNAPSHOT_INVALID", `工作流快照无效: ${result.errors.join("; ")}`, {
      status: 409,
      details: { errors: result.errors },
    });
  }
  return run;
}

module.exports = {
  WORKFLOW_SCHEMA_VERSION,
  DEFINITION_STATUSES,
  WORKFLOW_RUN_STATUSES,
  WORKFLOW_NODE_STATUSES,
  TERMINAL_RUN_STATUSES,
  TERMINAL_NODE_STATUSES,
  RESERVATION_STATUSES,
  DEFAULT_WORKFLOW_BUDGET,
  DEFAULT_NODE_TIMEOUT_MS,
  DEFAULT_MAX_INPUT_BYTES,
  WORKFLOW_DEFINITION_SCHEMA,
  WORKFLOW_RUN_SCHEMA,
  WORKFLOW_RUN_TRANSITIONS,
  WORKFLOW_NODE_TRANSITIONS,
  WorkflowError,
  clone,
  iso,
  hashJson,
  workflowDefinitionHash,
  parseJsonPath,
  readJsonPath,
  getJsonPath,
  validateOutputSchema,
  normalizeUsage,
  createWorkflowDefinition,
  validateWorkflowDefinition,
  createWorkflowRun,
  validateWorkflowRun,
  transitionWorkflowRun,
  transitionWorkflowNode,
  readyWorkflowNodes,
  affectedWorkflowNodes,
  buildNodeInputSnapshot,
  verifyWorkflowRun,
  assertWorkflowRunSnapshot,
  errorRecord,
};
