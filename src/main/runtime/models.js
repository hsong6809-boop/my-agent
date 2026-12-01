const { randomUUID } = require("crypto");
const { RuntimeError } = require("./errors");

const TASK_STATUSES = Object.freeze([
  "queued",
  "planning",
  "running",
  "waiting_permission",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
]);
const STEP_STATUSES = Object.freeze([
  "pending",
  "running",
  "waiting_permission",
  "succeeded",
  "failed",
  "cancelled",
  "skipped",
]);
const TERMINAL_TASK_STATUSES = Object.freeze(["succeeded", "failed", "cancelled"]);
const TASK_TRANSITIONS = Object.freeze({
  queued: Object.freeze(["planning", "running", "paused", "cancelled"]),
  planning: Object.freeze(["running", "queued", "waiting_permission", "paused", "failed", "cancelled"]),
  running: Object.freeze(["waiting_permission", "paused", "queued", "succeeded", "failed", "cancelled"]),
  waiting_permission: Object.freeze(["planning", "running", "paused", "queued", "failed", "cancelled"]),
  paused: Object.freeze(["planning", "running", "queued", "waiting_permission", "cancelled"]),
  succeeded: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
});
const DEFAULT_BUDGET = Object.freeze({
  maxSteps: 50,
  maxDurationMs: 30 * 60 * 1000,
  maxTokens: 1_000_000,
  maxCostUsd: 10,
  maxToolConcurrency: 4,
  maxSubagentConcurrency: 2,
});

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/**
 * @param {Date | number | string} [value]
 * @returns {string}
 */
function iso(value = new Date()) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * @param {*} value
 * @param {number} fallback
 * @param {string} field
 * @returns {number}
 */
function finiteNonNegative(value, fallback, field) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RuntimeError("INVALID_BUDGET", `${field} 必须是非负有限数字`, { status: 400 });
  }
  return value;
}

/** @param {{ maxAttempts?: number, backoffMs?: number, maxBackoffMs?: number }} [retry] */
function normalizeRetry(retry = {}) {
  const maxAttempts = Math.floor(finiteNonNegative(retry.maxAttempts, 3, "retry.maxAttempts"));
  if (maxAttempts < 1) {
    throw new RuntimeError("INVALID_PLAN", "retry.maxAttempts 至少为 1", { status: 400 });
  }
  return {
    maxAttempts,
    backoffMs: finiteNonNegative(retry.backoffMs, 250, "retry.backoffMs"),
    maxBackoffMs: finiteNonNegative(retry.maxBackoffMs, 5000, "retry.maxBackoffMs"),
  };
}

function normalizeStep(step, index) {
  if (!step || typeof step !== "object") {
    throw new RuntimeError("INVALID_PLAN", `步骤 ${index} 必须是对象`, { status: 400 });
  }
  const id = step.id ?? `step-${index + 1}`;
  if (typeof id !== "string" || !id.trim()) {
    throw new RuntimeError("INVALID_PLAN", `步骤 ${index} 缺少 id`, { status: 400 });
  }
  if (!STEP_STATUSES.includes(step.status ?? "pending")) {
    throw new RuntimeError("INVALID_PLAN", `步骤 ${id} 状态非法`, { status: 400 });
  }
  const dependsOn = step.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== "string")) {
    throw new RuntimeError("INVALID_PLAN", `步骤 ${id} 的 dependsOn 必须是字符串数组`, { status: 400 });
  }
  return {
    ...clone(step),
    id,
    title: String(step.title ?? id),
    instructions: String(step.instructions ?? step.title ?? id),
    dependsOn: [...new Set(dependsOn)],
    status: step.status ?? "pending",
    attempts: Math.floor(finiteNonNegative(step.attempts, 0, "steps.attempts")),
    result: clone(step.result) ?? null,
    error: clone(step.error) ?? null,
    retry: normalizeRetry(step.retry),
  };
}

function assertAcyclic(steps) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (id, path) => {
    if (visiting.has(id)) {
      throw new RuntimeError("CYCLIC_DEPENDENCY", `计划存在循环依赖: ${[...path, id].join(" -> ")}`, {
        status: 400,
      });
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) {
      if (!byId.has(dependency)) {
        throw new RuntimeError("UNKNOWN_DEPENDENCY", `步骤 ${id} 依赖不存在的步骤 ${dependency}`, {
          status: 400,
          details: { stepId: id, dependency },
        });
      }
      visit(dependency, [...path, id]);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const step of steps) visit(step.id, []);
}

function createPlan(steps = [], { version = 1, history = [] } = {}) {
  if (!Array.isArray(steps)) {
    throw new RuntimeError("INVALID_PLAN", "steps 必须是数组", { status: 400 });
  }
  const normalized = steps.map(normalizeStep);
  const ids = new Set();
  for (const step of normalized) {
    if (ids.has(step.id)) {
      throw new RuntimeError("DUPLICATE_STEP", `步骤 id 重复: ${step.id}`, { status: 400 });
    }
    ids.add(step.id);
  }
  assertAcyclic(normalized);
  return { version, steps: normalized, history: clone(history) };
}

/**
 * @param {*} plan
 * @param {Array<*>} steps
 * @param {{ reason?: string, at?: Date | number | string }} [options]
 */
function revisePlan(plan, steps, { reason = "plan revised", at = new Date() } = {}) {
  const next = createPlan(steps, { version: plan.version + 1, history: plan.history });
  next.history.push({
    version: plan.version,
    steps: clone(plan.steps),
    reason,
    changedAt: iso(at),
  });
  return next;
}

/**
 * @param {*} task
 * @param {string} nextStatus
 * @param {{ at?: Date | number | string, expectedStatus?: string }} [options]
 */
function transitionTask(task, nextStatus, { at = new Date(), expectedStatus } = {}) {
  const current = expectedStatus ?? task.status;
  if (!TASK_STATUSES.includes(nextStatus) || !TASK_TRANSITIONS[current]?.includes(nextStatus)) {
    throw new RuntimeError("INVALID_TRANSITION", `任务状态不能从 ${current} 切换到 ${nextStatus}`, {
      status: 409,
      details: { current, nextStatus },
    });
  }
  const next = { ...clone(task), status: nextStatus, updatedAt: iso(at) };
  if (current === "paused") delete next.resumeStatus;
  return next;
}

function transitionStep(step, nextStatus) {
  const allowed = {
    pending: ["running", "cancelled", "skipped"],
    running: ["waiting_permission", "succeeded", "failed", "cancelled", "pending"],
    waiting_permission: ["running", "failed", "cancelled", "pending"],
    succeeded: [],
    failed: ["pending", "cancelled", "skipped"],
    cancelled: [],
    skipped: [],
  };
  if (!allowed[step.status]?.includes(nextStatus)) {
    throw new RuntimeError("INVALID_TRANSITION", `步骤状态不能从 ${step.status} 切换到 ${nextStatus}`, {
      status: 409,
    });
  }
  return { ...clone(step), status: nextStatus };
}

/** @param {Record<string, *>} [input] @returns {Record<string, *>} */
function createCheckpoint(input = {}) {
  return {
    ...clone(input),
    sessionId: input.sessionId ?? null,
    planVersion: input.planVersion ?? 1,
    completedResults: clone(input.completedResults) ?? {},
    usage: clone(input.usage) ?? { steps: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    eventCursor: input.eventCursor ?? 0,
    summary: input.summary ?? "",
    pendingStepId: input.pendingStepId ?? null,
    sideEffects: clone(input.sideEffects) ?? [],
    compensationLog: clone(input.compensationLog) ?? [],
    updatedAt: iso(input.updatedAt),
  };
}

/**
 * @param {*} task
 * @param {{ at?: Date | number | string, [key: string]: * }} [options]
 */
function checkpointFromTask(task, { at = new Date(), ...patch } = {}) {
  const completedResults = {};
  for (const step of task.plan?.steps ?? []) {
    if (step.status === "succeeded" && step.result !== null) completedResults[step.id] = clone(step.result);
  }
  return createCheckpoint({
    ...task.checkpoint,
    ...patch,
    sessionId: task.sessionId,
    planVersion: task.plan?.version ?? task.checkpoint?.planVersion ?? 1,
    completedResults,
    usage: clone(task.budget?.usage ?? task.checkpoint?.usage),
    updatedAt: at,
  });
}

/** @param {unknown} value @returns {string[]} */
function normalizeAcceptanceCriteria(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new RuntimeError("INVALID_TASK", "acceptanceCriteria 必须是最多 20 项的数组", { status: 400 });
  }
  return value.map((item, index) => {
    if (typeof item !== "string" || !item.trim() || item.length > 2000 || /[\r\n\0]/.test(item)) {
      throw new RuntimeError("INVALID_TASK", `acceptanceCriteria[${index}] 必须是非空单行字符串`, { status: 400 });
    }
    return item.trim();
  });
}

function normalizeMaxReplans(value) {
  if (value === undefined) return 1;
  if (!Number.isSafeInteger(value) || value < 0 || value > 3) {
    throw new RuntimeError("INVALID_TASK", "maxReplans 必须是 0–3 的整数", { status: 400 });
  }
  return value;
}

/** @param {Record<string, *>} [input] @returns {Record<string, *>} */
function createTask(input = {}) {
  if (!input || typeof input !== "object") {
    throw new RuntimeError("INVALID_TASK", "任务必须是对象", { status: 400 });
  }
  if (typeof input.projectId !== "string" || !input.projectId) {
    throw new RuntimeError("INVALID_TASK", "projectId 不能为空", { status: 400 });
  }
  if (typeof input.goal !== "string" || !input.goal.trim()) {
    throw new RuntimeError("INVALID_TASK", "goal 不能为空", { status: 400 });
  }
  const now = iso(input.createdAt);
  const status = input.status ?? "queued";
  if (!TASK_STATUSES.includes(status)) {
    throw new RuntimeError("INVALID_TASK", `任务状态非法: ${status}`, { status: 400 });
  }
  const budget = {
    ...DEFAULT_BUDGET,
    ...clone(input.budget),
    usage: clone(input.budget?.usage) ?? { steps: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
  for (const key of Object.keys(DEFAULT_BUDGET)) budget[key] = finiteNonNegative(budget[key], DEFAULT_BUDGET[key], key);
  const plan = createPlan(input.plan?.steps ?? input.steps ?? [], {
    version: input.plan?.version ?? 1,
    history: input.plan?.history ?? [],
  });
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    projectId: input.projectId,
    title: String(input.title ?? input.goal.slice(0, 80)),
    goal: input.goal,
    acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria),
    maxReplans: normalizeMaxReplans(input.maxReplans),
    status,
    sessionId: input.sessionId ?? null,
    plan,
    budget,
    checkpoint: createCheckpoint({
      ...input.checkpoint,
      sessionId: input.sessionId,
      planVersion: input.checkpoint?.planVersion ?? plan.version,
    }),
    trigger: clone(input.trigger) ?? { type: "manual" },
    routes: clone(input.routes) ?? [],
    error: clone(input.error) ?? null,
    createdAt: now,
    updatedAt: iso(input.updatedAt ?? now),
  };
}

function validateTask(task) {
  return createTask(task);
}

function serializeTask(task) {
  return JSON.parse(JSON.stringify(validateTask(task)));
}

function deserializeTask(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || !value.id) {
    throw new RuntimeError("INVALID_TASK", "持久化任务必须是带 id 的对象", { status: 400 });
  }
  return validateTask(value);
}

function readySteps(task) {
  const byId = new Map(task.plan.steps.map((step) => [step.id, step]));
  return task.plan.steps.filter(
    (step) =>
      step.status === "pending" &&
      step.dependsOn.every((id) => byId.get(id)?.status === "succeeded" || byId.get(id)?.status === "skipped"),
  );
}

module.exports = {
  TASK_STATUSES,
  STEP_STATUSES,
  TERMINAL_TASK_STATUSES,
  TASK_TRANSITIONS,
  DEFAULT_BUDGET,
  clone,
  iso,
  normalizeAcceptanceCriteria,
  normalizeMaxReplans,
  createTask,
  validateTask,
  serializeTask,
  deserializeTask,
  createPlan,
  revisePlan,
  transitionTask,
  transitionStep,
  createCheckpoint,
  checkpointFromTask,
  readySteps,
};
