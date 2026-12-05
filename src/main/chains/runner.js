const { randomUUID } = require("crypto");
const { AppError } = require("../lib/errors");
const { evaluateCondition } = require("./conditions");
const {
  DEFAULT_USAGE,
  createDefinition,
  clone,
  iso,
} = require("./models");
const { validateDefinition, validateSchemaValue } = require("./validation");

const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const RESOLVED_NODE_STATUSES = new Set(["succeeded", "skipped"]);
const WAITING_STATUSES = new Set(["waiting_input", "waiting_permission"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function runnerError(code, message, status = 409, details) {
  return new AppError(code, message, { status, details });
}

function errorRecord(error) {
  if (!error) return null;
  return {
    name: error.name || "Error",
    code: error.code || "NODE_EXECUTION_FAILED",
    message: String(error.message || error),
    ...(error.details === undefined ? {} : { details: clone(error.details) }),
  };
}

function abortError(reason, code = "ABORTED") {
  if (reason) return reason;
  return Object.assign(new Error("执行已停止"), { name: "AbortError", code });
}

function defaultSleep(ms, signal) {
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

function normalizeUsage(value) {
  const source = isRecord(value) ? value : {};
  const usage = { ...DEFAULT_USAGE };
  for (const [key, item] of Object.entries(source)) {
    if (key === "durationMs" || key === "nodes") continue;
    if (typeof item === "number" && Number.isFinite(item)) usage[key] = item;
  }
  usage.inputTokens = source.inputTokens ?? source.promptTokens ?? usage.inputTokens;
  usage.outputTokens = source.outputTokens ?? source.completionTokens ?? usage.outputTokens;
  usage.totalTokens = source.totalTokens ?? usage.inputTokens + usage.outputTokens;
  usage.tokens = source.tokens ?? usage.totalTokens;
  usage.costUsd = source.costUsd ?? source.cost ?? usage.costUsd;
  usage.toolCalls = source.toolCalls ?? source.calls ?? usage.toolCalls;
  for (const key of ["tokens", "inputTokens", "outputTokens", "totalTokens", "costUsd", "toolCalls"]) {
    if (typeof usage[key] !== "number" || !Number.isFinite(usage[key])) usage[key] = 0;
  }
  return usage;
}

function normalizeLogs(value) {
  if (Array.isArray(value)) return clone(value);
  if (value === undefined || value === null) return [];
  return [{ level: "info", message: String(value), at: iso(new Date()) }];
}

function normalizeArtifacts(value, runId, nodeId) {
  if (!Array.isArray(value)) return [];
  return value.map((artifact) => {
    if (typeof artifact === "string") return { id: randomUUID(), runId, nodeId, name: artifact, createdAt: iso(new Date()) };
    if (!isRecord(artifact)) return null;
    return {
      ...clone(artifact),
      id: artifact.id ?? randomUUID(),
      runId: artifact.runId ?? runId,
      nodeId: artifact.nodeId ?? nodeId,
      createdAt: artifact.createdAt ?? iso(new Date()),
    };
  }).filter(Boolean);
}

function graphMaps(definition) {
  const incoming = new Map();
  const outgoing = new Map();
  const loops = [];
  for (const node of definition.nodes ?? []) {
    if (!isRecord(node)) continue;
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
  }
  for (const edge of definition.edges ?? []) {
    if (!isRecord(edge) || !incoming.has(edge.from) || !incoming.has(edge.to)) continue;
    if (edge.kind === "loop") {
      loops.push(edge);
      continue;
    }
    const item = { edgeId: edge.id, from: edge.from, to: edge.to, kind: edge.kind ?? "depends", condition: edge.condition ?? null };
    incoming.get(edge.to).push(item);
    outgoing.get(edge.from).push(item);
  }
  for (const node of definition.nodes ?? []) {
    if (!isRecord(node) || !Array.isArray(node.dependsOn)) continue;
    for (const from of node.dependsOn) {
      if (!incoming.has(from) || !incoming.has(node.id)) continue;
      if ((incoming.get(node.id) ?? []).some((edge) => edge.from === from)) continue;
      const item = { edgeId: `depends:${from}:${node.id}`, from, to: node.id, kind: "depends", condition: null };
      incoming.get(node.id).push(item);
      outgoing.get(from).push(item);
    }
  }
  return { incoming, outgoing, loops };
}

function downstreamNodeIds(definition, target) {
  const { outgoing } = graphMaps(definition);
  const found = new Set([target]);
  const pending = [target];
  while (pending.length) {
    const current = pending.shift();
    for (const edge of outgoing.get(current) ?? []) {
      if (found.has(edge.to)) continue;
      found.add(edge.to);
      pending.push(edge.to);
    }
  }
  return found;
}

function exitNodeIds(definition) {
  const { outgoing } = graphMaps(definition);
  return (definition.nodes ?? []).filter((node) => isRecord(node) && (outgoing.get(node.id) ?? []).length === 0).map((node) => node.id);
}

function freshEdgeRun(edge) {
  return {
    edgeId: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind ?? "depends",
    status: "pending",
    conditionResult: null,
    iterations: 0,
    sourceAttempt: 0,
    evaluatedAt: null,
  };
}

class ChainRunner {
  /** @param {{ store: any, executors: Map<string, any>, onEvent?: (event: any) => void, now?: () => number | Date, sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }} options */
  constructor({ store, executors, onEvent = () => {}, now = Date.now, sleep = defaultSleep }) {
    if (!store || typeof store.createRun !== "function" || typeof store.updateRun !== "function") {
      throw runnerError("INVALID_CONFIG", "ChainRunner 需要可用的 ChainStore", 400);
    }
    if (!(executors instanceof Map)) throw runnerError("INVALID_CONFIG", "executors 必须是 Map", 400);
    this.store = store;
    this.executors = executors;
    this.onEvent = onEvent;
    this.now = now;
    this.sleep = sleep;
    this.runtimes = new Map();
    this._recoverInterruptedRuns();
  }

  _recoverInterruptedRuns() {
    for (const run of this.store.listRuns({ statuses: ["running", "waiting_input", "waiting_permission"] })) {
      this._persist(run.id, (current) => {
        current.status = "blocked";
        current.blockedReason = { code: "RUN_INTERRUPTED", message: "应用重启，需要确认恢复" };
        current.error = errorRecord(Object.assign(new Error("运行被中断"), { code: "RUN_INTERRUPTED" }));
        current.resumeStatus = null;
        for (const nodeRun of Object.values(current.nodeRuns)) {
          if (nodeRun.status !== "running") continue;
          nodeRun.status = "pending";
          nodeRun.startedAt = null;
          nodeRun.finishedAt = null;
          nodeRun.error = { code: "RUN_INTERRUPTED", message: "节点执行被中断，恢复后重试" };
        }
        return current;
      });
    }
  }

  _emit(run) {
    try {
      this.onEvent({ type: "chain.run.updated", run: clone(run) });
    } catch (error) {
      this.store.logger?.error?.("chain event callback failed", { runId: run.id, error: error.message });
    }
  }

  _persist(runId, mutator) {
    const run = this.store.updateRun(runId, mutator);
    this._emit(run);
    this._wake(runId);
    return run;
  }

  _wake(runId) {
    const runtime = this.runtimes.get(runId);
    if (!runtime?.wake) return;
    const wake = runtime.wake;
    runtime.wake = null;
    wake();
  }

  _waitForWake(runtime) {
    if (runtime.wake) return runtime.wake;
    return new Promise((resolve) => { runtime.wake = resolve; });
  }

  _launch(runId) {
    const existing = this.runtimes.get(runId);
    if (existing && !existing.done && !existing.controller.signal.aborted) return existing.promise;
    const runtime = {
      runId: null,
      loops: [],
      controller: new AbortController(),
      active: new Set(),
      nodeControllers: new Map(),
      wake: null,
      done: false,
      promise: null,
    };
    runtime.promise = Promise.resolve()
      .then(() => this._drive(runId, runtime))
      .catch((error) => {
        this.store.logger?.error?.("chain scheduler failed", { runId, error: error.message });
      })
      .finally(() => {
        runtime.done = true;
        if (this.runtimes.get(runId) === runtime) this.runtimes.delete(runId);
      });
    this.runtimes.set(runId, runtime);
    return runtime.promise;
  }

  _isCurrent(runtime) {
    return this.runtimes.get(runtime.runId) === runtime && !runtime.controller.signal.aborted;
  }

  /** @param {any} options */
  start(options = {}) {
    if (!isRecord(options)) throw runnerError("INVALID_RUN", "运行参数必须是对象");
    const versionId = options.versionId ?? options.chainVersionId;
    if (Boolean(versionId) === Boolean(options.draftId)) {
      throw runnerError("INVALID_RUN", "start 需要且只能提供 draftId 或 versionId", 400);
    }
    const version = versionId ? this.store.getVersion(versionId) : null;
    const draft = !version && options.draftId ? this.store.getDraft(options.draftId) : null;
    if (versionId && !version) throw runnerError("VERSION_NOT_FOUND", `版本不存在: ${versionId}`, 404);
    if (!version && !draft) throw runnerError("DRAFT_NOT_FOUND", `草稿不存在: ${String(options.draftId)}`, 404);
    const mode = options.mode ?? (version ? "use" : "test");
    if (!["test", "use"].includes(mode)) throw runnerError("INVALID_RUN_MODE", "mode 必须是 test 或 use", 400);
    if (!version && mode === "use") throw runnerError("DRAFT_NOT_FIXED", "草稿只能用于 test 运行", 409);

    const definition = createDefinition(version?.definition ?? draft.definition);
    const report = validateDefinition(definition, { executors: this.executors });
    if (!report.valid) {
      throw runnerError("CHAIN_DEFINITION_INVALID", "链路定义未通过校验", 400, { errors: report.errors, warnings: report.warnings });
    }
    let input = options.input ?? {};
    let testCaseId = options.testCaseId ?? null;
    if (testCaseId !== null) {
      const testCase = (definition.tests ?? []).find((item) => isRecord(item) && item.id === testCaseId);
      if (!testCase) throw runnerError("TEST_CASE_NOT_FOUND", `测试用例不存在: ${testCaseId}`, 404);
      if (options.input === undefined) input = clone(testCase.input) ?? {};
    }
    const inputReport = validateSchemaValue(definition.inputSchema, input, { field: "input", code: "CHAIN_INPUT_INVALID" });
    if (!inputReport.valid) {
      throw runnerError("CHAIN_INPUT_INVALID", "运行输入不符合链路 inputSchema", 400, { errors: inputReport.errors });
    }
    const now = iso(this.now());
    const run = this.store.createRun({
      ...options,
      chainId: version?.chainId ?? draft.chainId,
      chainVersionId: version?.id ?? draft.parentVersionId ?? null,
      draftId: version ? options.draftId ?? null : draft.id,
      definitionSnapshot: definition,
      input,
      mode,
      testCaseId,
      status: "running",
      startedAt: now,
      updatedAt: now,
    });
    this._emit(run);
    this._launch(run.id);
    return clone(run);
  }

  /** @param {string} runId */
  getRun(runId) {
    return this.store.getRun(runId);
  }

  /** @param {string} runId */
  pause(runId) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    if (TERMINAL_RUN_STATUSES.has(run.status) || run.status === "paused") return clone(run);
    if (!["running", "waiting_input", "waiting_permission"].includes(run.status)) {
      throw runnerError("RUN_NOT_PAUSABLE", "当前运行状态不能暂停", 409);
    }
    return clone(this._persist(runId, (current) => {
      current.resumeStatus = current.status;
      current.status = "paused";
      current.updatedAt = iso(this.now());
      return current;
    }));
  }

  /** @param {string} runId */
  resume(runId) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    if (!["paused", "blocked"].includes(run.status)) return clone(run);
    const resumed = this._persist(runId, (current) => {
      current.status = "running";
      current.resumeStatus = null;
      current.blockedReason = null;
      current.error = null;
      current.finishedAt = null;
      current.updatedAt = iso(this.now());
      return current;
    });
    this._launch(runId);
    return clone(resumed);
  }

  /** @param {string} runId */
  cancel(runId) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    if (run.status === "cancelled") return clone(run);
    if (["succeeded", "failed"].includes(run.status)) throw runnerError("RUN_TERMINAL", "已结束运行不能取消", 409);
    const error = abortError(null, "CANCELLED");
    const runtime = this.runtimes.get(runId);
    runtime?.controller.abort(error);
    for (const controller of runtime?.nodeControllers.values() ?? []) controller.abort(error);
    return clone(this._persist(runId, (current) => {
      current.status = "cancelled";
      current.error = errorRecord(error);
      current.finishedAt = iso(this.now());
      current.updatedAt = current.finishedAt;
      current.waitingNodeId = null;
      current.resumeStatus = null;
      for (const nodeRun of Object.values(current.nodeRuns)) {
        if (!["pending", "running", "waiting_input", "waiting_permission"].includes(nodeRun.status)) continue;
        nodeRun.status = "cancelled";
        nodeRun.error = errorRecord(error);
        nodeRun.finishedAt = current.finishedAt;
        nodeRun.updatedAt = current.finishedAt;
      }
      return current;
    }));
  }

  /**
   * @param {string} runId
   * @param {string} nodeId
   * @param {any} response
   */
  respond(runId, nodeId, response) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    if (TERMINAL_RUN_STATUSES.has(run.status)) throw runnerError("RUN_TERMINAL", "已结束运行不能提交响应", 409);
    const nodeRun = run.nodeRuns[nodeId];
    if (!nodeRun || !WAITING_STATUSES.has(nodeRun.status)) {
      throw runnerError("NO_WAITING_NODE", `节点不在等待响应状态: ${nodeId}`, 409);
    }
    const node = (run.definitionSnapshot.nodes ?? []).find((item) => item.id === nodeId);
    const output = response === undefined ? nodeRun.output : response;
    const outputReport = validateSchemaValue(node.outputSchema, output, { field: `nodeRuns.${nodeId}.output`, code: "OUTPUT_SCHEMA_FAILED" });
    if (!outputReport.valid) {
      throw runnerError("OUTPUT_SCHEMA_FAILED", "响应不符合节点 outputSchema", 400, { errors: outputReport.errors });
    }
    const updated = this._persist(runId, (current) => {
      const waiting = current.nodeRuns[nodeId];
      waiting.status = "succeeded";
      waiting.output = clone(output);
      waiting.waiting = null;
      waiting.error = null;
      waiting.finishedAt = iso(this.now());
      waiting.updatedAt = waiting.finishedAt;
      const nextWaiting = Object.values(current.nodeRuns).find((item) => WAITING_STATUSES.has(item.status));
      current.waitingNodeId = nextWaiting?.nodeId ?? null;
      if (current.status !== "paused") {
        current.status = nextWaiting?.status ?? "running";
        current.blockedReason = null;
        current.error = null;
        current.resumeStatus = null;
      }
      current.updatedAt = iso(this.now());
      return current;
    });
    if (updated.status === "running") this._launch(runId);
    return clone(updated);
  }

  resumeWaiting(runId, nodeId) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    const nodeRun = run.nodeRuns[nodeId];
    if (!nodeRun || !WAITING_STATUSES.has(nodeRun.status)) {
      throw runnerError("NO_WAITING_NODE", `节点不在等待状态: ${nodeId}`, 409);
    }
    const updated = this._persist(runId, (current) => {
      const target = current.nodeRuns[nodeId];
      target.status = "running";
      target.waiting = null;
      target.error = null;
      target.updatedAt = iso(this.now());
      const waiting = Object.values(current.nodeRuns).find((item) => WAITING_STATUSES.has(item.status));
      current.waitingNodeId = waiting?.nodeId ?? null;
      current.status = waiting?.status ?? "running";
      current.error = null;
      current.blockedReason = null;
      current.updatedAt = target.updatedAt;
      return current;
    });
    this._wake(runId);
    return clone(updated);
  }

  approveNode(runId, nodeId) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    const nodeRun = run.nodeRuns[nodeId];
    if (!nodeRun || nodeRun.waiting?.kind !== "permission") {
      throw runnerError("NO_WAITING_NODE", `节点不在权限等待状态: ${nodeId}`, 409);
    }
    const updated = this._persist(runId, (current) => {
      current.approvals = { ...(current.approvals ?? {}), [nodeId]: true };
      const target = current.nodeRuns[nodeId];
      target.status = "pending";
      target.waiting = null;
      target.error = null;
      target.input = null;
      target.output = null;
      target.startedAt = null;
      target.finishedAt = null;
      target.updatedAt = iso(this.now());
      current.waitingNodeId = null;
      current.status = "running";
      current.error = null;
      current.blockedReason = null;
      current.updatedAt = target.updatedAt;
      return current;
    });
    this._launch(runId);
    return clone(updated);
  }

  rejectWaitingNode(runId, nodeId, message = "用户拒绝了该操作") {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    const nodeRun = run.nodeRuns[nodeId];
    if (!nodeRun || !WAITING_STATUSES.has(nodeRun.status)) {
      throw runnerError("NO_WAITING_NODE", `节点不在等待状态: ${nodeId}`, 409);
    }
    const rejection = Object.assign(new Error(message), { code: "USER_REJECTED", nodeId });
    this._abortActiveNodes(runId, rejection);
    return clone(this._persist(runId, (current) => {
      const target = current.nodeRuns[nodeId];
      const error = { code: "USER_REJECTED", message };
      target.status = "failed";
      target.waiting = null;
      target.error = error;
      target.finishedAt = iso(this.now());
      target.updatedAt = target.finishedAt;
      for (const nodeRun of Object.values(current.nodeRuns)) {
        if (nodeRun.nodeId === nodeId) continue;
        if (!["running", "waiting_input", "waiting_permission"].includes(nodeRun.status)) continue;
        // 与 _failRun 保持一致：并行节点立即停止并交回可重试的 pending，避免终态后继续产生副作用。
        nodeRun.status = "pending";
        nodeRun.output = null;
        nodeRun.waiting = null;
        nodeRun.error = { code: "RUN_FAILED", message: "同批次节点因权限被拒绝而停止" };
        nodeRun.startedAt = null;
        nodeRun.finishedAt = null;
        nodeRun.updatedAt = iso(this.now());
      }
      current.status = "failed";
      current.waitingNodeId = null;
      current.error = errorRecord(rejection);
      current.finishedAt = target.finishedAt;
      current.updatedAt = target.finishedAt;
      return current;
    }));
  }

  _abortActiveNodes(runId, error) {
    const runtime = this.runtimes.get(runId);
    if (!runtime) return;
    const current = this.store.getRun(runId);
    for (const [nodeId, controller] of runtime.nodeControllers.entries()) {
      const nodeRun = current?.nodeRuns?.[nodeId];
      if (!nodeRun || !["running", "waiting_input", "waiting_permission"].includes(nodeRun.status)) continue;
      controller.abort(error);
    }
  }

  /**
   * @param {string} runId
   * @param {string} [nodeId]
   */
  retry(runId, nodeId) {
    const run = this.store.getRun(runId);
    if (!run) throw runnerError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    if (!["failed", "cancelled", "blocked"].includes(run.status)) throw runnerError("RUN_NOT_RETRYABLE", "当前运行不能重试", 409);
    const targetId = nodeId ?? Object.values(run.nodeRuns).find((item) => ["failed", "cancelled"].includes(item.status))?.nodeId;
    const target = targetId ? run.nodeRuns[targetId] : null;
    if (!target || !["failed", "cancelled", "pending"].includes(target.status)) {
      throw runnerError("NO_RETRYABLE_NODE", "没有可重试的失败节点", 409);
    }
    const resetIds = downstreamNodeIds(run.definitionSnapshot, targetId);
    const error = abortError(null, "RETRY_RESET");
    const previous = this.runtimes.get(runId);
    previous?.controller.abort(error);
    for (const controller of previous?.nodeControllers.values() ?? []) controller.abort(error);
    const updated = this._persist(runId, (current) => {
      for (const id of resetIds) {
        const nodeRun = current.nodeRuns[id];
        if (!nodeRun) continue;
        nodeRun.status = "pending";
        nodeRun.input = null;
        nodeRun.output = null;
        nodeRun.logs = [];
        nodeRun.usage = { ...DEFAULT_USAGE };
        nodeRun.error = null;
        nodeRun.waiting = null;
        nodeRun.startedAt = null;
        nodeRun.finishedAt = null;
        nodeRun.updatedAt = iso(this.now());
      }
      current.artifacts = current.artifacts.filter((artifact) => !resetIds.has(artifact.nodeId));
      for (const edge of current.definitionSnapshot.edges ?? []) {
        if (resetIds.has(edge.from) || resetIds.has(edge.to)) current.edgeRuns[edge.id] = freshEdgeRun(edge);
        if (resetIds.has(edge.from)) current.loopCounts[edge.id] = 0;
      }
      current.status = "running";
      current.error = null;
      current.blockedReason = null;
      current.resumeStatus = null;
      current.waitingNodeId = null;
      current.output = null;
      current.finishedAt = null;
      current.retryCount += 1;
      current.updatedAt = iso(this.now());
      this._recomputeUsage(current);
      return current;
    });
    this._launch(runId);
    return clone(updated);
  }

  _budgetError(run) {
    const acceptance = run.definitionSnapshot?.acceptance ?? {};
    const usage = this._usageTotals(run);
    if (Number.isFinite(acceptance.maxTokens) && usage.totalTokens > acceptance.maxTokens) {
      return { code: "CHAIN_BUDGET_EXCEEDED", message: `链路 Token 预算已用尽（${usage.totalTokens}/${acceptance.maxTokens}）` };
    }
    if (Number.isFinite(acceptance.maxCostUsd) && usage.costUsd > acceptance.maxCostUsd) {
      return { code: "CHAIN_BUDGET_EXCEEDED", message: `链路费用预算已用尽（$${usage.costUsd.toFixed(4)}/$${acceptance.maxCostUsd}）` };
    }
    if (Number.isFinite(acceptance.maxDurationMs) && run.startedAt && Date.now() - Date.parse(run.startedAt) > acceptance.maxDurationMs) {
      return { code: "CHAIN_BUDGET_EXCEEDED", message: `链路时长预算已用尽（${acceptance.maxDurationMs}ms）` };
    }
    return null;
  }

  _usageTotals(run) {
    const totals = { totalTokens: 0, costUsd: 0 };
    for (const nodeRun of Object.values(run.nodeRuns ?? {})) {
      const usage = normalizeUsage(nodeRun.usage);
      totals.totalTokens += usage.totalTokens;
      totals.costUsd += usage.costUsd;
    }
    return totals;
  }

  _recomputeUsage(run) {
    const totals = { ...DEFAULT_USAGE, nodes: 0 };
    for (const nodeRun of Object.values(run.nodeRuns)) {
      const usage = normalizeUsage(nodeRun.usage);
      for (const [key, value] of Object.entries(usage)) totals[key] = (totals[key] ?? 0) + value;
      if (nodeRun.attempt > 0) totals.nodes += 1;
    }
    run.usage = totals;
  }

  _outputs(run) {
    return Object.fromEntries(Object.entries(run.nodeRuns)
      .filter(([, nodeRun]) => nodeRun.status === "succeeded")
      .map(([nodeId, nodeRun]) => [nodeId, clone(nodeRun.output)]));
  }

  _conditionContext(run, edge) {
    const outputs = this._outputs(run);
    const sourceOutput = outputs[edge.from];
    return {
      ...(isRecord(run.input) ? clone(run.input) : {}),
      ...(isRecord(sourceOutput) ? clone(sourceOutput) : {}),
      ...outputs,
      input: clone(run.input),
      outputs,
      source: clone(sourceOutput),
      nodeId: edge.from,
    };
  }

  _edgeCondition(run, edge) {
    return edge.kind === "condition" ? evaluateCondition(edge.condition, this._conditionContext(run, edge)) : true;
  }

  _readiness(run, nodeId) {
    const { incoming } = graphMaps(run.definitionSnapshot);
    const dependencies = incoming.get(nodeId) ?? [];
    if (!dependencies.length) return { state: "ready" };
    const sources = dependencies.map((edge) => run.nodeRuns[edge.from]);
    if (sources.some((source) => !source)) return { state: "wait" };
    if (sources.some((source) => !["succeeded", "skipped", "failed"].includes(source.status))) return { state: "wait" };
    if (sources.some((source) => source.status === "failed")) return { state: "skip", reason: "DEPENDENCY_FAILED" };
    const succeeded = dependencies.some((edge) => run.nodeRuns[edge.from].status === "succeeded");
    const conditions = dependencies.filter((edge) => edge.kind === "condition");
    const matched = conditions.some((edge) => run.nodeRuns[edge.from].status === "succeeded" && this._edgeCondition(run, edge));
    if (!succeeded) return { state: "skip", reason: conditions.length ? "CONDITION_NOT_MET" : "DEPENDENCY_SKIPPED" };
    if (conditions.length && !matched && !dependencies.some((edge) => edge.kind !== "condition" && run.nodeRuns[edge.from].status === "succeeded")) {
      return { state: "skip", reason: "CONDITION_NOT_MET" };
    }
    return { state: "ready" };
  }

  _nodeInput(run, nodeId) {
    const { incoming } = graphMaps(run.definitionSnapshot);
    const sources = [...new Set((incoming.get(nodeId) ?? []).map((edge) => edge.from))]
      .filter((id) => run.nodeRuns[id]?.status === "succeeded");
    if (!sources.length) return clone(run.input);
    if (sources.length === 1) return clone(run.nodeRuns[sources[0]]?.output);
    return Object.fromEntries(sources.map((id) => [id, clone(run.nodeRuns[id]?.output)]));
  }

  _evaluateEdges(run) {
    let changed = false;
    for (const edge of run.definitionSnapshot.edges ?? []) {
      if (edge.kind === "loop") continue;
      const edgeRun = run.edgeRuns[edge.id];
      const source = run.nodeRuns[edge.from];
      if (!edgeRun || edgeRun.status !== "pending" || !source || !RESOLVED_NODE_STATUSES.has(source.status)) continue;
      const matched = source.status === "succeeded" && this._edgeCondition(run, edge);
      edgeRun.status = matched ? "taken" : "skipped";
      edgeRun.conditionResult = edge.kind === "condition" ? matched : null;
      edgeRun.evaluatedAt = iso(this.now());
      changed = true;
    }
    return changed;
  }

  _skipUnavailable(run) {
    let changed = false;
    for (const node of run.definitionSnapshot.nodes ?? []) {
      const nodeRun = run.nodeRuns[node.id];
      if (!nodeRun || nodeRun.status !== "pending") continue;
      const readiness = this._readiness(run, node.id);
      if (readiness.state !== "skip") continue;
      nodeRun.status = "skipped";
      nodeRun.error = readiness.reason;
      nodeRun.finishedAt = iso(this.now());
      nodeRun.updatedAt = nodeRun.finishedAt;
      changed = true;
    }
    return changed;
  }

  _applyLoops(run, runtime) {
    for (const edge of runtime.loops) {
      const source = run.nodeRuns[edge.from];
      const edgeRun = run.edgeRuns[edge.id];
      if (!source || source.status !== "succeeded" || !edgeRun || !["pending", "evaluated", "taken"].includes(edgeRun.status)) continue;
      if (edgeRun.sourceAttempt === source.attempt) continue;
      const matched = evaluateCondition(edge.condition, this._conditionContext(run, edge));
      const iterations = run.loopCounts[edge.id] ?? 0;
      if (!matched) {
        this._persist(run.id, (current) => {
          current.edgeRuns[edge.id].status = "evaluated";
          current.edgeRuns[edge.id].conditionResult = false;
          current.edgeRuns[edge.id].sourceAttempt = source.attempt;
          current.edgeRuns[edge.id].evaluatedAt = iso(this.now());
          current.updatedAt = iso(this.now());
          return current;
        });
        return true;
      }
      if (iterations >= edge.maxIterations) {
        const error = Object.assign(new Error(`Loop 达到最大次数 ${edge.maxIterations}`), { code: "LOOP_LIMIT_EXCEEDED", edgeId: edge.id });
        this._persist(run.id, (current) => {
          current.edgeRuns[edge.id].status = "limit_exceeded";
          current.edgeRuns[edge.id].conditionResult = true;
          current.edgeRuns[edge.id].iterations = iterations;
          current.edgeRuns[edge.id].sourceAttempt = source.attempt;
          current.edgeRuns[edge.id].evaluatedAt = iso(this.now());
          current.updatedAt = iso(this.now());
          return current;
        });
        this._failRun(run.id, error);
        return true;
      }
      const resetIds = downstreamNodeIds(run.definitionSnapshot, edge.to);
      const resetError = abortError(null, "LOOP_RESET");
      for (const id of resetIds) runtime.nodeControllers.get(id)?.abort(resetError);
      this._persist(run.id, (current) => {
        current.loopCounts[edge.id] = iterations + 1;
        current.edgeRuns[edge.id].status = "taken";
        current.edgeRuns[edge.id].conditionResult = true;
        current.edgeRuns[edge.id].iterations = iterations + 1;
        current.edgeRuns[edge.id].sourceAttempt = source.attempt;
        current.edgeRuns[edge.id].evaluatedAt = iso(this.now());
        for (const id of resetIds) {
          const nodeRun = current.nodeRuns[id];
          if (!nodeRun) continue;
          nodeRun.status = "pending";
          nodeRun.input = null;
          nodeRun.output = null;
          nodeRun.logs = [];
          nodeRun.usage = { ...DEFAULT_USAGE };
          nodeRun.error = null;
          nodeRun.waiting = null;
          nodeRun.startedAt = null;
          nodeRun.finishedAt = null;
          nodeRun.updatedAt = iso(this.now());
        }
        current.artifacts = current.artifacts.filter((artifact) => !resetIds.has(artifact.nodeId));
        for (const item of current.definitionSnapshot.edges ?? []) {
          if (item.id === edge.id) continue;
          if (resetIds.has(item.from) || resetIds.has(item.to)) current.edgeRuns[item.id] = freshEdgeRun(item);
          if (resetIds.has(item.from)) current.loopCounts[item.id] = 0;
        }
        current.output = null;
        current.waitingNodeId = null;
        current.updatedAt = iso(this.now());
        this._recomputeUsage(current);
        return current;
      });
      return true;
    }
    return false;
  }

  _failRun(runId, error) {
    this._abortActiveNodes(runId, abortError(null, "RUN_FAILED"));
    return this._persist(runId, (current) => {
      if (TERMINAL_RUN_STATUSES.has(current.status) && current.status !== "failed") return current;
      current.status = "failed";
      current.error = errorRecord(error);
      current.finishedAt = iso(this.now());
      current.updatedAt = current.finishedAt;
      current.waitingNodeId = null;
      for (const nodeRun of Object.values(current.nodeRuns)) {
        if (!["running", "waiting_input", "waiting_permission"].includes(nodeRun.status)) continue;
        nodeRun.status = "pending";
        nodeRun.output = null;
        nodeRun.error = { code: "RUN_FAILED", message: "同批次节点因运行失败而停止" };
        nodeRun.startedAt = null;
        nodeRun.finishedAt = null;
        nodeRun.updatedAt = iso(this.now());
      }
      return current;
    });
  }

  _appendNodeLog(runId, nodeId, attempt, message) {
    if (message === undefined || message === null) return;
    this._persist(runId, (current) => {
      const nodeRun = current.nodeRuns[nodeId];
      if (!nodeRun || nodeRun.attempt !== attempt || nodeRun.status !== "running") return current;
      nodeRun.logs = [...(nodeRun.logs ?? []), String(message).slice(0, 4000)].slice(-200);
      nodeRun.updatedAt = iso(this.now());
      current.updatedAt = nodeRun.updatedAt;
      return current;
    });
  }

  async _executeNode(runId, nodeId, runtime) {
    const definition = this.store.getRun(runId)?.definitionSnapshot;
    const node = (definition?.nodes ?? []).find((item) => item.id === nodeId);
    const executor = this.executors.get(node?.type);
    if (!node || !executor || typeof executor.execute !== "function") {
      this._failRun(runId, Object.assign(new Error(`节点 ${nodeId} 缺少执行器`), { code: "MISSING_EXECUTOR", nodeId }));
      return;
    }

    while (true) {
      let run = this.store.getRun(runId);
      const pending = run?.nodeRuns[nodeId];
      // 同批节点可能有一个先进入人工/权限等待；其余已就绪节点仍应执行，不能因此跳过。
      const runnable = run.status === "running"
        || (WAITING_STATUSES.has(run.status) && pending?.status === "pending");
      if (!this._isCurrent(runtime) || !runnable || pending?.status !== "pending") return;
      const input = this._nodeInput(run, nodeId);
      run = this._persist(runId, (current) => {
        const nodeRun = current.nodeRuns[nodeId];
        nodeRun.status = "running";
        nodeRun.attempt += 1;
        nodeRun.input = clone(input);
        nodeRun.output = null;
        nodeRun.logs = [];
        nodeRun.usage = { ...DEFAULT_USAGE };
        nodeRun.error = null;
        nodeRun.waiting = null;
        nodeRun.sessionId = null;
        nodeRun.startedAt = iso(this.now());
        nodeRun.finishedAt = null;
        nodeRun.updatedAt = nodeRun.startedAt;
        current.artifacts = current.artifacts.filter((artifact) => artifact.nodeId !== nodeId);
        current.updatedAt = nodeRun.startedAt;
        return current;
      });
      const attempt = run.nodeRuns[nodeId].attempt;
      const controller = new AbortController();
      runtime.nodeControllers.set(nodeId, controller);
      const relay = () => controller.abort(runtime.controller.signal.reason);
      runtime.controller.signal.addEventListener("abort", relay, { once: true });
      if (runtime.controller.signal.aborted) controller.abort(runtime.controller.signal.reason);
      let timer = null;
      const timeoutError = Object.assign(new Error(`节点执行超时: ${node.timeout}ms`), { code: "NODE_TIMEOUT", nodeId });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(timeoutError);
          reject(timeoutError);
        }, node.timeout);
      });
      let result;
      let failure = null;
      try {
        const outputs = this._outputs(run);
        const dependencies = Object.fromEntries((graphMaps(run.definitionSnapshot).incoming.get(nodeId) ?? []).map((edge) => [edge.from, clone(run.nodeRuns[edge.from]?.output)]));
        const context = {
          runId,
          chainId: run.chainId,
          mode: run.mode,
          projectId: run.projectId,
          input: clone(run.input),
          outputs,
          dependencies,
          nodeRun: clone(run.nodeRuns[nodeId]),
          definition: clone(run.definitionSnapshot),
          approvals: clone(run.approvals ?? {}),
          now: this.now,
          sleep: this.sleep,
          getNodeRun: () => clone(this.store.getRun(runId)?.nodeRuns[nodeId] ?? null),
          appendLog: (message) => this._appendNodeLog(runId, nodeId, attempt, message),
          registerNodeSession: (sessionId) => {
            if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) {
              throw runnerError("INVALID_NODE_SESSION", "sessionId 必须是非空字符串", 400);
            }
            const updated = this._persist(runId, (current) => {
              const nodeRun = current.nodeRuns[nodeId];
              if (!nodeRun || nodeRun.attempt !== attempt || nodeRun.status !== "running") return current;
              nodeRun.sessionId = sessionId;
              nodeRun.updatedAt = iso(this.now());
              current.updatedAt = nodeRun.updatedAt;
              return current;
            });
            return clone(updated.nodeRuns[nodeId] ?? null);
          },
        };
        let execution;
        try {
          execution = Promise.resolve(executor.execute(clone(node), clone(input), context, controller.signal));
        } catch (error) {
          execution = Promise.reject(error);
        }
        result = await Promise.race([execution, timeout]);
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(timer);
        runtime.controller.signal.removeEventListener("abort", relay);
        if (runtime.nodeControllers.get(nodeId) === controller) runtime.nodeControllers.delete(nodeId);
      }

      const latest = this.store.getRun(runId);
      if (!this._isCurrent(runtime) || !latest || latest.status === "cancelled") return;
      if (controller.signal.aborted && latest.nodeRuns[nodeId].status !== "running") return;
      const resultSessionId = result?.sessionId ?? failure?.sessionId ?? failure?.details?.sessionId ?? null;
      if (failure || result?.status === "failed" || result?.error) {
        const nodeError = failure ?? result.error ?? new Error("节点返回失败状态");
        const error = errorRecord(nodeError);
        const canRetry = attempt <= node.retries
          && !runtime.controller.signal.aborted
          && !["LOOP_RESET", "RUN_FAILED", "CANCELLED", "RETRY_RESET"].includes(failure?.code);
        this._persist(runId, (current) => {
          const nodeRun = current.nodeRuns[nodeId];
          nodeRun.status = canRetry || current.status === "failed" ? "pending" : "failed";
          if (resultSessionId) nodeRun.sessionId = resultSessionId;
          nodeRun.error = error;
          nodeRun.finishedAt = canRetry || current.status === "failed" ? null : iso(this.now());
          nodeRun.updatedAt = iso(this.now());
          if (current.status !== "failed") {
            current.status = canRetry ? current.status : "failed";
            if (!canRetry) {
              current.error = error;
              current.finishedAt = nodeRun.finishedAt;
            }
          }
          current.updatedAt = iso(this.now());
          return current;
        });
        if (!canRetry) {
          if (latest.status !== "failed") this._failRun(runId, nodeError);
          return;
        }
        if (latest.status !== "running") return;
        try {
          await this.sleep(node.config?.retryDelayMs ?? 0, runtime.controller.signal);
        } catch {
          return;
        }
        continue;
      }

      if (result?.status === "waiting_input" || result?.status === "waiting_permission") {
        this._persist(runId, (current) => {
          const nodeRun = current.nodeRuns[nodeId];
          if (current.status === "failed") {
            nodeRun.status = "pending";
            nodeRun.error = { code: "RUN_FAILED", message: "运行已失败" };
            return current;
          }
          nodeRun.status = result.status;
          if (resultSessionId) nodeRun.sessionId = resultSessionId;
          nodeRun.output = clone(result.output) ?? null;
          nodeRun.waiting = clone(result.waiting) ?? null;
          nodeRun.logs = normalizeLogs(result.logs);
          nodeRun.usage = normalizeUsage(result.usage);
          nodeRun.updatedAt = iso(this.now());
          const waiting = Object.values(current.nodeRuns).find((item) => WAITING_STATUSES.has(item.status));
          current.waitingNodeId = waiting?.nodeId ?? null;
          if (current.status !== "paused") current.status = waiting?.status ?? result.status;
          current.updatedAt = iso(this.now());
          this._recomputeUsage(current);
          return current;
        });
        return;
      }

      const output = result === undefined || result === null ? null : isRecord(result) ? result.output ?? null : result;
      const outputReport = validateSchemaValue(node.outputSchema, output, { field: `nodeRuns.${nodeId}.output`, code: "OUTPUT_SCHEMA_FAILED" });
      if (!outputReport.valid) {
        const error = Object.assign(new Error("节点输出不符合 outputSchema"), { code: "OUTPUT_SCHEMA_FAILED", nodeId, details: outputReport.errors });
        const canRetry = attempt <= node.retries;
        this._persist(runId, (current) => {
          const nodeRun = current.nodeRuns[nodeId];
          nodeRun.status = canRetry ? "pending" : "failed";
          nodeRun.error = errorRecord(error);
          nodeRun.finishedAt = canRetry ? null : iso(this.now());
          nodeRun.updatedAt = iso(this.now());
          if (!canRetry && current.status !== "failed") {
            current.status = "failed";
            current.error = errorRecord(error);
            current.finishedAt = nodeRun.finishedAt;
          }
          current.updatedAt = iso(this.now());
          return current;
        });
        if (!canRetry) {
          if (latest.status !== "failed") this._failRun(runId, error);
          return;
        }
        if (latest.status !== "running") return;
        try {
          await this.sleep(node.config?.retryDelayMs ?? 0, runtime.controller.signal);
        } catch {
          return;
        }
        continue;
      }

      this._persist(runId, (current) => {
        const nodeRun = current.nodeRuns[nodeId];
        nodeRun.status = "succeeded";
        if (resultSessionId) nodeRun.sessionId = resultSessionId;
        nodeRun.output = clone(output);
        nodeRun.logs = normalizeLogs(result?.logs);
        nodeRun.usage = normalizeUsage(result?.usage);
        nodeRun.error = null;
        nodeRun.waiting = null;
        nodeRun.finishedAt = iso(this.now());
        nodeRun.updatedAt = nodeRun.finishedAt;
        current.artifacts = [
          ...current.artifacts.filter((artifact) => artifact.nodeId !== nodeId),
          ...normalizeArtifacts(result?.artifacts, runId, nodeId),
        ];
        current.updatedAt = nodeRun.finishedAt;
        this._recomputeUsage(current);
        return current;
      });
      return;
    }
  }

  async _drive(runId, runtime) {
    runtime.runId = runId;
    runtime.loops = (this.store.getRun(runId)?.definitionSnapshot.edges ?? []).filter((edge) => edge.kind === "loop");
    while (true) {
      const run = this.store.getRun(runId);
      if (!this._isCurrent(runtime) || !run) return;
      if (TERMINAL_RUN_STATUSES.has(run.status)) {
        if (runtime.active.size) await this._waitForWake(runtime);
        else return;
        continue;
      }
      if (run.status === "paused" || run.status === "blocked") {
        if (runtime.active.size) await this._waitForWake(runtime);
        else return;
        continue;
      }
      const schedulable = run.status === "running"
        || WAITING_STATUSES.has(run.status)
        || run.status === "waiting_input"
        || run.status === "waiting_permission";
      if (!schedulable) return;
      if (run.status === "running") {
        const budgetError = this._budgetError(run);
        if (budgetError) {
          this._failRun(runId, Object.assign(new Error(budgetError.message), { code: budgetError.code }));
          return;
        }
        if (this._applyLoops(run, runtime)) continue;
        if (this._evaluateEdges(run)) {
          this._persist(runId, (current) => {
            this._evaluateEdges(current);
            current.updatedAt = iso(this.now());
            return current;
          });
          continue;
        }
        if (this._skipUnavailable(run)) {
          this._persist(runId, (current) => {
            this._skipUnavailable(current);
            current.updatedAt = iso(this.now());
            return current;
          });
          continue;
        }
      }
      const ready = (run.definitionSnapshot.nodes ?? [])
        .filter((node) => run.nodeRuns[node.id]?.status === "pending" && this._readiness(run, node.id).state === "ready")
        .map((node) => node.id);
      let started = false;
      while (ready.length && runtime.active.size < run.definitionSnapshot.maxParallel) {
        const nodeId = ready.shift();
        if (runtime.active.has(nodeId)) continue;
        runtime.active.add(nodeId);
        started = true;
        const execution = this._executeNode(runId, nodeId, runtime)
          .catch((error) => {
            this.store.logger?.error?.("chain node execution failed", { runId, nodeId, error: error.message });
          })
          .finally(() => {
            runtime.active.delete(nodeId);
            this._wake(runId);
          });
        void execution;
      }
      if (started) continue;
      if (runtime.active.size) {
        await this._waitForWake(runtime);
        continue;
      }
      if (Object.values(run.nodeRuns).some((nodeRun) => nodeRun.status === "failed")) {
        this._failRun(runId, run.error ?? new Error("节点执行失败"));
        continue;
      }
      if (Object.values(run.nodeRuns).every((nodeRun) => RESOLVED_NODE_STATUSES.has(nodeRun.status))) {
        this._finish(runId);
        continue;
      }
      // 等待人为/权限响应时没有可启动节点是正常状态，不能把它误判成依赖阻塞。
      if (run.status !== "running") return;
      this._persist(runId, (current) => {
        current.status = "blocked";
        current.blockedReason = { code: "DEPENDENCY_UNSATISFIED", message: "没有可执行节点，等待用户检查依赖" };
        current.error = errorRecord(Object.assign(new Error("依赖无法满足"), { code: "DEPENDENCY_UNSATISFIED" }));
        current.updatedAt = iso(this.now());
        return current;
      });
      return;
    }
  }

  _finish(runId) {
    const run = this.store.getRun(runId);
    const exits = exitNodeIds(run.definitionSnapshot)
      .filter((id) => run.nodeRuns[id]?.status === "succeeded");
    if (!exits.length) {
      this._failRun(runId, Object.assign(new Error("没有成功出口，无法生成成品"), {
        code: "NO_SUCCESSFUL_EXIT",
        details: { exitNodeIds: exitNodeIds(run.definitionSnapshot) },
      }));
      return;
    }
    const output = exits.length === 1
      ? clone(run.nodeRuns[exits[0]]?.output)
      : Object.fromEntries(exits.map((id) => [id, clone(run.nodeRuns[id]?.output)]));
    const report = validateSchemaValue(run.definitionSnapshot.outputSchema, output, { field: "output", code: "OUTPUT_SCHEMA_FAILED" });
    if (!report.valid) {
      const error = Object.assign(new Error("出口输出不符合链路 outputSchema"), {
        code: "OUTPUT_SCHEMA_FAILED",
        nodeId: exits.length === 1 ? exits[0] : null,
        details: report.errors,
      });
      this._failRun(runId, error);
      return;
    }
    this._persist(runId, (current) => {
      current.status = "succeeded";
      current.output = output;
      current.error = null;
      current.finishedAt = iso(this.now());
      current.updatedAt = current.finishedAt;
      this._recomputeUsage(current);
      return current;
    });
  }
}

module.exports = { ChainRunner, downstreamNodeIds, defaultSleep };
