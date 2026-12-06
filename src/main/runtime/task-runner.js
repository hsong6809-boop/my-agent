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
  revisePlan,
  iso,
  readySteps,
  transitionStep,
  transitionTask,
} = require("./models");
const { LIAN_AGENT_NAME } = require("../prompts/registry");
const { mergeSystem } = require("./context-injection");

const ACTIVE_STATUSES = new Set(["planning", "running", "waiting_permission"]);
const RUNNABLE_STATUSES = new Set(["queued", "planning", "running"]);
const READ_ONLY_PURPOSES = new Set(["planning", "verification", "replan"]);
const VERIFICATION_READ_TOOLS = new Set(["read", "read_file", "file_read"]);
const STEP_CONCURRENCY_DEFAULT = 3;
const STEP_CONCURRENCY_MIN = 1;
const STEP_CONCURRENCY_MAX = 4;

function normalizeStepConcurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return STEP_CONCURRENCY_DEFAULT;
  return Math.min(STEP_CONCURRENCY_MAX, Math.max(STEP_CONCURRENCY_MIN, Math.floor(number)));
}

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

function isTransientError(error) {
  const status = Number(error?.status ?? error?.details?.status) || 0;
  return error?.retryable === true
    || error?.name === "TimeoutError"
    || status === 408
    || status === 429
    || status >= 502;
}

function canRepeatSideEffects(step) {
  return step?.readOnly === true || step?.sideEffect === false;
}

function parsePlan(text, existingSteps = []) {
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
  const steps = parsed.steps ?? parsed.plan?.steps ?? [];
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new RuntimeError("INVALID_MODEL_PLAN", "模型计划不能为空", { status: 502 });
  }
  const normalized = steps.map((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) return step;
    const retry = step.retry ?? {};
    return {
      ...step,
      status: "pending",
      attempts: 0,
      result: null,
      error: null,
      retry: {
        ...retry,
        maxAttempts: canRepeatSideEffects(step) ? retry.maxAttempts ?? 3 : 1,
      },
    };
  });
  return createPlan([...existingSteps, ...normalized]);
}

function sessionEvidenceKeys(messages) {
  const messageIds = new Set();
  const toolIds = new Set();
  for (const message of messages) {
    if (message?.info?.id) messageIds.add(message.info.id);
    for (const part of message?.parts ?? []) {
      if (part?.callID) toolIds.add(part.callID);
    }
  }
  return { messageIds, toolIds };
}

function newVerificationMessages(messages, before) {
  return messages.flatMap((message) => {
    const newMessage = Boolean(message?.info?.id && !before.messageIds.has(message.info.id));
    const parts = (message?.parts ?? []).filter((part) => newMessage || (part?.callID && !before.toolIds.has(part.callID)));
    return newMessage || parts.length ? [{ ...message, parts }] : [];
  });
}

function verificationToolEvidence(messages) {
  const evidence = [];
  for (const message of messages) {
    for (const part of message?.parts ?? []) {
      if (part?.type !== "tool" || part.state?.status !== "completed" || !VERIFICATION_READ_TOOLS.has(part.tool)) continue;
      const output = String(part.state.output ?? "");
      if (!output.trim()) continue;
      evidence.push({
        id: part.callID ?? part.id ?? null,
        tool: part.tool,
        input: part.state.input ?? null,
        output: output.slice(0, 4000),
      });
    }
  }
  return evidence.slice(0, 50);
}

function parseVerification(text, criteria) {
  const cleaned = String(text ?? "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new RuntimeError("INVALID_VERIFICATION_RESULT", "模型未返回 JSON 验收结果", { status: 502 });
  }
  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (error) {
    throw new RuntimeError("INVALID_VERIFICATION_RESULT", `模型验收 JSON 无效: ${error.message}`, { status: 502 });
  }
  if (typeof parsed.passed !== "boolean"
    || !Array.isArray(parsed.issues)
    || parsed.issues.some((issue) => typeof issue !== "string")
    || !Array.isArray(parsed.evidence)
    || parsed.evidence.some((item) => typeof item !== "string")
    || !Array.isArray(parsed.checks)
    || parsed.checks.length !== criteria.length
    || parsed.checks.some((check) => !check || typeof check.criterion !== "string" || typeof check.passed !== "boolean" || typeof check.evidence !== "string" || !Array.isArray(check.toolCallIds) || check.toolCallIds.some((id) => typeof id !== "string"))
    || typeof parsed.summary !== "string"
    || (parsed.passed && (!parsed.evidence.some((item) => item.trim()) || parsed.checks.some((check) => !check.passed || !check.evidence.trim() || !check.toolCallIds.length)))) {
    throw new RuntimeError("INVALID_VERIFICATION_RESULT", "验收结果必须逐条覆盖验收标准，并在通过时给出证据", { status: 502 });
  }
  const expected = [...criteria].sort();
  const actual = parsed.checks.map((check) => check.criterion).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new RuntimeError("INVALID_VERIFICATION_RESULT", "验收检查项与验收标准不一致", { status: 502 });
  }
  return {
    passed: parsed.passed,
    issues: parsed.issues.slice(0, 50),
    evidence: parsed.evidence.slice(0, 50).map((item) => item.slice(0, 4000)),
    checks: parsed.checks.map((check) => ({
      criterion: check.criterion,
      passed: check.passed,
      evidence: check.evidence.slice(0, 4000),
      toolCallIds: [...new Set(check.toolCallIds)].slice(0, 50),
    })),
    summary: parsed.summary.slice(0, 4000),
  };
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
   * @param {number} [options.stepConcurrency]
   * @param {(taskId: string, options?: *) => Promise<*>} [options.schedule]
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
    stepConcurrency = STEP_CONCURRENCY_DEFAULT,
    schedule,
    ...runtimeOptions
  } = {}) {
    super();
    if (!store || !engine || typeof engine.sendMessage !== "function") {
      throw new RuntimeError("INVALID_CONFIG", "TaskRunner 需要 store 和 engine", { status: 400 });
    }
    this.store = store;
    this.engine = engine;
    /** @type {((text: string, options?: { projectId?: string }) => Promise<string> | string) | null} */
    this.contextProvider = null;
    this.budgetManager = budgetManager;
    this.logger = logger.child ? logger.child({ component: "task-runner" }) : logger;
    this.sleep = sleep;
    this.now = now;
    this.defaultModel = defaultModel;
    this.fallbackModels = fallbackModels;
    this.contextLimit = contextLimit;
    this.summarizeThreshold = summarizeThreshold;
    this.compactThreshold = compactThreshold;
    this.stepConcurrency = normalizeStepConcurrency(stepConcurrency);
    this.writeQueues = new Map();
    const compensationExecutors = Reflect.get(runtimeOptions, "compensationExecutors") ?? new Map();
    this.compensationExecutors = compensationExecutors instanceof Map
      ? compensationExecutors
      : new Map(Object.entries(compensationExecutors));
    this.compensations = new Map();
    this.schedule = typeof schedule === "function" ? schedule : null;
    this.runs = new Map();
    this.taskBySession = new Map();
    this.contexts = new Map();
    this.onEngineEvent = (event) => this._onEngineEvent(event);
    this.onUsage = (usage) => this._onUsage(usage);
    engine.on?.("event", this.onEngineEvent);
    engine.on?.("usage", this.onUsage);
  }

  _emit(type, task, fields = {}) {
    this.emit(type, { type, taskId: task.id, projectId: task.projectId, sequence: task.eventSeq, task: clone(task), ...fields });
  }

  _mutate(taskId, mutator, eventType = "task.updated", options = {}, fields = {}) {
    const task = this.store.update(taskId, (current) => {
      current.eventSeq = (current.eventSeq ?? 0) + 1;
      return mutator(current);
    }, { at: this.now(), ...options });
    this._emit(eventType, task, fields);
    return task;
  }

  /**
   * 并行批次里的步骤可能同时要写 plan / checkpoint / budget，
   * 统一挂到同一条 promise 链上，写入顺序即入队顺序，不会交错。
   */
  _enqueue(taskId, work) {
    const previous = this.writeQueues.get(taskId) ?? Promise.resolve();
    const queued = previous.then(work, work);
    this.writeQueues.set(taskId, queued.then(() => undefined, () => undefined));
    return queued;
  }

  _mutateQueued(taskId, mutator, eventType = "task.updated", options = {}, fields = {}) {
    return this._enqueue(taskId, () => this._mutate(taskId, mutator, eventType, options, fields));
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
      if (!task || !ACTIVE_STATUSES.has(task.status)) return;
      if (event.type === "permission.replied") {
        const permissionId = properties.id ?? properties.permissionID ?? properties.permissionId;
        this._completePermissionReply(taskId, permissionId);
        return;
      }
      if (event.type !== "permission.asked" || !properties.id) return;
      this._mutate(taskId, (current) => {
        if (!ACTIVE_STATUSES.has(current.status)) return current;
        if (current.status === "waiting_permission") {
          current.checkpoint.pendingPermission = clone(properties);
          current.checkpoint.permissionSessionId = sessionId;
          current.checkpoint = checkpointFromTask(current, { at: this.now() });
          return current;
        }
        const resumeStatus = current.status;
        const next = transitionTask(current, "waiting_permission", { at: this.now() });
        next.resumeStatus = resumeStatus;
        next.budget.usage = this.budgetManager.pause(next, this.now());
        next.checkpoint.pendingPermission = clone(properties);
        next.checkpoint.permissionSessionId = sessionId;
        const step = next.plan.steps.find((item) => item.id === next.checkpoint.pendingStepId);
        if (step?.status === "running") {
          const index = next.plan.steps.findIndex((item) => item.id === step.id);
          next.plan.steps[index] = transitionStep(step, "waiting_permission");
        }
        next.checkpoint = checkpointFromTask(next, { at: this.now() });
        return next;
      }, "permission.requested");
      this._armDuration(taskId);
    } catch (error) {
      this.logger.error("task engine event failed", { taskId: this.taskBySession.get(event.properties?.sessionID), error: error.message });
    }
  }

  _completePermissionReply(taskId, permissionId) {
    const latest = this.store.get(taskId);
    if (!latest || latest.status !== "waiting_permission" || latest.checkpoint.recoveryConfirmation) {
      return { task: latest, changed: false };
    }
    const pendingId = latest.checkpoint.pendingPermission?.id;
    if (pendingId && permissionId && pendingId !== permissionId) return { task: latest, changed: false };
    let changed = false;
    const task = this.store.update(taskId, (current) => {
      if (current.status !== "waiting_permission" || current.checkpoint.recoveryConfirmation) return current;
      const pendingId = current.checkpoint.pendingPermission?.id;
      if (pendingId && permissionId && pendingId !== permissionId) return current;
      current.eventSeq = (current.eventSeq ?? 0) + 1;
      changed = true;
      const active = this.runs.has(taskId);
      const next = transitionTask(current, current.resumeStatus ?? "running", { at: this.now() });
      next.budget.usage = this.budgetManager.resume(next, this.now());
      const step = next.plan.steps.find((item) => item.id === next.checkpoint.pendingStepId);
      if (step?.status === "waiting_permission") {
        const index = next.plan.steps.findIndex((item) => item.id === step.id);
        next.plan.steps[index] = transitionStep(step, active ? "running" : "pending");
        if (!active) {
          next.plan.steps[index].attempts = canRepeatSideEffects(step)
            ? Math.max(0, step.attempts - 1)
            : step.attempts;
        }
      }
      next.checkpoint.pendingPermission = null;
      next.checkpoint.permissionSessionId = null;
      if (!active) next.checkpoint.pendingStepId = null;
      delete next.resumeStatus;
      next.checkpoint = checkpointFromTask(next, { at: this.now() });
      return next;
    }, { at: this.now() });
    if (!changed) return { task, changed };
    this._emit("permission.replied", task);
    this._armDuration(taskId);
    if (!this.runs.has(taskId)) void this._scheduleRun(taskId).catch((error) => this.logger.error("task permission resume failed", { taskId, error: error.message }));
    return { task, changed };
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

  async _abortSessions(task) {
    for (const sessionId of [task.sessionId, task.checkpoint?.verificationSessionId]) {
      if (!sessionId) continue;
      try {
        await this.engine.abortSession(sessionId, { projectId: task.projectId });
      } catch (error) {
        this.logger.warn("engine.abort_failed", { taskId: task.id, sessionId, error: error.message });
      }
    }
  }

  _stopForBudget(taskId, reasons) {
    const task = this.store.get(taskId);
    if (!task || !ACTIVE_STATUSES.has(task.status)) return;
    if (this.runs.get(taskId)?.durationTimer) clearTimeout(this.runs.get(taskId).durationTimer);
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
    void this._abortSessions(task);
  }

  _armDuration(taskId) {
    const run = this.runs.get(taskId);
    if (run?.durationTimer) clearTimeout(run.durationTimer);
    if (!run) return;
    const task = this.store.get(taskId);
    if (!task || !ACTIVE_STATUSES.has(task.status) || task.status === "waiting_permission") return;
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

  async _send(task, step, text, controller, purpose = "step", sessionId = null, system = undefined) {
    const models = this._models(task);
    if (!models.length) throw new EngineError("未配置模型");
    let lastError;
    for (const [modelIndex, model] of models.entries()) {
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
        let injected = "";
        if (typeof this.contextProvider === "function") {
          try {
            injected = await this.contextProvider(text, { projectId: latest.projectId });
          } catch {
            injected = "";
          }
        }
        const result = await this.engine.sendMessage(
          sessionId ?? latest.sessionId,
          {
            text,
            model,
            agent: latest.agent ?? LIAN_AGENT_NAME,
            idempotencyKey: step?.idempotencyKey,
            readOnly: READ_ONLY_PURPOSES.has(purpose) || step?.readOnly === true || step?.sideEffect === false,
            system: mergeSystem(system, injected),
          },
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
        if (
          modelIndex === models.length - 1
          || !isTransientError(error)
          || (purpose === "step" && !canRepeatSideEffects(step))
        ) {
          throw error;
        }
      } finally {
        release();
      }
    }
    throw lastError ?? new EngineError("模型请求失败");
  }

  _executionKey(task, suffix, attempt) {
    const base = task.executionKey ?? task.launchKey ?? task.id;
    return attempt === undefined ? `${base}:${suffix}` : `${base}:${suffix}:${attempt}`;
  }

  async _ensureSession(task, controller, recovering) {
    if (task.sessionId && (await this.engine.sessionExists(task.sessionId, {
      projectId: task.projectId,
      signal: controller.signal,
      timeoutMs: task.stepTimeoutMs,
    }))) return task;
    const previousSessionId = task.sessionId;
    const pendingCreation = task.checkpoint.sessionCreation;
    if (["started", "running", "unknown"].includes(pendingCreation?.status)) {
      throw new RuntimeError("EXECUTION_OUTCOME_UNKNOWN", "上次会话创建结果不确定，不能自动重复创建", {
        status: 409,
        details: { executionKey: pendingCreation.executionKey },
      });
    }
    const generation = (pendingCreation?.generation ?? 0) + 1;
    const executionKey = this._executionKey(task, "session", generation);
    task = this._mutate(task.id, (current) => {
      current.checkpoint.sessionCreation = {
        executionKey,
        generation,
        status: "started",
        at: iso(this.now()),
      };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    let session;
    try {
      session = await this.engine.createSession({
        title: task.title,
        model: task.model ?? this.defaultModel,
        agent: task.agent ?? LIAN_AGENT_NAME,
        projectId: task.projectId,
        signal: controller.signal,
        timeoutMs: task.stepTimeoutMs,
      });
      if (!session?.id) throw new EngineError("创建会话失败：引擎未返回 session id");
    } catch (error) {
      this._mutate(task.id, (current) => {
        current.checkpoint.sessionCreation = {
          ...current.checkpoint.sessionCreation,
          status: "unknown",
          error: errorRecord(error),
          updatedAt: iso(this.now()),
        };
        current.checkpoint = checkpointFromTask(current, { at: this.now() });
        return current;
      });
      if (controller.signal.aborted || error?.name === "AbortError") throw error;
      throw new RuntimeError("EXECUTION_OUTCOME_UNKNOWN", "会话创建结果不确定，不能自动重复创建", {
        status: 409,
        details: { executionKey, cause: errorRecord(error) },
      });
    }
    task = this._mutate(task.id, (current) => {
      current.sessionId = session.id;
      if (previousSessionId) this.taskBySession.delete(previousSessionId);
      this.taskBySession.set(session.id, current.id);
      current.checkpoint.sessionCreation = {
        ...current.checkpoint.sessionCreation,
        status: "succeeded",
        sessionId: session.id,
        updatedAt: iso(this.now()),
      };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    if ((recovering || task.checkpoint.summary) && task.checkpoint.summary) {
      await this._send(
        task,
        { id: "recovery", attempts: 0, readOnly: true },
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

  _interruptedSteps(task) {
    return task.plan.steps.filter((step) => step.status === "running" || step.status === "waiting_permission");
  }

  _prepareRecovery(task, confirmRecovery) {
    const steps = this._interruptedSteps(task);
    if (!steps.length) return task;
    // 并行批次被中断时可能留下多个在飞步骤；非只读的那种受调度不变式保护，至多一个，由它决定要不要人工确认
    const blocking = steps.find((step) => !canRepeatSideEffects(step));
    if (blocking && !confirmRecovery) {
      const confirmation = {
        stepId: blocking.id,
        reason: "non_idempotent_interrupted_step",
        requestedAt: iso(this.now()),
      };
      this._mutate(task.id, (current) => {
        const resumeStatus = current.status;
        const next = transitionTask(current, "waiting_permission", { at: this.now() });
        next.resumeStatus = resumeStatus;
        next.checkpoint.pendingStepId = blocking.id;
        next.checkpoint.recoveryConfirmation = confirmation;
        const index = next.plan.steps.findIndex((item) => item.id === blocking.id);
        if (next.plan.steps[index].status === "running") {
          next.plan.steps[index] = transitionStep(next.plan.steps[index], "waiting_permission");
        }
        next.checkpoint = checkpointFromTask(next, { at: this.now() });
        return next;
      }, "recovery.required");
      throw new RecoveryConfirmationError(blocking.id);
    }
    return this._mutate(task.id, (current) => {
      for (const step of steps) {
        const index = current.plan.steps.findIndex((item) => item.id === step.id);
        if (index < 0) continue;
        const interrupted = current.plan.steps[index];
        if (interrupted.status !== "running" && interrupted.status !== "waiting_permission") continue;
        current.plan.steps[index] = {
          ...transitionStep(interrupted, "pending"),
          attempts: canRepeatSideEffects(interrupted)
            ? Math.max(0, interrupted.attempts - 1)
            : interrupted.attempts,
          error: null,
        };
      }
      current.checkpoint.pendingStepId = null;
      current.checkpoint.recoveryConfirmation = null;
      current.checkpoint.pauseInterrupted = false;
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
  }

  async _plan(task, controller) {
    const executionKey = this._executionKey(task, "planning");
    this._mutate(task.id, (current) => {
      current.budget.usage = this.budgetManager.reserveStep(current, this.now());
      const previous = current.checkpoint.planningExecution;
      current.checkpoint.planningExecution = {
        ...(previous ?? {}),
        executionKey,
        status: "started",
        recoveryCount: (previous?.recoveryCount ?? 0) + (previous ? 1 : 0),
        at: iso(this.now()),
      };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    const text = [
      "Create a plan for this autonomous task. Return only JSON:",
      '{"steps":[{"id":"...","title":"...","instructions":"...","dependsOn":[],"retry":{"maxAttempts":1,"backoffMs":250}}]}',
      `Goal: ${task.goal}`,
    ].join("\n");
    let plan;
    try {
      const result = await this._send(task, { id: "planning", attempts: 1, readOnly: true }, text, controller, "planning");
      plan = parsePlan(result?.text);
    } catch (error) {
      this._mutate(task.id, (current) => {
        current.checkpoint.planningExecution = {
          ...current.checkpoint.planningExecution,
          status: "failed",
          error: errorRecord(error),
          updatedAt: iso(this.now()),
        };
        current.checkpoint = checkpointFromTask(current, { at: this.now() });
        return current;
      });
      throw error;
    }
    return this._mutate(task.id, (current) => {
      current.plan = plan;
      current.checkpoint.planningExecution = {
        ...current.checkpoint.planningExecution,
        status: "succeeded",
        updatedAt: iso(this.now()),
      };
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
      const result = await this.engine.summarize(task.sessionId, task.model ?? this.defaultModel, {
        projectId: task.projectId,
        signal: controller.signal,
        timeoutMs: task.stepTimeoutMs,
      });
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
    return this._mutateQueued(taskId, (current) => {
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
      const executionKey = this._executionKey(current, stepId, started.attempts);
      const effect = {
        key: started.idempotencyKey ?? null,
        executionKey,
        launchKey: current.launchKey,
        idempotencyEnforced: false,
        sideEffect: started.sideEffect ?? null,
        readOnly: started.readOnly === true,
        stepId,
        attempt: started.attempts,
        status: "started",
        at: iso(this.now()),
        compensation: started.compensation ?? null,
      };
      const effectIndex = current.checkpoint.sideEffects.findIndex((item) => item.executionKey === executionKey);
      if (effectIndex >= 0) {
        current.checkpoint.sideEffects[effectIndex] = {
          ...current.checkpoint.sideEffects[effectIndex],
          ...effect,
          recoveryCount: (current.checkpoint.sideEffects[effectIndex].recoveryCount ?? 0) + 1,
        };
      } else {
        current.checkpoint.sideEffects.push(effect);
      }
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "step.started");
  }

  _failStep(taskId, stepId, error) {
    return this._enqueue(taskId, () => {
      const currentStep = this.store.get(taskId).plan.steps.find((item) => item.id === stepId);
      const willRetry = canRepeatSideEffects(currentStep)
        && isTransientError(error)
        && currentStep.attempts < currentStep.retry.maxAttempts;
      return this._mutate(taskId, (current) => {
        const index = current.plan.steps.findIndex((item) => item.id === stepId);
        current.plan.steps[index] = {
          ...transitionStep(current.plan.steps[index], willRetry ? "pending" : "failed"),
          error: errorRecord(error),
        };
        const effectIndex = current.checkpoint.sideEffects.map((item) => item.stepId === stepId).lastIndexOf(true);
        if (effectIndex >= 0) {
          current.checkpoint.sideEffects[effectIndex].status = "failed";
          current.checkpoint.sideEffects[effectIndex].error = errorRecord(error);
        }
        if (current.checkpoint.pendingStepId === stepId) current.checkpoint.pendingStepId = null;
        current.checkpoint = checkpointFromTask(current, { at: this.now() });
        return current;
      }, willRetry ? "step.retrying" : "step.failed");
    });
  }

  _failTask(taskId, error) {
    return this._enqueue(taskId, () => {
      const task = this.store.get(taskId);
      if (!task || !ACTIVE_STATUSES.has(task.status)) return task;
      if (this.runs.get(taskId)?.durationTimer) clearTimeout(this.runs.get(taskId).durationTimer);
      return this._mutate(taskId, (current) => {
        if (!ACTIVE_STATUSES.has(current.status)) return current;
        const failed = transitionTask(current, "failed", { at: this.now() });
        failed.error = errorRecord(error);
        failed.budget.usage = this.budgetManager.pause(failed, this.now());
        failed.checkpoint = checkpointFromTask(failed, { at: this.now() });
        return failed;
      }, "task.failed");
    });
  }

  async _executeStep(task, step, controller, abortScope = null) {
    while (true) {
      const latest = this.store.get(task.id);
      if (latest.status !== "running" || controller.signal.aborted) return;
      const currentStep = latest.plan.steps.find((item) => item.id === step.id);
      if (!currentStep || currentStep.status !== "pending") return;
      let started;
      try {
        started = await this._startStep(task.id, step.id);
      } catch (error) {
        await this._failTask(task.id, error);
        abortScope?.abort(error);
        return;
      }
      const startedStep = started.plan.steps.find((item) => item.id === step.id);
      this._armDuration(task.id);
      try {
        const result = await this._send(started, startedStep, this._prompt(started, startedStep), controller);
        const text = typeof result === "string" ? result : result?.text ?? JSON.stringify(result ?? "");
        await this._mutateQueued(task.id, (current) => {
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
          if (current.checkpoint.pendingStepId === step.id) current.checkpoint.pendingStepId = null;
          current.checkpoint = checkpointFromTask(current, { at: this.now() });
          return current;
        }, "step.succeeded");
        return;
      } catch (error) {
        const after = this.store.get(task.id);
        if (after.status !== "running" || controller.signal.aborted || error?.name === "AbortError") return;
        const failed = await this._failStep(task.id, step.id, error);
        const failedStep = failed.plan.steps.find((item) => item.id === step.id);
        if (failedStep.status === "failed") {
          await this._failTask(task.id, error);
          abortScope?.abort(error);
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

  async _ensureVerificationSession(task, controller) {
    const existing = task.checkpoint.verificationSessionId;
    if (existing && await this.engine.sessionExists(existing, {
      projectId: task.projectId,
      signal: controller.signal,
      timeoutMs: task.stepTimeoutMs,
    })) {
      this.taskBySession.set(existing, task.id);
      return existing;
    }

    const pending = task.checkpoint.verificationSessionCreation;
    if (["started", "unknown"].includes(pending?.status)) {
      throw new RuntimeError("EXECUTION_OUTCOME_UNKNOWN", "上次验收会话创建结果不确定，不能自动重复创建", {
        status: 409,
        details: { executionKey: pending.executionKey },
      });
    }
    const generation = (pending?.generation ?? 0) + 1;
    const executionKey = this._executionKey(task, "verification-session", generation);
    this._mutate(task.id, (current) => {
      current.checkpoint.verificationSessionCreation = { executionKey, generation, status: "started", at: iso(this.now()) };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    let session;
    try {
      session = await this.engine.createSession({
        title: `Verify: ${task.title}`.slice(0, 200),
        model: task.model ?? this.defaultModel,
        agent: task.agent ?? LIAN_AGENT_NAME,
        projectId: task.projectId,
        signal: controller.signal,
        timeoutMs: task.stepTimeoutMs,
      });
      if (!session?.id) throw new EngineError("创建验收会话失败：引擎未返回 session id");
    } catch (error) {
      this._mutate(task.id, (current) => {
        current.checkpoint.verificationSessionCreation = {
          ...current.checkpoint.verificationSessionCreation,
          status: "unknown",
          error: errorRecord(error),
          updatedAt: iso(this.now()),
        };
        current.checkpoint = checkpointFromTask(current, { at: this.now() });
        return current;
      });
      if (controller.signal.aborted || error?.name === "AbortError") throw error;
      throw new RuntimeError("EXECUTION_OUTCOME_UNKNOWN", "验收会话创建结果不确定，不能自动重复创建", {
        status: 409,
        details: { executionKey, cause: errorRecord(error) },
      });
    }
    this.taskBySession.set(session.id, task.id);
    this._mutate(task.id, (current) => {
      current.checkpoint.verificationSessionId = session.id;
      current.checkpoint.verificationSessionCreation = {
        ...current.checkpoint.verificationSessionCreation,
        status: "succeeded",
        sessionId: session.id,
        updatedAt: iso(this.now()),
      };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    return session.id;
  }

  async _verifyOrReplan(task, controller) {
    const criteria = task.acceptanceCriteria ?? [];
    if (!criteria.length) {
      return this._mutate(task.id, (current) => transitionTask(current, "succeeded", { at: this.now() }), "task.succeeded");
    }

    const attempt = (task.checkpoint.verification?.attempt ?? 0) + 1;
    this._mutate(task.id, (current) => {
      current.budget.usage = this.budgetManager.reserveStep(current, this.now());
      current.checkpoint.verification = { status: "running", attempt, at: iso(this.now()) };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "task.verification.started");

    const results = task.plan.steps
      .filter((step) => step.status === "succeeded" || step.status === "skipped")
      .map((step) => `## ${step.id}: ${step.title}\n${typeof step.result === "string" ? step.result : JSON.stringify(step.result ?? "")}`)
      .join("\n\n");
    const excerpt = results.length > 120_000 ? `${results.slice(0, 120_000)}\n[results truncated]` : results;
    const prompt = [
      "Verify whether the autonomous task goal and acceptance criteria are satisfied.",
      "Return only JSON:",
      '{"passed":true|false,"issues":["..."],"evidence":["observed tool output"],"checks":[{"criterion":"exact acceptance criterion","passed":true,"evidence":"specific proof","toolCallIds":["call-id-from-this-verification"]}],"summary":"..."}',
      `Goal: ${task.goal}`,
      `Acceptance criteria:\n${criteria.map((item, index) => `${index + 1}. ${item}`).join("\n")}`,
      `Completed step results:\n${excerpt || "(none)"}`,
      "Use read-only tools to inspect relevant artifacts when possible. Be strict. passed=true only when every criterion has concrete evidence.",
    ].join("\n\n");
    const verificationSessionId = await this._ensureVerificationSession(task, controller);
    const beforeMessages = await this.engine.getSessionMessages(verificationSessionId, {
      projectId: task.projectId,
      signal: controller.signal,
      timeoutMs: task.stepTimeoutMs,
    });
    const beforeEvidence = sessionEvidenceKeys(beforeMessages);
    const result = await this._send(
      task,
      { id: "verification", attempts: 0, readOnly: true },
      prompt,
      controller,
      "verification",
      verificationSessionId,
      "You are an independent read-only verifier. Do not trust the executor's self-report; inspect evidence and fail closed when proof is missing.",
    );
    const messages = await this.engine.getSessionMessages(verificationSessionId, {
      projectId: task.projectId,
      signal: controller.signal,
      timeoutMs: task.stepTimeoutMs,
    });
    const toolEvidence = verificationToolEvidence(newVerificationMessages(messages, beforeEvidence));
    const verification = parseVerification(result?.text, criteria);
    const validToolIds = new Set(toolEvidence.map((item) => item.id).filter(Boolean));
    const invalidChecks = verification.checks.filter((check) => check.passed && (
      !check.toolCallIds.length || check.toolCallIds.some((id) => !validToolIds.has(id))
    ));
    if (verification.passed && (!toolEvidence.length || invalidChecks.length)) {
      verification.passed = false;
      verification.issues.push("验收证据没有绑定到本次验收新增的只读工具调用");
      verification.checks = verification.checks.map((check) => ({
        ...check,
        passed: check.passed && check.toolCallIds.length > 0 && check.toolCallIds.every((id) => validToolIds.has(id)),
      }));
    }
    verification.toolEvidence = toolEvidence;
    const verified = this._mutate(task.id, (current) => {
      current.checkpoint.verification = {
        ...verification,
        status: verification.passed ? "passed" : "failed",
        attempt,
        at: iso(this.now()),
      };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, verification.passed ? "task.verification.succeeded" : "task.verification.failed");

    if (verification.passed) {
      return this._mutate(task.id, (current) => transitionTask(current, "succeeded", { at: this.now() }), "task.succeeded");
    }
    if ((verified.checkpoint.replanCount ?? 0) >= (verified.maxReplans ?? 1)) {
      return this._failTask(task.id, new RuntimeError("ACCEPTANCE_FAILED", "任务未通过验收，且重规划次数已用尽", {
        status: 422,
        details: { issues: verification.issues, summary: verification.summary },
      }));
    }
    return this._replan(verified, verification, controller);
  }

  async _replan(task, verification, controller) {
    this._mutate(task.id, (current) => {
      current.budget.usage = this.budgetManager.reserveStep(current, this.now());
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    });
    const completed = task.plan.steps
      .filter((step) => step.status === "succeeded" || step.status === "skipped")
      .map((step) => ({ id: step.id, title: step.title, result: step.result }))
      .slice(-50);
    const prompt = [
      "Revise the autonomous task plan after acceptance failed.",
      "Return only JSON with corrective steps that still need to run:",
      '{"steps":[{"id":"new-unique-id","title":"...","instructions":"...","dependsOn":[],"retry":{"maxAttempts":1,"backoffMs":250}}]}',
      "Do not repeat already successful steps. New step ids must be unique and may depend on existing successful step ids.",
      `Goal: ${task.goal}`,
      `Acceptance criteria:\n${(task.acceptanceCriteria ?? []).map((item, index) => `${index + 1}. ${item}`).join("\n")}`,
      `Verification issues:\n${verification.issues.join("\n") || verification.summary}`,
      `Completed steps:\n${JSON.stringify(completed).slice(0, 80_000)}`,
    ].join("\n\n");
    const result = await this._send(
      task,
      { id: "replan", attempts: 0, readOnly: true },
      prompt,
      controller,
      "replan",
      task.checkpoint.verificationSessionId,
      "You are a read-only planner. Produce only corrective steps; do not execute tools or modify files.",
    );
    const combined = parsePlan(result?.text, task.plan.steps);
    const corrective = { ...combined, steps: combined.steps.slice(task.plan.steps.length) };
    return this._mutate(task.id, (current) => {
      current.plan = revisePlan(current.plan, [...current.plan.steps, ...corrective.steps], {
        reason: `acceptance failed: ${verification.summary || verification.issues.join("; ")}`,
        at: this.now(),
      });
      current.checkpoint.replanCount = (current.checkpoint.replanCount ?? 0) + 1;
      current.checkpoint.verification = {
        ...current.checkpoint.verification,
        status: "replanning",
        at: iso(this.now()),
      };
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "plan.revised");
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
        const verified = await this._verifyOrReplan(task, controller);
        if (verified.status !== "running") return verified;
        task = verified;
        continue;
      }
      const ready = readySteps(task);
      if (!ready.length) {
        return this._failTask(taskId, new RuntimeError("DEPENDENCY_FAILED", "没有可执行步骤，依赖未满足"));
      }
      task = await this._maybeSummarize(task, controller);
      if (task.status !== "running") return task;
      await this._executeBatch(task, this._selectBatch(ready, this._batchSlots()), controller);
    }
  }

  /** 每轮可用槽位数：本轮开始时上一批已全部收敛，槽位全空 */
  _batchSlots() {
    return normalizeStepConcurrency(this.stepConcurrency);
  }

  /**
   * 非只读步骤独占本轮：批次里只要出现一个非只读步骤，就只调度它，
   * 从调度层面保证「同一时刻至多一个 readOnly === false 的步骤在飞」。
   */
  _selectBatch(ready, slots) {
    const batch = ready.slice(0, slots);
    const exclusive = batch.find((step) => !canRepeatSideEffects(step));
    return exclusive ? [exclusive] : batch;
  }

  async _executeBatch(task, steps, controller) {
    if (!steps.length) return;
    if (steps.length === 1) {
      await this._executeStep(task, steps[0], controller);
      return;
    }
    const branch = this._branchController(controller);
    try {
      // Promise.allSettled 按入参顺序返回，结果按声明顺序归位，与完成顺序无关
      const settled = await Promise.allSettled(
        steps.map((step) => this._executeStep(task, step, branch.controller, branch.controller)),
      );
      const rejected = settled.find((item) => item.status === "rejected");
      if (rejected) throw rejected.reason;
    } finally {
      branch.release();
    }
  }

  /** 批次各步骤共用一条子 signal：既能被任务级 abort 带走，也能被批次内失败单独中止 */
  _branchController(controller) {
    const branch = new AbortController();
    const forward = () => branch.abort(controller.signal.reason);
    if (controller.signal.aborted) forward();
    else controller.signal.addEventListener("abort", forward, { once: true });
    return { controller: branch, release: () => controller.signal.removeEventListener("abort", forward) };
  }

  run(taskOrId, options = {}) {
    const task = typeof taskOrId === "string" ? this.store.get(taskOrId) : taskOrId;
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", "任务不存在", { status: 404 });
    if (this.runs.has(task.id)) {
      const active = this.runs.get(task.id);
      if (active.controller.signal.aborted) {
        return active.promise.catch(() => undefined).then(() => this._scheduleRun(task.id, options));
      }
      return active.promise;
    }
    if (!RUNNABLE_STATUSES.has(task.status)) return Promise.resolve(task);
    const controller = /** @type {AbortController & { confirmRecovery: boolean }} */ (new AbortController());
    controller.confirmRecovery = options.confirmRecovery ?? false;
    const run = { controller, promise: null, durationTimer: null };
    run.promise = Promise.resolve()
      .then(async () => {
        let current = this.store.get(task.id);
        if (!current.launchKey || !current.executionKey) {
          this._mutate(task.id, (item) => {
            item.launchKey = item.launchKey ?? `${item.id}:launch`;
            item.executionKey = item.executionKey ?? item.launchKey;
            return item;
          });
          current = this.store.get(task.id);
        }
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
        this.writeQueues.delete(task.id);
        const current = this.store.get(task.id);
        for (const sessionId of [current?.sessionId, current?.checkpoint?.verificationSessionId]) {
          if (sessionId && this.taskBySession.get(sessionId) === task.id) this.taskBySession.delete(sessionId);
        }
      });
    this.runs.set(task.id, run);
    return run.promise;
  }

  async pause(taskId) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (["succeeded", "failed", "cancelled", "paused"].includes(task.status)) return task;
    const step = this._interruptedStep(task);
    const requiresRecoveryConfirmation = Boolean(step && !canRepeatSideEffects(step));
    const paused = this._mutate(taskId, (current) => {
      const next = transitionTask(current, "paused", { at: this.now() });
      next.resumeStatus = task.status;
      next.budget.usage = this.budgetManager.pause(next, this.now());
      if (step) {
        const index = next.plan.steps.findIndex((item) => item.id === step.id);
        if (requiresRecoveryConfirmation) {
          if (next.plan.steps[index].status === "running") {
            next.plan.steps[index] = transitionStep(next.plan.steps[index], "waiting_permission");
          }
          next.checkpoint.recoveryConfirmation = {
            stepId: step.id,
            reason: "paused_interrupted_step",
            requestedAt: iso(this.now()),
          };
        } else {
          next.plan.steps[index] = transitionStep(next.plan.steps[index], "pending");
          next.plan.steps[index].attempts = Math.max(0, step.attempts - 1);
        }
        next.checkpoint.pauseInterrupted = true;
      }
      next.checkpoint.pendingStepId = step?.id ?? null;
      next.checkpoint = checkpointFromTask(next, { at: this.now() });
      return next;
    }, requiresRecoveryConfirmation ? "recovery.required" : "task.paused");
    if (this.runs.get(taskId)?.durationTimer) clearTimeout(this.runs.get(taskId).durationTimer);
    this.runs.get(taskId)?.controller.abort();
    await this._abortSessions(task);
    return paused;
  }

  _scheduleRun(taskId, options = {}) {
    return this.schedule ? this.schedule(taskId, options) : this.run(taskId, options);
  }

  async resume(taskId, { confirmRecovery = false } = {}) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (["waiting_permission", "paused"].includes(task.status) && task.checkpoint.recoveryConfirmation) {
      if (!confirmRecovery) throw new RecoveryConfirmationError(task.checkpoint.recoveryConfirmation.stepId);
      const resumed = this._mutate(taskId, (current) => {
        const stepId = current.checkpoint.recoveryConfirmation.stepId;
        const index = current.plan.steps.findIndex((item) => item.id === stepId);
        current.plan.steps[index] = transitionStep(current.plan.steps[index], "pending");
        if (current.status === "waiting_permission") {
          const queued = transitionTask(current, "queued", { at: this.now() });
          Object.assign(current, queued);
        }
        current.checkpoint.recoveryConfirmation = null;
        current.checkpoint.pendingStepId = null;
        current.checkpoint.pauseInterrupted = false;
        current.budget.usage = this.budgetManager.resume(current, this.now());
        current.status = "queued";
        delete current.resumeStatus;
        current.error = null;
        return current;
      });
      return this._scheduleRun(resumed.id, { confirmRecovery: true });
    }
    if (task.status !== "paused") return task;
    const resumed = this._mutate(taskId, (current) => {
      const next = transitionTask(current, current.resumeStatus ?? "running", { at: this.now() });
      next.budget.usage = this.budgetManager.resume(next, this.now());
      next.error = null;
      return next;
    }, "task.resumed");
    return this._scheduleRun(resumed.id);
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
    if (this.runs.get(taskId)?.durationTimer) clearTimeout(this.runs.get(taskId).durationTimer);
    this.runs.get(taskId)?.controller.abort();
    await this._abortSessions(task);
    return cancelled;
  }

  async replyPermission(taskId, permissionId, response) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (task.status !== "waiting_permission" || task.checkpoint.recoveryConfirmation) {
      throw new RuntimeError("NO_PENDING_PERMISSION", "任务没有待处理权限", { status: 409 });
    }
    if (!task.sessionId || !permissionId || !["once", "always", "reject"].includes(response)) {
      throw new RuntimeError("INVALID_PERMISSION", "权限参数无效", { status: 400 });
    }
    if (task.checkpoint.pendingPermission?.id && task.checkpoint.pendingPermission.id !== permissionId) {
      throw new RuntimeError("PERMISSION_MISMATCH", "回复的不是当前待处理权限", { status: 409 });
    }
    await this.engine.replyPermission(task.checkpoint.permissionSessionId ?? task.sessionId, permissionId, response, {
      projectId: task.projectId,
      taskPermission: true,
    });
    const { task: replied, changed } = this._completePermissionReply(taskId, permissionId);
    return !this.runs.has(taskId) && changed ? this._scheduleRun(taskId) : replied;
  }

  _compensationTarget(taskId, stepId) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (!["failed", "cancelled"].includes(task.status)) {
      throw new RuntimeError("COMPENSATION_NOT_READY", "任务结束后才能执行补偿", { status: 409 });
    }
    const effect = task.checkpoint.sideEffects.filter((item) => item.stepId === stepId).at(-1);
    const step = task.plan.steps.find((item) => item.id === stepId);
    const declaration = effect?.compensation ?? step?.compensation;
    const action = typeof declaration === "string" ? declaration : declaration?.action ?? declaration?.key;
    if (!effect || !action) {
      throw new RuntimeError("COMPENSATION_NOT_CONFIGURED", "该步骤没有可执行的补偿声明", { status: 409 });
    }
    return { task, effect, action };
  }

  _updateCompensation(taskId, effect, status, fields = {}) {
    return this._mutate(taskId, (current) => {
      const target = current.checkpoint.sideEffects.find((item) => item.executionKey === effect.executionKey);
      if (!target) throw new RuntimeError("COMPENSATION_OUTCOME_UNKNOWN", "补偿对应的执行记录不存在", { status: 409 });
      target.compensationStatus = status;
      const record = {
        stepId: target.stepId,
        executionKey: target.executionKey,
        action: typeof target.compensation === "string" ? target.compensation : target.compensation?.action ?? target.compensation?.key,
        status,
        at: iso(this.now()),
        ...clone(fields),
      };
      const index = current.checkpoint.compensationLog.findIndex((item) => item.executionKey === target.executionKey);
      if (index >= 0) current.checkpoint.compensationLog[index] = record;
      else current.checkpoint.compensationLog.push(record);
      if (status === "succeeded") target.status = "compensated";
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "compensation.updated", {}, { stepId: effect.stepId, executionKey: effect.executionKey, compensationStatus: status });
  }

  async executeCompensation(taskId, stepId) {
    const { task, effect, action } = this._compensationTarget(taskId, stepId);
    if (effect.compensationStatus === "succeeded") return task;
    if (effect.compensationStatus === "running") {
      throw new RuntimeError("COMPENSATION_OUTCOME_UNKNOWN", "补偿正在执行或执行结果不确定，不能自动重复执行", { status: 409 });
    }
    const executor = this.compensationExecutors.get(action);
    if (typeof executor !== "function") {
      throw new RuntimeError("COMPENSATION_NOT_EXECUTABLE", "补偿声明没有注册可执行器", {
        status: 409,
        details: { action, executionKey: effect.executionKey },
      });
    }
    const key = `${taskId}:${effect.executionKey}`;
    const existing = this.compensations.get(key);
    if (existing) return existing;
    const promise = Promise.resolve().then(async () => {
      this._updateCompensation(taskId, effect, "pending");
      this._updateCompensation(taskId, effect, "running");
      try {
        const result = await executor(clone(effect), clone(task));
        if (result === false || result?.ok === false || result?.status === "failed") {
          throw new RuntimeError("COMPENSATION_EXECUTOR_FAILED", result?.error?.message ?? result?.message ?? "补偿执行器返回失败");
        }
        return this._updateCompensation(taskId, effect, "succeeded");
      } catch (error) {
        this._updateCompensation(taskId, effect, "failed", { error: errorRecord(error) });
        throw new RuntimeError("COMPENSATION_FAILED", "补偿执行失败", {
          status: 409,
          details: { action, executionKey: effect.executionKey, cause: errorRecord(error) },
        });
      }
    }).finally(() => this.compensations.delete(key));
    this.compensations.set(key, promise);
    return promise;
  }

  recordCompensation(taskId, stepId, result) {
    const { effect } = this._compensationTarget(taskId, stepId);
    if (effect.compensationStatus === "running") {
      throw new RuntimeError("COMPENSATION_OUTCOME_UNKNOWN", "补偿正在执行或执行结果不确定", { status: 409 });
    }
    if (result?.executed !== true || result?.status !== "succeeded" || !result?.evidence) {
      throw new RuntimeError("COMPENSATION_NOT_EXECUTABLE", "缺少已执行补偿的成功证据", { status: 409 });
    }
    return this._updateCompensation(taskId, effect, "succeeded", clone(result));
  }

  checkpoint(taskId) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    return this._mutate(taskId, (current) => {
      current.checkpoint = checkpointFromTask(current, { at: this.now() });
      return current;
    }, "checkpoint.saved", { defer: true });
  }

  async close() {
    this.engine.off?.("event", this.onEngineEvent);
    this.engine.off?.("usage", this.onUsage);
    const runs = [...this.runs.entries()];
    for (const [, run] of runs) {
      if (run.durationTimer) clearTimeout(run.durationTimer);
      run.controller.abort();
    }
    await Promise.allSettled(runs.map(([, run]) => run.promise));
    for (const [taskId] of runs) {
      const current = this.store.get(taskId);
      if (!current || !ACTIVE_STATUSES.has(current.status)) continue;
      this._mutate(current.id, (task) => {
        if (!ACTIVE_STATUSES.has(task.status)) return task;
        const paused = transitionTask(task, "paused", { at: this.now() });
        paused.resumeStatus = "running";
        paused.checkpoint.pauseInterrupted = Boolean(this._interruptedStep(task));
        paused.budget.usage = this.budgetManager.pause(paused, this.now());
        paused.checkpoint = checkpointFromTask(paused, { at: this.now() });
        return paused;
      }, "task.paused");
    }
    this.removeAllListeners();
  }
}

module.exports = { TaskRunner, parsePlan, parseVerification };
