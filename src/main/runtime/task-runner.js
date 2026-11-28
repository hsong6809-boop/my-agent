const { EventEmitter } = require("events");
const { Logger } = require("../lib/logger");
const { BudgetManager } = require("./budget-manager");
const {
  BudgetExceededError,
  EngineError,
  RecoveryConfirmationError,
  RuntimeError,
  errorRecord,
} = require("./errors");
const {
  checkpointFromTask,
  clone,
  createPlan,
  iso,
  readySteps,
  transitionStep,
  transitionTask,
} = require("./models");

const ACTIVE_STATUSES = new Set(["planning", "running", "waiting_permission"]);
const RUNNABLE_STATUSES = new Set(["queued", "planning", "running"]);

/** @returns {Error & { code?: string }} */
function abortError(reason) {
  if (reason) return reason;
  const error = /** @type {Error & { code?: string }} */ (new Error("执行已停止"));
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal.reason));
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parsePlan(text) {
  const cleaned = String(text ?? "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new RuntimeError("INVALID_MODEL_PLAN", "模型未返回 JSON 计划", { status: 502 });
  }
  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (error) {
    throw new RuntimeError("INVALID_MODEL_PLAN", `模型计划 JSON 无效: ${error.message}`, { status: 502 });
  }
  return createPlan(parsed.steps ?? parsed.plan?.steps ?? []);
}

class TaskRunner extends EventEmitter {
  /**
   * @param {object} options
   * @param {*} [options.store]
   * @param {*} [options.engine]
   * @param {*} [options.budgetManager]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.sleep]
   * @param {() => number} [options.now]
   * @param {*} [options.defaultModel]
   * @param {*[]} [options.fallbackModels]
   * @param {number} [options.contextLimit]
   * @param {number} [options.summarizeThreshold]
   * @param {number} [options.compactThreshold]
   */
  constructor({
    store,
    engine,
    budgetManager = new BudgetManager(),
    logger = new Logger({ level: "error" }),
    sleep = delay,
    now = Date.now,
    defaultModel,
    fallbackModels = [],
    contextLimit = 128_000,
    summarizeThreshold = 0.7,
    compactThreshold = 0.9,
  } = {}) {
    super();
    if (!store || !engine || typeof engine.sendMessage !== "function") {
      throw new RuntimeError("INVALID_CONFIG", "TaskRunner 需要 store 和 engine", { status: 400 });
    }
    this.store = store;
    this.engine = engine;
    this.budgetManager = budgetManager;
    this.logger = logger.child ? logger.child({ component: "task-runner" }) : logger;
    this.sleep = sleep;
    this.now = now;
    this.defaultModel = defaultModel;
    this.fallbackModels = fallbackModels;
    this.contextLimit = contextLimit;
    this.summarizeThreshold = summarizeThreshold;
    this.compactThreshold = compactThreshold;
    this.runs = new Map();
    this.taskBySession = new Map();
    this.contexts = new Map();
    this.onEngineEvent = (event) => this._onEngineEvent(event);
    this.onUsage = (usage) => this._onUsage(usage);
    engine.on?.("event", this.onEngineEvent);
    engine.on?.("usage", this.onUsage);
  }

  _emit(type, task, fields = {}) {
    this.emit(type, { type, taskId: task.id, projectId: task.projectId, task: clone(task), ...fields });
  }

  _mutate(taskId, mutator, eventType = "task.updated", options = {}) {
    const task = this.store.update(taskId, mutator, { at: this.now(), ...options });
    this._emit(eventType, task);
    return task;
  }

  _context(taskId) {
    if (!this.contexts.has(taskId)) {
      const task = this.store.get(taskId);
      this.contexts.set(taskId, { tokens: task?.checkpoint.contextTokens ?? 0 });
    }
    return this.contexts.get(taskId);
  }

  _onEngineEvent(event) {
    try {
      const properties = event.properties ?? {};
      const sessionId = properties.sessionID ?? properties.sessionId ?? properties.info?.sessionID;
      const taskId = sessionId ? this.taskBySession.get(sessionId) : null;
      if (!taskId) return;
      const task = this.store.get(taskId);
      if (!task) return;
      if (event.type !== "permission.asked" || !properties.id || !ACTIVE_STATUSES.has(task.status)) return;
      this._mutate(taskId, (current) => {
        if (!ACTIVE_STATUSES.has(current.status)) return current;
        if (current.status === "waiting_permission") {
          current.checkpoint.pendingPermission = clone(properties);
          current.checkpoint = checkpointFromTask(current, { at: this.now() });
          return current;
        }
        const resumeStatus = current.status;
        const next = transitionTask(current, "waiting_permission", { at: this.now() });
        next.resumeStatus = resumeStatus;
        next.budget.usage = this.budgetManager.pause(next, this.now());
        next.checkpoint.pendingPermission = clone(properties);
        const step = next.plan.steps.find((item) => item.id === next.checkpoint.pendingStepId);
        if (step?.status === "running") {
          const index = next.plan.steps.findIndex((item) => item.id === step.id);
          next.plan.steps[index] = transitionStep(step, "waiting_permission");
        }
        next.checkpoint = checkpointFromTask(next, { at: this.now() });
        return next;
      }, "permission.requested");
    } catch (error) {
      this.logger.error("task engine event failed", { taskId: this.taskBySession.get(event.properties?.sessionID), error: error.message });
    }
  }

  _onUsage(usage) {
    try {
      const taskId = this.taskBySession.get(usage.sessionID);
      if (!taskId) return;
      const task = this.store.get(taskId);
      if (!task) return;
      const context = this._context(taskId);
      if (Number.isFinite(usage.contextTokens)) context.tokens = usage.contextTokens;
      const updated = this._mutate(taskId, (current) => {
        current.budget.usage = this.budgetManager.recordUsage(current, usage, this.now());
        current.checkpoint.contextTokens = context.tokens;
        current.checkpoint = checkpointFromTask(current, { at: this.now() });
        return current;
      }, "budget.updated", { defer: true });
      const reasons = this.budgetManager.limitsExceeded(updated, this.now());
      if (reasons.length) this._stopForBudget(taskId, reasons);
    } catch (error) {
      this.logger.error("task usage event failed", { error: error.message });
    }
  }

  _stopForBudget(taskId, reasons) {
    const task = this.store.get(taskId);
    if (!task || !ACTIVE_STATUSES.has(task.status)) return;
    const error = new BudgetExceededError(reasons, this.budgetManager.usage(task, this.now()));
    this._mutate(taskId, (current) => {
      if (!ACTIVE_STATUSES.has(current.status)) return current;
      const next = transitionTask(current, "failed", { at: this.now() });
      next.error = errorRecord(error);
      const step = next.plan.steps.find((item) => item.id === next.checkpoint.pendingStepId);
      if (step?.status === "running" || step?.status === "waiting_permission") {
        const index = next.plan.steps.findIndex((item) => item.id === step.id);
        next.plan.steps[index] = { ...transitionStep(step, "failed"), error: errorRecord(error) };
      }
      next.budget.usage = this.budgetManager.pause(next, this.now());
      next.checkpoint = checkpointFromTask(next, { at: this.now() });
      return next;
    }, "task.failed");
    this.runs.get(taskId)?.controller.abort(error);
    if (task.sessionId) {
      Promise.resolve(this.engine.abortSession(task.sessionId, { projectId: task.projectId })).catch((abortFailure) => {
        this.logger.warn("engine.abort_failed", { taskId, error: abortFailure.message });
      });
    }
  }

  _armDuration(taskId) {
    const run = this.runs.get(taskId);
    if (run?.durationTimer) clearTimeout(run.durationTimer);
    if (!run) return;
    const task = this.store.get(taskId);
    if (!task || !ACTIVE_STATUSES.has(task.status)) return;
    const usage = this.budgetManager.usage(task, this.now());
    const remaining = task.budget.maxDurationMs - (usage.elapsedMs || 0);
    if (remaining <= 0) {
      this._stopForBudget(taskId, ["maxDurationMs"]);
      return;
    }
    const maxTimer = 2 ** 31 - 1;
    run.durationTimer = remaining > maxTimer
      ? setTimeout(() => this._armDuration(taskId), maxTimer)
      : setTimeout(() => this._stopForBudget(taskId, ["maxDurationMs"]), remaining);
    run.durationTimer.unref?.();
  }

  _route(taskId, route) {
    this._mutate(taskId, (current) => {
      current.routes.push({ at: iso(this.now()), ...clone(route) });
      return current;
    }, "model.routed");
  }

  _models(task) {
    const primary = task.model ?? this.defaultModel;
    const models = [primary, ...(task.fallbackModels ?? this.fallbackModels)].filter(Boolean);
    return [
      ...new Map(models.map((model) => [`${model.providerID}/${model.modelID}`, model])).values(),
    ];
  }

  _prompt(task, step) {
    const dependencies = step.dependsOn.map((id) => {
      const dependency = task.plan.steps.find((item) => item.id === id);
      const result = typeof dependency?.result === "string" ? dependency.result : JSON.stringify(dependency?.result ?? null);
      return `## Dependency ${id}\n${result}`;
    });
    return [
      `# Autonomous task\n${task.goal}`,
      `# Step\n${step.title}\n${step.instructions}`,
      ...(dependencies.length ? [`# Completed dependencies\n${dependencies.join("\n\n")}`] : []),
      ...(step.idempotencyKey ? [`Use idempotency key ${step.idempotencyKey} for external side effects.`] : []),
      "Execute only this step. Return a concise result and any important artifacts.",
    ].join("\n\n");
  }

  async _send(task, step, text, controller, purpose = "step") {
    const models = this._models(task);
    if (!models.length) throw new EngineError("未配置模型");
    let lastError;
    for (const model of models) {
      const latest = this.store.get(task.id);
      if (!RUNNABLE_STATUSES.has(latest.status) || latest.status === "waiting_permission" || controller.signal.aborted) {
        throw abortError(controller.signal.reason);
      }
      const attempt = step?.attempts ?? 0;
      const route = {
        stepId: step?.id ?? null,
        attempt,
        purpose,
        providerID: model.providerID,
        modelID: model.modelID,
      };
      this._route(task.id, { ...route, outcome: "started" });
      const release = this.budgetManager.enter(latest, "tool");
      try {
        const result = await this.engine.sendMessage(
          latest.sessionId,
          { text, model, agent: latest.agent, idempotencyKey: step?.idempotencyKey },
          { signal: controller.signal, timeoutMs: latest.stepTimeoutMs, projectId: latest.projectId },
        );
        const after = this.store.get(task.id);
        if (!RUNNABLE_STATUSES.has(after.status) || after.status === "waiting_permission" || controller.signal.aborted) {
          throw abortError(controller.signal.reason);
        }
        this._route(task.id, { ...route, outcome: "succeeded" });
        return result;
      } catch (error) {
        lastError = error;
        const after = this.store.get(task.id);
        this._route(task.id, { ...route, outcome: "failed", error: errorRecord(error) });
        if (
          !RUNNABLE_STATUSES.has(after.status) ||
          after.status === "waiting_permission" ||
          controller.signal.aborted ||
          error?.name === "AbortError"
        ) {
          throw error;
        }
      } finally {
        release();
      }
    }
    throw lastError ?? new EngineError("模型请求失败");
  }

  async _ensureSession(task, controller, recovering) {
    if (task.sessionId && (await this.engine.sessionExists(task.sessionId, { projectId: task.projectId }))) return task;
    const previousSessionId = task.sessionId;
    const session = await this.engine.createSession({
      title: task.title,
      model: task.model ?? this.defaultModel,
      agent: task.agent,
      projectId: task.projectId,
    });
    if (!session?.id) throw new EngineError("创建会话失败：引擎未返回 session id");
    task = this._mutate(task.id, (current) => {
      current.sessionId = session.id;
      if (previousSessionId) this.taskBySession.delete(previousSessionId);
      this.taskBySession.set(session.id, current.id);
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    if ((recovering || task.checkpoint.summary) && task.checkpoint.summary) {
      await this._send(
        task,
        { id: "recovery", attempts: 0 },
        `Continue this autonomous task from its checkpoint summary:\n${task.checkpoint.summary}`,
        controller,
        "recovery",
      );
    }
    return this.store.get(task.id);
  }

  _interruptedStep(task) {
    return task.plan.steps.find((step) => step.status === "running" || step.status === "waiting_permission");
  }

  _prepareRecovery(task, confirmRecovery) {
    const step = this._interruptedStep(task);
    if (!step) return task;
    if (!step.idempotencyKey && !confirmRecovery && !task.checkpoint.pauseInterrupted) {
      const confirmation = {
        stepId: step.id,
        reason: "non_idempotent_interrupted_step",
        requestedAt: iso(this.now()),
      };
      this._mutate(task.id, (current) => {
        const resumeStatus = current.status;
        const next = transitionTask(current, "waiting_permission", { at: this.now() });
        next.resumeStatus = resumeStatus;
        next.checkpoint.pendingStepId = step.id;
        next.checkpoint.recoveryConfirmation = confirmation;
        const index = next.plan.steps.findIndex((item) => item.id === step.id);
        if (next.plan.steps[index].status === "running") {
          next.plan.steps[index] = transitionStep(next.plan.steps[index], "waiting_permission");
        }
        next.checkpoint = checkpointFromTask(next, { at: this.now() });
        return next;
      }, "recovery.required");
      throw new RecoveryConfirmationError(step.id);
    }
    return this._mutate(task.id, (current) => {
      const index = current.plan.steps.findIndex((item) => item.id === step.id);
      current.plan.steps[index] = {
        ...transitionStep(current.plan.steps[index], "pending"),
        attempts: Math.max(0, current.plan.steps[index].attempts - 1),
        error: null,
      };
      current.checkpoint.pendingStepId = null;
      current.checkpoint.recoveryConfirmation = null;
      current.checkpoint.pauseInterrupted = false;
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
  }

  async _plan(task, controller) {
    this._mutate(task.id, (current) => {
      current.budget.usage = this.budgetManager.reserveStep(current, this.now());
      return current;
    });
    const text = [
      "Create a plan for this autonomous task. Return only JSON:",
      '{"steps":[{"id":"...","title":"...","instructions":"...","dependsOn":[],"retry":{"maxAttempts":3,"backoffMs":250}}]}',
      `Goal: ${task.goal}`,
    ].join("\n");
    const result = await this._send(task, { id: "planning", attempts: 1 }, text, controller, "planning");
    const plan = parsePlan(result?.text);
    return this._mutate(task.id, (current) => {
      current.plan = plan;
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "plan.updated");
  }

  async _maybeSummarize(task, controller) {
    const context = this._context(task.id);
    const limit = task.model?.limit?.context ?? task.contextLimit ?? this.contextLimit;
    const ratio = limit > 0 ? context.tokens / limit : 0;
    if (ratio < this.summarizeThreshold) return task;
    const forced = ratio >= this.compactThreshold;
    const purpose = forced ? "compact" : "summarize";
    this._route(task.id, { purpose, outcome: "started" });
    try {
      const result = await this.engine.summarize(task.sessionId, task.model ?? this.defaultModel, { projectId: task.projectId });
      const latest = this.store.get(task.id);
      if (!ACTIVE_STATUSES.has(latest.status) || controller.signal.aborted) {
        throw abortError(controller.signal.reason);
      }
      const summary = typeof result === "string" ? result : result?.summary ?? result?.text;
      const updated = this._mutate(task.id, (current) => {
        current.checkpoint.summary = summary ?? current.checkpoint.summary;
        current.checkpoint.contextTokens = 0;
        current.checkpoint = checkpointFromTask(current, { at: this.now() });
        return current;
      }, "context.compacted");
      context.tokens = 0;
      this._route(task.id, { purpose, outcome: "succeeded" });
      return updated;
    } catch (error) {
      const latest = this.store.get(task.id);
      if (ACTIVE_STATUSES.has(latest.status)) {
        this._mutate(task.id, (current) => {
          if (!ACTIVE_STATUSES.has(current.status)) return current;
          const paused = transitionTask(current, "paused", { at: this.now() });
          paused.resumeStatus = "running";
          paused.error = errorRecord(error);
          paused.budget.usage = this.budgetManager.pause(paused, this.now());
          paused.checkpoint = checkpointFromTask(paused, { at: this.now() });
          return paused;
        }, "task.paused");
      }
      this._route(task.id, { purpose, outcome: "failed", error: errorRecord(error) });
      throw error;
    }
  }

  _startStep(taskId, stepId) {
    return this._mutate(taskId, (current) => {
      const index = current.plan.steps.findIndex((item) => item.id === stepId);
      const usage = this.budgetManager.reserveStep(current, this.now());
      const started = {
        ...transitionStep(current.plan.steps[index], "running"),
        attempts: current.plan.steps[index].attempts + 1,
        error: null,
      };
      current.plan.steps[index] = started;
      current.budget.usage = usage;
      current.checkpoint.pendingStepId = stepId;
      current.checkpoint.sideEffects.push({
        key: started.idempotencyKey ?? null,
        stepId,
        attempt: started.attempts,
        status: "started",
        at: iso(this.now()),
        compensation: started.compensation ?? null,
      });
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "step.started");
  }

  _failStep(taskId, stepId, error) {
    const willRetry = this.store.get(taskId).plan.steps.find((item) => item.id === stepId).attempts
      < this.store.get(taskId).plan.steps.find((item) => item.id === stepId).retry.maxAttempts;
    return this._mutate(taskId, (current) => {
      const index = current.plan.steps.findIndex((item) => item.id === stepId);
      current.plan.steps[index] = {
        ...transitionStep(current.plan.steps[index], willRetry ? "pending" : "failed"),
        error: errorRecord(error),
      };
      const effectIndex = current.checkpoint.sideEffects.map((item) => item.stepId === stepId).lastIndexOf(true);
      if (effectIndex >= 0) current.checkpoint.sideEffects[effectIndex].status = "failed";
      current.checkpoint.pendingStepId = null;
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, willRetry ? "step.retrying" : "step.failed");
  }

  _failTask(taskId, error) {
    const task = this.store.get(taskId);
    if (!task || !ACTIVE_STATUSES.has(task.status)) return task;
    return this._mutate(taskId, (current) => {
      if (!ACTIVE_STATUSES.has(current.status)) return current;
      const failed = transitionTask(current, "failed", { at: this.now() });
      failed.error = errorRecord(error);
      failed.budget.usage = this.budgetManager.pause(failed, this.now());
      failed.checkpoint = checkpointFromTask(failed, { at: this.now() });
      return failed;
    }, "task.failed");
  }

  async _executeStep(task, step, controller) {
    while (true) {
      const latest = this.store.get(task.id);
      if (latest.status !== "running" || controller.signal.aborted) return;
      const currentStep = latest.plan.steps.find((item) => item.id === step.id);
      if (!currentStep || currentStep.status !== "pending") return;
      let started;
      try {
        started = this._startStep(task.id, step.id);
      } catch (error) {
        this._failTask(task.id, error);
        return;
      }
      const startedStep = started.plan.steps.find((item) => item.id === step.id);
      this._armDuration(task.id);
      try {
        const result = await this._send(started, startedStep, this._prompt(started, startedStep), controller);
        const text = typeof result === "string" ? result : result?.text ?? JSON.stringify(result ?? "");
        this._mutate(task.id, (current) => {
          if (current.status !== "running") return current;
          const index = current.plan.steps.findIndex((item) => item.id === step.id);
          current.plan.steps[index] = {
            ...transitionStep(current.plan.steps[index], "succeeded"),
            result: text,
            error: null,
          };
          const effectIndex = current.checkpoint.sideEffects.map((item) => item.stepId === step.id).lastIndexOf(true);
          if (effectIndex >= 0) current.checkpoint.sideEffects[effectIndex].status = "completed";
          if (result?.eventCursor) current.checkpoint.eventCursor = result.eventCursor;
          current.checkpoint.pendingStepId = null;
          current.checkpoint = checkpointFromTask(current, { at: this.now() });
          return current;
        }, "step.succeeded");
        return;
      } catch (error) {
        const after = this.store.get(task.id);
        if (after.status !== "running" || controller.signal.aborted || error?.name === "AbortError") return;
        const failed = this._failStep(task.id, step.id, error);
        const failedStep = failed.plan.steps.find((item) => item.id === step.id);
        if (failedStep.status === "failed") {
          this._failTask(task.id, error);
          return;
        }
        const backoff = Math.min(
          failedStep.retry.backoffMs * 2 ** (failedStep.attempts - 1),
          failedStep.retry.maxBackoffMs,
        );
        try {
          await this.sleep(backoff, controller.signal);
        } catch {
          return;
        }
      }
    }
  }

  async _loop(taskId, controller, recovering) {
    let task = this.store.get(taskId);
    if (!task || !RUNNABLE_STATUSES.has(task.status)) return task;
    if (task.status === "queued") {
      task = this._mutate(taskId, (current) => transitionTask(current, "planning", { at: this.now() }), "task.planning");
    }
    task = this._prepareRecovery(task, controller.confirmRecovery);
    task = await this._ensureSession(task, controller, recovering);
    this._armDuration(taskId);
    if (!task.plan.steps.length) task = await this._plan(task, controller);
    if (task.status === "planning") {
      task = this._mutate(taskId, (current) => transitionTask(current, "running", { at: this.now() }), "task.running");
    }
    this._armDuration(taskId);
    while (true) {
      task = this.store.get(taskId);
      if (task.status !== "running" || controller.signal.aborted) return task;
      if (task.plan.steps.every((step) => step.status === "succeeded" || step.status === "skipped")) {
        return this._mutate(taskId, (current) => transitionTask(current, "succeeded", { at: this.now() }), "task.succeeded");
      }
      const ready = readySteps(task);
      if (!ready.length) {
        return this._failTask(taskId, new RuntimeError("DEPENDENCY_FAILED", "没有可执行步骤，依赖未满足"));
      }
      task = await this._maybeSummarize(task, controller);
      if (task.status !== "running") return task;
      await this._executeStep(task, ready[0], controller);
    }
  }

  run(taskOrId, options = {}) {
    const task = typeof taskOrId === "string" ? this.store.get(taskOrId) : taskOrId;
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", "任务不存在", { status: 404 });
    if (this.runs.has(task.id)) {
      const active = this.runs.get(task.id);
      if (active.controller.signal.aborted) {
        return active.promise.catch(() => undefined).then(() => this.run(task.id, options));
      }
      return active.promise;
    }
    if (!RUNNABLE_STATUSES.has(task.status)) return Promise.resolve(task);
    const controller = /** @type {AbortController & { confirmRecovery: boolean }} */ (new AbortController());
    controller.confirmRecovery = options.confirmRecovery ?? false;
    const run = { controller, promise: null, durationTimer: null };
    run.promise = Promise.resolve()
      .then(async () => {
        const current = this.store.get(task.id);
        this._mutate(task.id, (item) => {
          item.budget.usage = this.budgetManager.start(item, this.now());
          return item;
        });
        if (current.sessionId) this.taskBySession.set(current.sessionId, task.id);
        this._context(task.id);
        try {
          return await this._loop(task.id, controller, current.status === "running" || Boolean(current.checkpoint.summary));
        } catch (error) {
          const latest = this.store.get(task.id);
          if (
            error instanceof RecoveryConfirmationError ||
            !ACTIVE_STATUSES.has(latest.status) ||
            (controller.signal.aborted && error?.name === "AbortError")
          ) {
            return latest;
          }
          return this._failTask(task.id, error);
        }
      })
      .finally(() => {
        if (run.durationTimer) clearTimeout(run.durationTimer);
        this.runs.delete(task.id);
        const sessionId = this.store.get(task.id)?.sessionId;
        if (sessionId && this.taskBySession.get(sessionId) === task.id) this.taskBySession.delete(sessionId);
      });
    this.runs.set(task.id, run);
    return run.promise;
  }

  async pause(taskId) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (["succeeded", "failed", "cancelled", "paused"].includes(task.status)) return task;
    const step = this._interruptedStep(task);
    const paused = this._mutate(taskId, (current) => {
      const next = transitionTask(current, "paused", { at: this.now() });
      next.resumeStatus = task.status;
      next.budget.usage = this.budgetManager.pause(next, this.now());
      if (step) {
        const index = next.plan.steps.findIndex((item) => item.id === step.id);
        next.plan.steps[index] = transitionStep(next.plan.steps[index], "pending");
        next.plan.steps[index].attempts = Math.max(0, next.plan.steps[index].attempts - 1);
        next.checkpoint.pauseInterrupted = true;
      }
      next.checkpoint.pendingStepId = null;
      next.checkpoint = checkpointFromTask(next, { at: this.now() });
      return next;
    }, "task.paused");
    this.runs.get(taskId)?.controller.abort();
    if (task.sessionId) {
      await Promise.resolve(this.engine.abortSession(task.sessionId, { projectId: task.projectId })).catch((error) => {
        this.logger.warn("engine.pause_abort_failed", { taskId, error: error.message });
      });
    }
    return paused;
  }

  async resume(taskId, { confirmRecovery = false } = {}) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (task.status === "waiting_permission" && task.checkpoint.recoveryConfirmation) {
      if (!confirmRecovery) throw new RecoveryConfirmationError(task.checkpoint.recoveryConfirmation.stepId);
      this._mutate(taskId, (current) => {
        const stepId = current.checkpoint.recoveryConfirmation.stepId;
        const index = current.plan.steps.findIndex((item) => item.id === stepId);
        current.plan.steps[index] = transitionStep(current.plan.steps[index], "pending");
        current.checkpoint.recoveryConfirmation = null;
        current.status = "running";
        delete current.resumeStatus;
        current.error = null;
        return current;
      });
      return this.run(taskId, { confirmRecovery: true });
    }
    if (task.status !== "paused") return task;
    const resumed = this._mutate(taskId, (current) => {
      const next = transitionTask(current, current.resumeStatus ?? "running", { at: this.now() });
      next.budget.usage = this.budgetManager.resume(next, this.now());
      next.error = null;
      return next;
    }, "task.resumed");
    return this.run(resumed.id);
  }

  async cancel(taskId) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (task.status === "cancelled") return task;
    if (["succeeded", "failed"].includes(task.status)) {
      throw new RuntimeError("TASK_TERMINAL", "已完成任务不能取消", { status: 409 });
    }
    const cancelled = this._mutate(taskId, (current) => {
      const next = transitionTask(current, "cancelled", { at: this.now() });
      next.budget.usage = this.budgetManager.pause(next, this.now());
      next.plan.steps = next.plan.steps.map((step) =>
        ["pending", "running", "waiting_permission"].includes(step.status)
          ? { ...transitionStep(step, "cancelled"), error: "任务已取消" }
          : step,
      );
      next.checkpoint.pendingStepId = null;
      next.checkpoint = checkpointFromTask(next, { at: this.now() });
      return next;
    }, "task.cancelled");
    this.runs.get(taskId)?.controller.abort();
    if (task.sessionId) {
      await Promise.resolve(this.engine.abortSession(task.sessionId, { projectId: task.projectId })).catch((error) => {
        this.logger.warn("engine.cancel_abort_failed", { taskId, error: error.message });
      });
    }
    return cancelled;
  }

  async replyPermission(taskId, permissionId, response) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (task.status !== "waiting_permission" || task.checkpoint.recoveryConfirmation) {
      throw new RuntimeError("NO_PENDING_PERMISSION", "任务没有待处理权限", { status: 409 });
    }
    if (!task.sessionId || !permissionId) {
      throw new RuntimeError("INVALID_PERMISSION", "权限参数无效", { status: 400 });
    }
    await this.engine.replyPermission(task.sessionId, permissionId, response, { projectId: task.projectId });
    const active = this.runs.has(taskId);
    const replied = this._mutate(taskId, (current) => {
      const next = transitionTask(current, current.resumeStatus ?? "running", { at: this.now() });
      next.budget.usage = this.budgetManager.resume(next, this.now());
      const step = next.plan.steps.find((item) => item.id === next.checkpoint.pendingStepId);
      if (step?.status === "waiting_permission") {
        const index = next.plan.steps.findIndex((item) => item.id === step.id);
        next.plan.steps[index] = transitionStep(step, active ? "running" : "pending");
        if (!active) next.plan.steps[index].attempts = Math.max(0, next.plan.steps[index].attempts - 1);
      }
      next.checkpoint.pendingPermission = null;
      if (!active) next.checkpoint.pendingStepId = null;
      delete next.resumeStatus;
      return next;
    }, "permission.replied");
    return active ? replied : this.run(taskId);
  }

  recordCompensation(taskId, stepId, result) {
    return this._mutate(taskId, (current) => {
      current.checkpoint.compensationLog.push({ stepId, at: iso(this.now()), ...clone(result) });
      const effect = current.checkpoint.sideEffects.find(
        (item) => item.stepId === stepId && item.status === "failed",
      );
      if (effect) effect.status = "compensated";
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "compensation.recorded");
  }

  checkpoint(taskId) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    return this._mutate(taskId, (current) => {
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "checkpoint.saved", { defer: true });
  }

  close() {
    this.engine.off?.("event", this.onEngineEvent);
    this.engine.off?.("usage", this.onUsage);
    for (const run of this.runs.values()) {
      if (run.durationTimer) clearTimeout(run.durationTimer);
      run.controller.abort();
    }
    this.removeAllListeners();
  }
}

module.exports = { TaskRunner, parsePlan };
