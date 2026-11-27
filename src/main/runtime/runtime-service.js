const path = require("path");
const { EventEmitter } = require("events");
const { Logger } = require("../lib/logger");
const { BudgetManager } = require("./budget-manager");
const { RuntimeError } = require("./errors");
const { clone, revisePlan } = require("./models");
const { OpenCodeEngineAdapter } = require("./opencode-engine-adapter");
const { Scheduler } = require("./scheduler");
const { TaskRunner } = require("./task-runner");
const { TaskStore } = require("./task-store");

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
      "model.routed",
      "budget.updated",
      "permission.requested",
      "permission.replied",
      "recovery.required",
      "context.compacted",
      "checkpoint.saved",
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
    const task = this.store.create(input);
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

  registerSchedule(input) {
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
  }
}

module.exports = { RuntimeService };
