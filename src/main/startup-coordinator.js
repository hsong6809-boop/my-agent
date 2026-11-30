const crypto = require("crypto");

const DEFAULT_WATCHDOG_TIMEOUT_MS = 120_000;

const PHASE_DEFINITIONS = Object.freeze([
  { phase: "local.bootstrap", failurePolicy: "blocking" },
  { phase: "engine.start", failurePolicy: "blocking" },
  { phase: "engine.contract", failurePolicy: "blocking" },
  { phase: "services.native", failurePolicy: "blocking" },
  { phase: "engine.rebind", failurePolicy: "blocking" },
  { phase: "remote.optional", failurePolicy: "degradable", optional: true },
  { phase: "workspace.projects", failurePolicy: "blocking" },
  { phase: "workspace.catalog", failurePolicy: "partial" },
  { phase: "workspace.sessions", failurePolicy: "degradable" },
  { phase: "workspace.session", failurePolicy: "partial" },
  { phase: "ready", failurePolicy: "blocking" },
]);

const STARTUP_PHASES = Object.freeze(PHASE_DEFINITIONS.map(({ phase }) => phase));

/**
 * @typedef {{ code: string, message: string, retryable: boolean }} StartupErrorInfo
 * @typedef {{ phase: string, status: string, error: StartupErrorInfo | null }} PhaseSnapshot
 * @typedef {object} StartupSnapshot
 * @property {string | null} attemptId
 * @property {number} seq
 * @property {string | null} projectId
 * @property {string | null} phase
 * @property {string} status
 * @property {StartupErrorInfo | null} error
 * @property {number | null} startedAt
 * @property {number | null} deadlineAt
 * @property {PhaseSnapshot[]} phases
 * @typedef {{ type: "app.startup", properties: Omit<StartupSnapshot, "phases"> }} StartupEvent
 * @typedef {(context: { attemptId: string, projectId: string | null, phase: string, signal: AbortSignal }) => * | Promise<*>} PhaseHandler
 */

/**
 * @param {string} code
 * @param {string} message
 * @param {boolean} [retryable]
 * @returns {Error & StartupErrorInfo}
 */
function createError(code, message, retryable = true) {
  const error = /** @type {Error & StartupErrorInfo} */ (new Error(message));
  error.code = code;
  error.retryable = retryable;
  return error;
}

function normalizeError(error, fallbackCode, fallbackMessage) {
  const source = error instanceof Error ? error : error;
  const code = typeof source?.code === "string" && source.code ? source.code : fallbackCode;
  const message = typeof source?.message === "string" && source.message
    ? source.message
    : typeof source === "string" && source
      ? source
      : fallbackMessage;
  return {
    code,
    message,
    retryable: typeof source?.retryable === "boolean" ? source.retryable : true,
  };
}

function cloneError(error) {
  return error ? { ...error } : null;
}

function clonePhases(phases) {
  return phases.map((phase) => ({ ...phase, error: cloneError(phase.error) }));
}

function cloneSnapshot(snapshot) {
  return { ...snapshot, error: cloneError(snapshot.error), phases: clonePhases(snapshot.phases) };
}

function idleSnapshot(projectId) {
  return {
    attemptId: null,
    seq: 0,
    projectId,
    phase: null,
    status: "idle",
    error: null,
    startedAt: null,
    deadlineAt: null,
    phases: PHASE_DEFINITIONS.map(({ phase }) => ({ phase, status: "pending", error: null })),
  };
}

function normalizePhaseResult(definition, result) {
  if (result == null) return { status: "succeeded", error: null };
  if (typeof result !== "object") {
    throw createError("STARTUP_PHASE_INVALID_RESULT", `${definition.phase} 返回了无效结果`, false);
  }

  const status = result.status ?? "succeeded";
  if (status === "succeeded") return { status, error: null };
  if (status === "skipped") {
    if (!definition.optional) {
      throw createError("STARTUP_PHASE_NOT_OPTIONAL", `${definition.phase} 不是可选阶段`, false);
    }
    return { status, error: null };
  }
  if (status === "degraded") {
    if (definition.failurePolicy === "blocking") {
      throw createError("STARTUP_DEGRADATION_NOT_ALLOWED", `${definition.phase} 不允许降级`, false);
    }
    return {
      status,
      error: normalizeError(result.error, "STARTUP_PHASE_DEGRADED", `${definition.phase} 已降级`),
    };
  }
  if (status === "failed") {
    const error = normalizeError(result.error, "STARTUP_PHASE_FAILED", `${definition.phase} 失败`);
    throw createError(error.code, error.message, error.retryable);
  }
  throw createError("STARTUP_PHASE_INVALID_RESULT", `${definition.phase} 返回了未知状态 ${String(status)}`, false);
}

class StartupCoordinator {
  /**
   * @param {{
   *   phaseHandlers?: Record<string, PhaseHandler>,
   *   onEvent?: (event: StartupEvent) => void,
   *   projectId?: string | null,
   *   watchdogTimeoutMs?: number,
   *   createAttemptId?: () => string,
   *   now?: () => number,
   *   setTimer?: (callback: () => void, delayMs: number) => *,
   *   clearTimer?: (timer: *) => void,
   * }} options
   */
  constructor({
    phaseHandlers,
    onEvent = () => {},
    projectId = null,
    watchdogTimeoutMs = DEFAULT_WATCHDOG_TIMEOUT_MS,
    createAttemptId = () => crypto.randomUUID(),
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {}) {
    if (!phaseHandlers || typeof phaseHandlers !== "object") {
      throw new TypeError("phaseHandlers 必须是阶段 handler 映射");
    }
    if (!Number.isFinite(watchdogTimeoutMs) || watchdogTimeoutMs <= 0) {
      throw new TypeError("watchdogTimeoutMs 必须是正数");
    }

    this.phaseHandlers = { ...phaseHandlers };
    for (const definition of PHASE_DEFINITIONS) {
      const handler = this.phaseHandlers[definition.phase];
      if (definition.optional && handler === undefined) {
        this.phaseHandlers[definition.phase] = () => ({ status: "skipped" });
      } else if (typeof handler !== "function") {
        throw new TypeError(`缺少阶段 handler: ${definition.phase}`);
      }
    }

    this.onEvent = onEvent;
    this.projectId = projectId ?? null;
    this.watchdogTimeoutMs = watchdogTimeoutMs;
    this.createAttemptId = createAttemptId;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.attemptCount = 0;
    this.current = null;
    this.snapshot = idleSnapshot(this.projectId);
  }

  start(projectId = this.projectId) {
    return this.#begin(projectId, null, null);
  }

  retry(projectId = this.projectId) {
    const attempt = this.current;
    const canResume = attempt?.status === "failed"
      && attempt.projectId === (projectId ?? null)
      && Number.isInteger(attempt.failedPhaseIndex);
    return this.#begin(
      projectId,
      canResume ? attempt.failedPhaseIndex : null,
      canResume ? attempt.phases : null,
    );
  }

  getSnapshot() {
    return cloneSnapshot(this.snapshot);
  }

  #isCurrent(attempt) {
    return this.current === attempt && !attempt.settled;
  }

  #begin(projectId, resumeFrom, previousPhases) {
    const targetProjectId = projectId ?? null;
    if (this.current && !this.current.settled && this.current.projectId === targetProjectId) {
      return this.current.promise;
    }

    this.#retireCurrent();
    const startedAt = this.now();
    const phases = PHASE_DEFINITIONS.map(({ phase }) => ({ phase, status: "pending", error: null }));
    if (resumeFrom !== null && previousPhases) {
      for (let index = 0; index < resumeFrom; index += 1) {
        phases[index] = { ...previousPhases[index], error: cloneError(previousPhases[index].error) };
      }
    }

    /** @type {(value: unknown) => void} */
    let resolve;
    /** @type {(reason?: *) => void} */
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    promise.catch(() => {});

    const attempt = {
      id: this.createAttemptId(),
      projectId: targetProjectId,
      promise,
      resolve,
      reject,
      phases,
      seq: 0,
      startedAt,
      deadlineAt: startedAt + this.watchdogTimeoutMs,
      phaseIndex: resumeFrom ?? 0,
      failedPhaseIndex: null,
      status: "running",
      settled: false,
      controller: new AbortController(),
      timer: null,
    };

    this.attemptCount += 1;
    this.projectId = targetProjectId;
    this.current = attempt;
    this.snapshot = {
      attemptId: attempt.id,
      seq: 0,
      projectId: attempt.projectId,
      phase: null,
      status: "pending",
      error: null,
      startedAt,
      deadlineAt: attempt.deadlineAt,
      phases: clonePhases(phases),
    };
    attempt.timer = this.setTimer(() => this.#watchdog(attempt), this.watchdogTimeoutMs);
    void this.#run(attempt);
    return promise;
  }

  #retireCurrent() {
    const attempt = this.current;
    if (!attempt || attempt.settled) return;
    this.#clearWatchdog(attempt);
    attempt.settled = true;
    attempt.controller.abort();
    attempt.reject(createError("STARTUP_ATTEMPT_SUPERSEDED", "启动 attempt 已被新 attempt 替代", false));
  }

  #clearWatchdog(attempt) {
    if (attempt.timer !== null) this.clearTimer(attempt.timer);
    attempt.timer = null;
  }

  #watchdog(attempt) {
    if (!this.#isCurrent(attempt)) return;
    this.#fail(
      attempt,
      attempt.phaseIndex,
      createError(
        "STARTUP_WATCHDOG_TIMEOUT",
        `启动阶段 ${PHASE_DEFINITIONS[attempt.phaseIndex].phase} 超过 ${this.watchdogTimeoutMs}ms`,
      ),
    );
  }

  async #run(attempt) {
    for (let index = attempt.phaseIndex; index < PHASE_DEFINITIONS.length; index += 1) {
      if (!this.#isCurrent(attempt)) return;
      const definition = PHASE_DEFINITIONS[index];
      attempt.phaseIndex = index;
      this.#setPhase(attempt, index, "running", null);
      if (!this.#isCurrent(attempt)) return;

      let result;
      try {
        result = await Promise.resolve().then(() => this.phaseHandlers[definition.phase]({
          attemptId: attempt.id,
          projectId: attempt.projectId,
          phase: definition.phase,
          signal: attempt.controller.signal,
        }));
      } catch (error) {
        if (!this.#isCurrent(attempt)) return;
        if (definition.failurePolicy === "degradable") {
          this.#setPhase(attempt, index, "degraded", normalizeError(error, "STARTUP_PHASE_FAILED", `${definition.phase} 失败`));
          continue;
        }
        this.#fail(attempt, index, error);
        return;
      }

      if (!this.#isCurrent(attempt)) return;
      let outcome;
      try {
        outcome = normalizePhaseResult(definition, result);
      } catch (error) {
        this.#fail(attempt, index, error);
        return;
      }
      this.#setPhase(attempt, index, outcome.status, outcome.error, index === PHASE_DEFINITIONS.length - 1);
    }
  }

  #setPhase(attempt, index, status, error, terminal = false) {
    if (terminal) {
      this.#clearWatchdog(attempt);
      attempt.status = "succeeded";
      attempt.settled = true;
    }
    attempt.phases[index] = { phase: PHASE_DEFINITIONS[index].phase, status, error: cloneError(error) };
    const snapshot = {
      attemptId: attempt.id,
      seq: ++attempt.seq,
      projectId: attempt.projectId,
      phase: PHASE_DEFINITIONS[index].phase,
      status,
      error: cloneError(error),
      startedAt: attempt.startedAt,
      deadlineAt: attempt.deadlineAt,
      phases: clonePhases(attempt.phases),
    };
    this.snapshot = snapshot;
    this.#emit(snapshot);
    if (terminal) attempt.resolve(cloneSnapshot(snapshot));
  }

  #fail(attempt, index, error) {
    if (!this.#isCurrent(attempt)) return;
    const normalized = normalizeError(error, "STARTUP_PHASE_FAILED", `${PHASE_DEFINITIONS[index].phase} 失败`);
    this.#clearWatchdog(attempt);
    attempt.controller.abort();
    attempt.status = "failed";
    attempt.failedPhaseIndex = index;
    attempt.settled = true;
    this.#setPhase(attempt, index, "failed", normalized);
    attempt.reject(createError(normalized.code, normalized.message, normalized.retryable));
  }

  #emit(snapshot) {
    const { attemptId, seq, projectId, phase, status, error, startedAt, deadlineAt } = snapshot;
    try {
      this.onEvent({
        type: "app.startup",
        properties: { attemptId, seq, projectId, phase, status, error: cloneError(error), startedAt, deadlineAt },
      });
    } catch {
      // 事件观察者失败不能改变启动结果。
    }
  }
}

module.exports = {
  StartupCoordinator,
  STARTUP_PHASES,
  DEFAULT_WATCHDOG_TIMEOUT_MS,
};
