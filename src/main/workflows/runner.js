const Ajv = require("ajv").default;
const {
  WorkflowError,
  clone,
  iso,
  hashJson,
  buildNodeInputSnapshot,
  readyWorkflowNodes,
  transitionWorkflowRun,
  transitionWorkflowNode,
  normalizeUsage,
} = require("./models");

const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const SUCCESS_TASK_STATUSES = new Set(["succeeded", "completed", "success"]);
const FAILED_TASK_STATUSES = new Set(["failed", "error", "cancelled", "canceled"]);
const QUIET_LOGGER = { debug() {}, info() {}, warn() {}, error() {} };

function errorInfo(error) {
  if (error instanceof Error) {
    const value = /** @type {Error & { code?: string, status?: number }} */ (error);
    return { code: value.code ?? "WORKFLOW_NODE_FAILED", message: value.message, status: value.status ?? 500 };
  }
  return { code: "WORKFLOW_NODE_FAILED", message: String(error ?? "工作流节点失败"), status: 500 };
}

function launcherResult(value) {
  const data = value?.data ?? value;
  const taskId = typeof value === "string" ? value : data?.taskId ?? data?.id;
  if (typeof taskId !== "string" || !taskId) {
    throw new WorkflowError("WORKFLOW_LAUNCH_INVALID", "launcher 必须返回 taskId", { status: 502 });
  }
  return { taskId, sessionId: data?.sessionId ?? null, subagentId: data?.subagentId ?? null };
}

function queryResult(value) {
  return value?.data ?? value ?? {};
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WorkflowError("WORKFLOW_CANCELLED", "工作流已取消", { status: 499 }));
      return;
    }
    const timer = setTimeout(finish, Math.max(1, ms));
    timer.unref?.();
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(new WorkflowError("WORKFLOW_CANCELLED", "工作流已取消", { status: 499 }));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withDeadline(promise, timeoutMs, signal) {
  if (timeoutMs <= 0) {
    // 即使不等待也挂 handler，避免入参 promise 之后 reject 变成 unhandled rejection
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(new WorkflowError("WORKFLOW_DEADLINE_EXCEEDED", "工作流节点已超时", { status: 408 }));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new WorkflowError("WORKFLOW_DEADLINE_EXCEEDED", "工作流节点已超时", { status: 408 })), timeoutMs);
    timer.unref?.();
    function finish(error, value) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value);
    }
    function onAbort() {
      finish(new WorkflowError("WORKFLOW_CANCELLED", "工作流已取消", { status: 499 }));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then((value) => finish(null, value), finish);
  });
}

class WorkflowRunner {
  /**
   * @param {{ store: *, launcher: (request: *, context: *) => Promise<*> | *, queryTask: (taskId: string, context: *) => Promise<*> | *, cancel: (taskId: string, context: *) => Promise<*> | *, logger?: *, now?: () => number, pollIntervalMs?: number }} [options]
   */
  constructor(options) {
    const { store, launcher, queryTask, cancel, logger = QUIET_LOGGER, now = Date.now, pollIntervalMs = 25 } = options ?? {};
    if (!store || typeof store.createRun !== "function" || typeof store.updateRun !== "function") {
      throw new WorkflowError("WORKFLOW_RUNNER_CONFIG_INVALID", "WorkflowRunner 需要有效 store", { status: 400 });
    }
    for (const [name, value] of Object.entries({ launcher, queryTask, cancel })) {
      if (typeof value !== "function") throw new WorkflowError("WORKFLOW_RUNNER_CONFIG_INVALID", `${name} 必须是函数`, { status: 400 });
    }
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) {
      throw new WorkflowError("WORKFLOW_RUNNER_CONFIG_INVALID", "pollIntervalMs 必须是正整数", { status: 400 });
    }
    this.store = store;
    this.launcher = launcher;
    this.queryTask = queryTask;
    this.cancel = cancel;
    this.logger = logger;
    this.now = now;
    this.pollIntervalMs = pollIntervalMs;
    this.drives = new Map();
    this.active = new Map();
    this.entries = new Map();
    this.cancelledRuns = new Set();
    this.stoppingRuns = new Set();
  }

  createRun(definitionId, input = {}) {
    return this.store.createRun({ ...clone(input), definitionId });
  }

  start(runId) {
    this.cancelledRuns.delete(runId);
    this.stoppingRuns.delete(runId);
    return this._drive(runId);
  }

  resume(runId) {
    this.cancelledRuns.delete(runId);
    this.stoppingRuns.delete(runId);
    return this._drive(runId);
  }

  getRun(runId) {
    return this.store.getRun(runId);
  }

  _drive(runId) {
    const existing = this.drives.get(runId);
    if (existing) return existing;
    const drive = this._runLoop(runId).finally(() => {
      this.active.delete(runId);
      this.entries.delete(runId);
      this.drives.delete(runId);
      // run 已结束，取消/停止标记不再需要，避免集合随运行次数增长
      this.cancelledRuns.delete(runId);
      this.stoppingRuns.delete(runId);
    });
    this.drives.set(runId, drive);
    return drive;
  }

  async _runLoop(runId) {
    let run = this._requireRun(runId);
    if (TERMINAL_RUN_STATUSES.has(run.status) || run.status === "needs_confirmation") return run;
    // 人工重试由 AppServices.retryWorkflowRun 先把 run 置为 recovering（failed 是终态，不能再改）
    if (run.status === "queued" || run.status === "recovering") {
      run = this.store.transitionRun(runId, "running", {
        expectedStatus: run.status,
        eventType: "workflow.run.running",
        eventPayload: { recovered: run.status === "recovering" },
      });
    }
    const tasks = new Map();
    const entries = new Map();
    this.active.set(runId, tasks);
    this.entries.set(runId, entries);

    while (true) {
      run = this._requireRun(runId);
      if (TERMINAL_RUN_STATUSES.has(run.status) || this.cancelledRuns.has(runId)) break;
      if (this._deadlineReached(run)) {
        await this._finishRun(runId, "failed", { code: "WORKFLOW_DEADLINE_EXCEEDED", message: "工作流已超过 deadline" });
        break;
      }

      for (const node of run.nodes) {
        if (tasks.size >= run.budget.maxParallel) break;
        if (!node.childTaskId || tasks.has(node.nodeId)) continue;
        if (!["queued", "running", "waiting_permission"].includes(node.status)) continue;
        this._schedule(runId, node.nodeId, tasks, entries);
      }
      for (const node of run.nodes) {
        if (node.launchKey && !node.childTaskId && ["queued", "running", "retrying"].includes(node.status)) {
          // 本进程正在启动的节点存在 launchKey 已持久化但 taskId 未写回的正常窗口，不算状态不明。
          if (entries.has(node.nodeId)) continue;
          await this._markNeedsConfirmation(runId, node.nodeId);
          return this._requireRun(runId);
        }
      }

      for (const definition of readyWorkflowNodes(run, this.now())) {
        if (tasks.size >= run.budget.maxParallel) break;
        if (!tasks.has(definition.id)) this._schedule(runId, definition.id, tasks, entries);
      }
      if (tasks.size) {
        await Promise.race(tasks.values());
        continue;
      }

      const retryAt = run.nodes
        .filter((node) => node.status === "retrying" && node.nextRetryAt)
        .map((node) => Date.parse(node.nextRetryAt))
        .filter(Number.isFinite)
        .sort((left, right) => left - right)[0];
      if (retryAt !== undefined && retryAt > this.now()) {
        await wait(Math.min(retryAt - this.now(), 100));
        continue;
      }

      run = this._requireRun(runId);
      if (run.nodes.every((node) => node.status === "succeeded")) {
        await this._finishRun(runId, "succeeded");
      } else {
        await this._finishRun(runId, "failed", {
          code: "WORKFLOW_BLOCKED",
          message: "工作流存在失败或无法继续的节点",
        });
      }
      break;
    }
    return this._requireRun(runId);
  }

  _requireRun(runId) {
    const run = this.store.getRun(runId);
    if (!run) throw new WorkflowError("WORKFLOW_RUN_NOT_FOUND", `工作流运行不存在: ${runId}`, { status: 404 });
    return run;
  }

  _schedule(runId, nodeId, tasks, entries) {
    const controller = new AbortController();
    const entry = { controller, taskId: null, promise: null };
    entry.promise = this._executeNode(runId, nodeId, controller, entry)
      .catch((error) => this._handleUnexpectedError(runId, nodeId, error, entry.taskId))
      .finally(() => {
        if (tasks.get(nodeId) === entry.promise) tasks.delete(nodeId);
        if (entries.get(nodeId) === entry) entries.delete(nodeId);
      });
    tasks.set(nodeId, entry.promise);
    entries.set(nodeId, entry);
  }

  async _handleUnexpectedError(runId, nodeId, error, taskId) {
    if (this.cancelledRuns.has(runId) || this.stoppingRuns.has(runId)) return;
    if (taskId) await this._cancelTask(taskId, { runId, nodeId });
    await this._failNode(runId, nodeId, error, { launched: Boolean(taskId) });
  }

  async _executeNode(runId, nodeId, controller, entry) {
    let run = this._requireRun(runId);
    let node = run.nodes.find((item) => item.nodeId === nodeId);
    const definition = run.definitionSnapshot.nodes.find((item) => item.id === nodeId);
    if (!node || !definition) throw new WorkflowError("WORKFLOW_NODE_NOT_FOUND", `工作流节点不存在: ${nodeId}`, { status: 404 });

    if (!node.childTaskId) {
      const prepared = this._prepareLaunch(runId, nodeId);
      run = prepared.run;
      node = prepared.node;
      const deadline = this._nodeDeadline(run, definition);
      const request = {
        runId,
        projectId: run.projectId,
        definitionId: run.definitionId,
        nodeId,
        attempt: node.attempt,
        launchKey: node.launchKey,
        idempotencyKey: definition.idempotencyKey,
        input: clone(node.inputSnapshot),
        inputHash: node.inputHash,
        deadlineAt: iso(deadline),
        budget: clone(node.budget ?? definition.budget),
      };
      const context = { runId, nodeId, attempt: node.attempt, launchKey: node.launchKey, signal: controller.signal };
      const launchPromise = Promise.resolve().then(() => this.launcher(request, context));
      // 取消/收尾可能发生在 launch 窗口内：此时 createTask 已产生副作用但 taskId 尚未写回，
      // 必须对晚到的 launch 结果补一次取消，否则子任务会继续执行。
      launchPromise.then((value) => {
        if (!controller.signal.aborted && !this.cancelledRuns.has(runId) && !this.stoppingRuns.has(runId)) return;
        try {
          const late = launcherResult(value);
          return this._cancelTask(late.taskId, { runId, nodeId });
        } catch {
          return undefined;
        }
      }).catch(() => {});
      let launched;
      try {
        launched = launcherResult(await withDeadline(launchPromise, deadline - this.now(), controller.signal));
      } catch (error) {
        await this._failNode(runId, nodeId, error, { launched: false });
        return;
      }
      entry.taskId = launched.taskId;
      // launcher 是真实异步边界，其他节点的事件写可能已推进 eventSeq；写回前必须重读。
      const latestAfterLaunch = this._requireRun(runId);
      run = this.store.updateRun(runId, (current) => {
        const currentNode = current.nodes.find((item) => item.nodeId === nodeId);
        const running = transitionWorkflowNode(currentNode, "running");
        running.childTaskId = launched.taskId;
        running.childSessionId = launched.sessionId;
        running.subagentId = launched.subagentId;
        return { ...current, nodes: current.nodes.map((item) => item.nodeId === nodeId ? running : item) };
      }, {
        expectedEventSeq: latestAfterLaunch.eventSeq,
        eventType: "workflow.node.launched",
        eventPayload: { nodeId, taskId: launched.taskId, attempt: node.attempt, launchKey: node.launchKey },
      });
    } else {
      entry.taskId = node.childTaskId;
      run = this.store.updateRun(runId, (current) => {
        const currentNode = current.nodes.find((item) => item.nodeId === nodeId);
        const running = currentNode.status === "queued" || currentNode.status === "waiting_permission"
          ? transitionWorkflowNode(currentNode, "running")
          : currentNode;
        return { ...current, nodes: current.nodes.map((item) => item.nodeId === nodeId ? running : item) };
      }, {
        expectedEventSeq: run.eventSeq,
        eventType: "workflow.node.recovered",
        eventPayload: { nodeId, taskId: node.childTaskId, attempt: node.attempt },
      });
    }

    while (true) {
      if (controller.signal.aborted || this.cancelledRuns.has(runId) || this.stoppingRuns.has(runId)) return;
      run = this._requireRun(runId);
      node = run.nodes.find((item) => item.nodeId === nodeId);
      const deadline = this._nodeDeadline(run, definition);
      if (deadline <= this.now()) {
        await this._cancelTask(entry.taskId, { runId, nodeId });
        await this._failNode(runId, nodeId, new WorkflowError("WORKFLOW_NODE_TIMEOUT", `节点 ${nodeId} 已超时`, { status: 408 }), { launched: true });
        return;
      }
      let result;
      try {
        const value = await withDeadline(this.queryTask(entry.taskId, {
          runId,
          nodeId,
          attempt: node.attempt,
          signal: controller.signal,
        }), deadline - this.now(), controller.signal);
        result = queryResult(value);
      } catch (error) {
        await this._cancelTask(entry.taskId, { runId, nodeId });
        await this._failNode(runId, nodeId, error, { launched: true });
        return;
      }
      const status = String(result.status ?? (result.ok === true ? "succeeded" : "running")).toLowerCase();
      if (SUCCESS_TASK_STATUSES.has(status)) {
        await this._succeedNode(runId, nodeId, result);
        return;
      }
      if (FAILED_TASK_STATUSES.has(status) || result.ok === false) {
        const error = result.error instanceof Error
          ? result.error
          : new WorkflowError(String(result.error?.code ?? "WORKFLOW_TASK_FAILED"), String(result.error?.message ?? result.message ?? "子任务失败"), {
            status: result.error?.status ?? 500,
            retryable: result.error?.retryable,
          });
        await this._failNode(runId, nodeId, error, { launched: true, usage: result.usage });
        return;
      }
      await wait(Math.min(this.pollIntervalMs, Math.max(1, deadline - this.now())), controller.signal);
    }
  }

  _prepareLaunch(runId, nodeId) {
    const run = this._requireRun(runId);
    const definition = run.definitionSnapshot.nodes.find((item) => item.id === nodeId);
    const node = run.nodes.find((item) => item.nodeId === nodeId);
    const snapshot = buildNodeInputSnapshot(run, definition);
    const amounts = this._reservationAmounts(run, definition);
    const attempt = node.attempt + 1;
    const launchKey = `${run.id}:${nodeId}:${attempt}`;
    const updated = this.store.updateRun(runId, (current) => {
      const currentNode = current.nodes.find((item) => item.nodeId === nodeId);
      const queued = transitionWorkflowNode(currentNode, "queued", { expectedStatus: currentNode.status });
      queued.attempt = attempt;
      queued.launchKey = launchKey;
      queued.inputSnapshot = clone(snapshot.snapshot);
      queued.inputHash = snapshot.hash;
      queued.startedAt = iso(this.now());
      queued.finishedAt = null;
      queued.childTaskId = null;
      queued.childSessionId = null;
      queued.subagentId = null;
      queued.error = null;
      return {
        ...current,
        nodes: current.nodes.map((item) => item.nodeId === nodeId ? queued : item),
        reservations: [...current.reservations, {
          nodeId,
          attempt,
          launchKey,
          maxSteps: amounts.maxSteps,
          maxTokens: amounts.maxTokens,
          maxCostUsd: amounts.maxCostUsd,
          status: "reserved",
        }],
      };
    }, {
      expectedEventSeq: run.eventSeq,
      eventType: "workflow.node.queued",
      eventPayload: { nodeId, attempt, launchKey, inputHash: snapshot.hash },
    });
    return { run: updated, node: updated.nodes.find((item) => item.nodeId === nodeId) };
  }

  _availableBudget(run) {
    const reserved = run.reservations.filter((item) => item.status === "reserved").reduce((total, item) => ({
      steps: total.steps + item.maxSteps,
      tokens: total.tokens + item.maxTokens,
      costUsd: total.costUsd + item.maxCostUsd,
    }), { steps: 0, tokens: 0, costUsd: 0 });
    return {
      steps: run.budget.maxSteps - run.usage.steps - reserved.steps,
      tokens: run.budget.maxTokens - run.usage.totalTokens - reserved.tokens,
      costUsd: run.budget.maxCostUsd - run.usage.costUsd - reserved.costUsd,
    };
  }

  _reservationAmounts(run, definition) {
    const available = this._availableBudget(run);
    const amounts = {
      maxSteps: Math.min(definition.budget.maxSteps ?? available.steps, available.steps),
      maxTokens: Math.min(definition.budget.maxTokens ?? available.tokens, available.tokens),
      maxCostUsd: Math.min(definition.budget.maxCostUsd ?? available.costUsd, available.costUsd),
    };
    if (amounts.maxSteps < 1 || amounts.maxTokens < 0 || amounts.maxCostUsd < 0) {
      throw new WorkflowError("WORKFLOW_BUDGET_EXCEEDED", "工作流预算不足，无法启动节点", { status: 429, retryable: false });
    }
    return amounts;
  }

  _nodeDeadline(run, definition) {
    return Math.min(Date.parse(run.deadlineAt), this.now() + definition.timeoutMs);
  }

  _deadlineReached(run) {
    return Date.parse(run.deadlineAt) <= this.now();
  }

  _settle(run, node, reservation, usage, launched) {
    const actual = normalizeUsage(usage, launched ? 1 : 0);
    run.usage = normalizeUsage({
      steps: run.usage.steps + actual.steps,
      inputTokens: run.usage.inputTokens + actual.inputTokens,
      outputTokens: run.usage.outputTokens + actual.outputTokens,
      totalTokens: run.usage.totalTokens + actual.totalTokens,
      costUsd: run.usage.costUsd + actual.costUsd,
      elapsedMs: run.usage.elapsedMs + actual.elapsedMs,
      costKnown: run.usage.costKnown || actual.costKnown,
    });
    node.usage = actual;
    if (reservation) {
      reservation.status = launched ? "settled" : "released";
      reservation.actualSteps = actual.steps;
      reservation.actualTokens = actual.totalTokens;
      reservation.actualCostUsd = actual.costUsd;
      reservation.releasedSteps = Math.max(0, reservation.maxSteps - actual.steps);
      reservation.releasedTokens = Math.max(0, reservation.maxTokens - actual.totalTokens);
      reservation.releasedCostUsd = Math.max(0, reservation.maxCostUsd - actual.costUsd);
      reservation.settledAt = iso(this.now());
    }
  }

  async _succeedNode(runId, nodeId, result) {
    const run = this._requireRun(runId);
    const definition = run.definitionSnapshot.nodes.find((item) => item.id === nodeId);
    const rawResult = clone(result.rawResult ?? result.output ?? result);
    let output = null;
    let validation = { validated: false };
    if (definition.outputSchema !== undefined) {
      const ajv = new Ajv({ allErrors: true, strict: true, validateSchema: true });
      const validate = ajv.compile(definition.outputSchema);
      if (!validate(rawResult)) {
        await this._failNode(runId, nodeId, new WorkflowError("WORKFLOW_OUTPUT_INVALID", `节点 ${nodeId} 输出校验失败`, {
          status: 422,
          retryable: false,
          details: { errors: validate.errors },
        }), { launched: true, usage: result.usage });
        return;
      }
      output = clone(rawResult);
      validation = { validated: true, valid: true, errors: [] };
    }
    this.store.updateRun(runId, (current) => {
      const node = current.nodes.find((item) => item.nodeId === nodeId);
      const reservation = current.reservations.find((item) => item.nodeId === nodeId && item.attempt === node.attempt && item.status === "reserved");
      this._settle(current, node, reservation, result.usage, true);
      const succeeded = transitionWorkflowNode(node, "succeeded");
      succeeded.rawResult = rawResult;
      succeeded.output = output;
      succeeded.resultHash = hashJson(rawResult);
      succeeded.validation = validation;
      return { ...current, nodes: current.nodes.map((item) => item.nodeId === nodeId ? succeeded : item) };
    }, {
      expectedEventSeq: run.eventSeq,
      eventType: "workflow.node.succeeded",
      eventPayload: { nodeId, attempt: run.nodes.find((item) => item.nodeId === nodeId).attempt, resultHash: hashJson(rawResult) },
    });
  }

  /** @param {string} runId @param {string} nodeId @param {*} error @param {{ launched?: boolean, usage?: * }} [options] */
  async _failNode(runId, nodeId, error, { launched, usage } = {}) {
    if (this.cancelledRuns.has(runId) || this.stoppingRuns.has(runId)) return;
    const run = this._requireRun(runId);
    const node = run.nodes.find((item) => item.nodeId === nodeId);
    const definition = run.definitionSnapshot.nodes.find((item) => item.id === nodeId);
    const info = errorInfo(error);
    const retryable = error?.retryable !== false
      && !["WORKFLOW_OUTPUT_INVALID", "WORKFLOW_BUDGET_EXCEEDED", "INPUT_PATH_NOT_FOUND", "WORKFLOW_INPUT_TOO_LARGE"].includes(info.code);
    const retry = retryable && node.attempt < definition.retry.maxAttempts;
    const updated = this.store.updateRun(runId, (current) => {
      const currentNode = current.nodes.find((item) => item.nodeId === nodeId);
      const reservation = current.reservations.find((item) => item.nodeId === nodeId && item.attempt === currentNode.attempt && item.status === "reserved");
      this._settle(current, currentNode, reservation, usage, launched);
      const failed = transitionWorkflowNode(currentNode, "failed");
      failed.error = info;
      let nextNode = failed;
      if (retry) {
        const retrying = transitionWorkflowNode(failed, "retrying");
        const backoff = Math.min(definition.retry.maxBackoffMs, definition.retry.backoffMs * 2 ** Math.max(0, node.attempt - 1));
        retrying.nextRetryAt = iso(this.now() + backoff);
        retrying.childTaskId = null;
        retrying.childSessionId = null;
        retrying.subagentId = null;
        retrying.launchKey = null;
        retrying.finishedAt = null;
        nextNode = retrying;
      }
      return {
        ...current,
        error: retry ? current.error : info,
        nodes: current.nodes.map((item) => item.nodeId === nodeId ? nextNode : item),
      };
    }, {
      expectedEventSeq: run.eventSeq,
      eventType: retry ? "workflow.node.retrying" : "workflow.node.failed",
      eventPayload: { nodeId, attempt: node.attempt, error: info, retry },
    });
    if (!retry && run.definitionSnapshot.failFast) {
      await this._finishRun(runId, "failed", info);
    }
    return updated;
  }

  async _cancelTask(taskId, context) {
    if (!taskId) return;
    try {
      await this.cancel(taskId, context);
    } catch (error) {
      this.logger.warn("workflow child cancel failed", { ...context, error: errorInfo(error) });
    }
  }

  async _cancelEntries(runId) {
    const entries = this.entries.get(runId);
    if (!entries) return;
    const list = [...new Set(entries.values())];
    for (const entry of list) entry.controller.abort();
    await Promise.all(list.filter((entry) => entry.taskId).map((entry) => this._cancelTask(entry.taskId, { runId })));
  }

  async _finishRun(runId, status, error = null) {
    for (let attempt = 0; ; attempt += 1) {
      const run = this._requireRun(runId);
      if (TERMINAL_RUN_STATUSES.has(run.status)) return run;
      this.stoppingRuns.add(runId);
      await this._cancelEntries(runId);
      try {
        // _cancelEntries 期间并发节点事件写可能推进 eventSeq，收尾必须重读 CAS 直到获胜。
        const updated = this.store.updateRun(runId, (current) => {
          let next = transitionWorkflowRun(current, status);
          next.error = error;
          next.nodes = current.nodes.map((node) => {
            if (["succeeded", "failed", "cancelled"].includes(node.status)) return node;
            const cancelled = transitionWorkflowNode(node, "cancelled");
            if (!cancelled.error && error) cancelled.error = error;
            return cancelled;
          });
          next.reservations = current.reservations.map((reservation) => {
            if (reservation.status !== "reserved") return reservation;
            return {
              ...reservation,
              status: "released",
              releasedSteps: reservation.maxSteps,
              releasedTokens: reservation.maxTokens,
              releasedCostUsd: reservation.maxCostUsd,
              settledAt: iso(this.now()),
            };
          });
          return next;
        }, {
          expectedEventSeq: run.eventSeq,
          eventType: `workflow.run.${status}`,
          eventPayload: error ? { error } : {},
        });
        this.store.recordRecovery(runId, { action: "finished", status, error });
        return updated;
      } catch (conflict) {
        if (conflict?.code !== "WORKFLOW_CAS_CONFLICT" || attempt >= 4) throw conflict;
      }
    }
  }

  async _markNeedsConfirmation(runId, nodeId) {
    const run = this._requireRun(runId);
    // 先停掉所有在飞 entry（abort + 取消 child task），否则 run 已进入 needs_confirmation 后
    // 兄弟节点仍会继续写状态；stoppingRuns 同时阻止它们的收尾写入。
    this.stoppingRuns.add(runId);
    await this._cancelEntries(runId);
    const updated = this.store.updateRun(runId, (current) => {
      const node = current.nodes.find((item) => item.nodeId === nodeId);
      const waiting = transitionWorkflowNode(node, "needs_confirmation");
      waiting.error = { code: "WORKFLOW_LAUNCH_UNKNOWN", message: "launchKey 已持久化但缺少 taskId，恢复需要人工确认" };
      const next = transitionWorkflowRun(current, "needs_confirmation");
      return { ...next, nodes: current.nodes.map((item) => item.nodeId === nodeId ? waiting : item) };
    }, {
      expectedEventSeq: run.eventSeq,
      eventType: "workflow.run.needs_confirmation",
      eventPayload: { nodeId, launchKey: run.nodes.find((item) => item.nodeId === nodeId).launchKey },
    });
    this.store.recordRecovery(runId, { action: "launch_unknown", nodeId });
    return updated;
  }

  async cancelRun(runId) {
    for (let attempt = 0; ; attempt += 1) {
      const run = this._requireRun(runId);
      if (TERMINAL_RUN_STATUSES.has(run.status)) return run;
      this.cancelledRuns.add(runId);
      this.stoppingRuns.add(runId);
      await this._cancelEntries(runId);
      try {
        // _cancelEntries 期间并发节点事件写可能推进 eventSeq，取消必须重读 CAS 直到获胜。
        const updated = this.store.updateRun(runId, (current) => {
          const cancelled = transitionWorkflowRun(current, "cancelled");
          cancelled.error = { code: "WORKFLOW_CANCELLED", message: "工作流已取消" };
          cancelled.nodes = current.nodes.map((node) => {
            if (["succeeded", "failed", "cancelled"].includes(node.status)) return node;
            const next = transitionWorkflowNode(node, "cancelled");
            next.error = cancelled.error;
            return next;
          });
          cancelled.reservations = current.reservations.map((reservation) => reservation.status === "reserved" ? {
            ...reservation,
            status: "released",
            releasedSteps: reservation.maxSteps,
            releasedTokens: reservation.maxTokens,
            releasedCostUsd: reservation.maxCostUsd,
            settledAt: iso(this.now()),
          } : reservation);
          return cancelled;
        }, {
          expectedEventSeq: run.eventSeq,
          eventType: "workflow.run.cancelled",
          eventPayload: { reason: "user" },
        });
        this.store.recordRecovery(runId, { action: "cancelled" });
        return updated;
      } catch (conflict) {
        if (conflict?.code !== "WORKFLOW_CAS_CONFLICT" || attempt >= 4) throw conflict;
      }
    }
  }

  async stop() {
    const runIds = [...this.active.keys()];
    await Promise.all(runIds.map((runId) => this.cancelRun(runId)));
  }
}

module.exports = { WorkflowRunner };
