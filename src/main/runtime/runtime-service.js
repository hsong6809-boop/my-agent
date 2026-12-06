const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const { Logger } = require("../lib/logger");
const { hasControlCharacters } = require("../validation");
const { BudgetManager } = require("./budget-manager");
const { RuntimeError } = require("./errors");
const { clone, createPlan, revisePlan, normalizeAcceptanceCriteria, normalizeMaxReplans } = require("./models");
const { OpenCodeEngineAdapter } = require("./opencode-engine-adapter");
const { Scheduler } = require("./scheduler");
const { TaskRunner } = require("./task-runner");
const { TaskStore } = require("./task-store");

function assertOptionalName(value, field) {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim() || value.length > 128 || hasControlCharacters(value)) {
    throw new RuntimeError("INVALID_TASK", `${field} 不合法`, { status: 400 });
  }
}

function assertModel(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_TASK", `${field} 必须是模型对象`, { status: 400 });
  }
  for (const key of ["providerID", "modelID"]) {
    assertOptionalName(value[key], `${field}.${key}`);
    if (value[key] === undefined) throw new RuntimeError("INVALID_TASK", `${field}.${key} 不能为空`, { status: 400 });
  }
}

function normalizeRuntimeTaskInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RuntimeError("INVALID_TASK", "任务必须是对象", { status: 400 });
  }
  const normalized = { ...input };
  const suppliedPlan = Array.isArray(input.plan) ? input.plan : input.plan?.steps ?? input.steps;
  if (Array.isArray(suppliedPlan) && suppliedPlan.some((step) => step && typeof step === "object" && ["status", "attempts", "result", "error"].some((field) => Object.hasOwn(step, field)))) {
    throw new RuntimeError("INVALID_PLAN", "新任务步骤不得指定运行状态字段", { status: 400 });
  }
  if (input.plan !== undefined || input.steps !== undefined) {
    const plan = Array.isArray(input.plan) ? { steps: input.plan } : input.plan;
    const steps = plan?.steps ?? input.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new RuntimeError("INVALID_PLAN", "任务计划不能为空", { status: 400 });
    }
    normalized.plan = createPlan(steps.map((step) => {
      if (!step || typeof step !== "object" || Array.isArray(step)) return step;
      if (step.sideEffect !== true) return step;
      return { ...step, retry: { ...(step.retry ?? {}), maxAttempts: step.retry?.maxAttempts ?? 1 } };
    }), { version: plan?.version ?? 1, history: plan?.history ?? [] });
  }
  normalized.acceptanceCriteria = normalizeAcceptanceCriteria(input.acceptanceCriteria);
  normalized.maxReplans = normalizeMaxReplans(input.maxReplans);
  assertOptionalName(input.agent, "agent");
  if (input.model !== undefined) assertModel(input.model, "model");
  if (input.fallbackModels !== undefined) {
    if (!Array.isArray(input.fallbackModels)) {
      throw new RuntimeError("INVALID_TASK", "fallbackModels 必须是数组", { status: 400 });
    }
    input.fallbackModels.forEach((model, index) => assertModel(model, `fallbackModels[${index}]`));
  }
  if (input.stepTimeoutMs !== undefined && (!Number.isSafeInteger(input.stepTimeoutMs) || input.stepTimeoutMs < 1)) {
    throw new RuntimeError("INVALID_TASK", "stepTimeoutMs 必须是正整数", { status: 400 });
  }
  for (const key of ["launchKey", "executionKey"]) {
    if (input[key] !== undefined && (typeof input[key] !== "string" || !input[key] || input[key].length > 512 || hasControlCharacters(input[key]))) {
      throw new RuntimeError("INVALID_TASK", `${key} 不合法`, { status: 400 });
    }
  }
  normalized.launchKey = input.launchKey ?? `${input.id ?? crypto.randomUUID()}:launch`;
  normalized.executionKey = input.executionKey ?? normalized.launchKey;
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    projectId: input.projectId,
    goal: input.goal,
    title: input.title,
    acceptanceCriteria: normalized.acceptanceCriteria,
    maxReplans: normalized.maxReplans,
    plan: normalized.plan,
    agent: input.agent,
    model: input.model,
    stepTimeoutMs: input.stepTimeoutMs,
    fallbackModels: input.fallbackModels,
    budget: input.budget,
    trigger: input.trigger,
    executionKey: normalized.executionKey,
  })).digest("hex");
  normalized.launchKeyHash = fingerprint;
  return normalized;
}

class RuntimeService extends EventEmitter {
  /**
   * @param {object} options
   * @param {*} [options.store]
   * @param {*} [options.engine]
   * @param {*} [options.runner]
   * @param {*} [options.scheduler]
   * @param {string} [options.dataDir]
   * @param {*} [options.request]
   * @param {*} [options.eventSource]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   * @param {number} [options.idleTimeoutMs]
   * @param {*} [options.budgetManager]
   */
  constructor({
    store,
    engine,
    runner,
    scheduler,
    dataDir,
    request,
    eventSource,
    logger = new Logger({ level: "error" }),
    idleTimeoutMs,
    budgetManager,
    ...options
  } = {}) {
    super();
    if (!store && !dataDir) {
      throw new RuntimeError("INVALID_CONFIG", "RuntimeService 需要 store 或 dataDir", { status: 400 });
    }
    this.logger = logger;
    this.store = store ?? new TaskStore({ filePath: path.join(dataDir, "tasks.json"), logger });
    this.engine = engine ?? new OpenCodeEngineAdapter({ request, eventSource, logger, idleTimeoutMs });
    this.budgetManager = budgetManager ?? new BudgetManager({ logger });
    this.runner = runner ?? new TaskRunner({ store: this.store, engine: this.engine, budgetManager: this.budgetManager, logger, ...options });
    this.scheduler = scheduler ?? new Scheduler({
      store: this.store,
      runner: this.runner,
      filePath: path.join(dataDir ?? path.dirname(store.filePath), "schedules.json"),
      logger,
      ...options,
    });
    if (this.runner && !this.runner.schedule) this.runner.schedule = (taskId, runOptions) => this.scheduler.resume(taskId, runOptions);
    this.forwardedTypes = [
      "task.updated",
      "task.planning",
      "task.running",
      "task.paused",
      "task.resumed",
      "task.succeeded",
      "task.failed",
      "task.cancelled",
      "task.queued",
      "step.started",
      "step.succeeded",
      "step.failed",
      "step.retrying",
      "plan.updated",
      "plan.revised",
      "task.verification.started",
      "task.verification.succeeded",
      "task.verification.failed",
      "model.routed",
      "budget.updated",
      "permission.requested",
      "permission.replied",
      "recovery.required",
      "context.compacted",
      "checkpoint.saved",
      "compensation.updated",
      "compensation.recorded",
      "schedule.registered",
      "schedule.triggered",
      "scheduler.started",
    ];
    for (const type of this.forwardedTypes) {
      this.runner.on?.(type, (payload) => this.emit(type, payload));
      this.scheduler.on?.(type, (payload) => this.emit(type, payload));
    }
  }

  start() {
    this.scheduler.start();
  }

  createTask(input, { autoStart = true } = {}) {
    const normalized = normalizeRuntimeTaskInput(input);
    if (normalized.launchKey) {
      const existing = this.store.list().find((task) => task.launchKey === normalized.launchKey);
      if (existing) {
        if (existing.projectId !== normalized.projectId || (existing.launchKeyHash && existing.launchKeyHash !== normalized.launchKeyHash)) {
          throw new RuntimeError("LAUNCH_KEY_CONFLICT", "launchKey 已用于不同任务配置", { status: 409 });
        }
        return clone(existing);
      }
    }
    const task = this.store.create(normalized);
    if (autoStart && this.scheduler.accepting) this.scheduler.enqueue(task.id);
    return clone(task);
  }

  getTask(id) {
    return this.store.get(id);
  }

  listTasks(filters) {
    return this.store.list(filters);
  }

  /**
   * @param {string} id
   * @param {Array<*>} steps
   * @param {{ reason?: string, at?: Date | number | string }} [options]
   */
  updatePlan(id, steps, { reason, at = new Date() } = {}) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new RuntimeError("INVALID_PLAN", "任务计划不能为空", { status: 400 });
    }
    return this.store.update(id, (task) => {
      if (!["queued", "paused"].includes(task.status)) {
        throw new RuntimeError("PLAN_LOCKED", "只有 queued/paused 任务可以修改计划", { status: 409 });
      }
      task.plan = revisePlan(task.plan, steps, { reason, at });
      task.checkpoint.planVersion = task.plan.version;
      return task;
    });
  }

  pause(id) {
    return this.runner.pause(id);
  }

  resume(id, options) {
    return this.runner.resume(id, options);
  }

  cancel(id) {
    return this.runner.cancel(id);
  }

  replyPermission(id, permissionId, response) {
    return this.runner.replyPermission(id, permissionId, response);
  }

  checkpoint(id) {
    return this.runner.checkpoint(id);
  }

  recordCompensation(id, stepId, result) {
    return this.runner.recordCompensation(id, stepId, result);
  }

  executeCompensation(id, stepId) {
    return this.runner.executeCompensation(id, stepId);
  }

  registerSchedule(input) {
    if (input?.task && (input.task.plan !== undefined || input.task.steps !== undefined)) {
      const task = normalizeRuntimeTaskInput({ ...input.task, projectId: input.projectId });
      delete task.launchKey;
      delete task.executionKey;
      delete task.launchKeyHash;
      return this.scheduler.register({ ...input, task });
    }
    return this.scheduler.register(input);
  }

  updateSchedule(id, patch) {
    return this.scheduler.update(id, patch);
  }

  removeSchedule(id) {
    return this.scheduler.remove(id);
  }

  listSchedules(projectId) {
    return this.scheduler.list(projectId);
  }

  triggerSchedule(id, options) {
    return this.scheduler.trigger(id, options);
  }

  dispatchEvent(event, payload, options) {
    return this.scheduler.dispatchEvent(event, payload, options);
  }

  snapshot() {
    return { tasks: this.store.list(), schedules: this.scheduler.list(), scheduler: this.scheduler.snapshot() };
  }

  async shutdown({ drain = false } = {}) {
    await this.scheduler.stop({ drain });
    for (const task of this.store.list({ statuses: ["queued", "planning", "running", "waiting_permission"] })) {
      if (task.status !== "queued") this.runner.checkpoint(task.id);
    }
    this.runner.close();
    this.engine.close?.();
    // 退出前落盘：中间态走 200 ms 防抖，进程退出必须把队列写掉
    this.store.flushNow();
  }
}

module.exports = { RuntimeService, normalizeRuntimeTaskInput };
