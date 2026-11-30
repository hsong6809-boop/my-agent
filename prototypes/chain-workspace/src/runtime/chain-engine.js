import {
  ACTIVE_RUN_STATUSES,
  ChainDefinition,
  DEFAULT_MAX_PARALLEL,
  DEFAULT_NODE_TIMEOUT_MS,
  MAX_MAP_ITEMS,
  NodeRun,
  TERMINAL_RUN_STATUSES,
  clone,
  createId,
  isoNow,
} from "../core/chain-model.js";
import { evaluateCondition, validateValue } from "../core/chain-validation.js";

const WAITING_STATUSES = new Set(["waiting_input", "waiting_permission"]);
const SUCCESS_STATUSES = new Set(["succeeded", "skipped"]);

function abortError(message = "执行已取消") {
  const error = new Error(message);
  error.name = "AbortError";
  error.code = "EXECUTION_ABORTED";
  return error;
}

function normalizeError(error, fallbackCode = "NODE_EXECUTION_FAILED") {
  if (error instanceof Error) {
    return { code: error.code ?? fallbackCode, message: error.message, details: clone(error.details ?? null) };
  }
  return { code: fallbackCode, message: String(error), details: null };
}

function addUsage(target, source) {
  for (const key of ["tokens", "costUsd", "toolCalls", "elapsedMs"]) {
    target[key] = (target[key] ?? 0) + (Number(source?.[key]) || 0);
  }
  return target;
}

function readField(value, path) {
  if (typeof path !== "string" || !path) return undefined;
  return path.split(".").reduce((current, key) => {
    if (!key || ["__proto__", "prototype", "constructor"].includes(key)) return undefined;
    if (current === null || current === undefined || !Object.hasOwn(Object(current), key)) return undefined;
    return current[key];
  }, value);
}

function mapInput(mapping, value) {
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return clone(value);
  return Object.fromEntries(Object.entries(mapping).map(([key, source]) => [key, clone(readField(value, source))]));
}

function resultEnvelope(result) {
  if (result === undefined || result === null) return { output: null };
  if (typeof result !== "object" || Array.isArray(result)) return { output: result };
  const keys = ["output", "status", "artifacts", "logs", "usage", "error", "waitingFor", "details"];
  return keys.some((key) => Object.hasOwn(result, key)) ? result : { output: result };
}

function waitWithAbort(promise, signal, timeoutMs, timeoutCode) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        const error = new Error(`执行超时: ${timeoutMs}ms`);
        error.code = timeoutCode;
        reject(error);
      }, timeoutMs);
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then((value) => {
      cleanup();
      resolve(value);
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
}

export class ChainEngine {
  constructor({
    registry,
    executors = {},
    maxParallel = null,
    executionMode = "test",
    budgets = {},
    now = isoNow,
    idFactory = createId,
  } = {}) {
    if (!registry || typeof registry.createRun !== "function") throw new Error("ChainEngine 需要 ChainRegistry");
    if (maxParallel !== null && (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 16)) {
      throw new Error("maxParallel 必须是 1～16 的整数");
    }
    this.registry = registry;
    this.executors = new Map();
    this.maxParallel = maxParallel;
    this.executionMode = executionMode;
    this.budgets = { maxSubchainDepth: 8, ...budgets };
    this.now = now;
    this.idFactory = idFactory;
    this.listeners = new Set();
    this.states = new Map();
    for (const [type, executor] of Object.entries(executors)) this.registerExecutor(type, executor);
  }

  registerExecutor(type, executor) {
    const target = typeof executor === "function" ? executor : executor?.execute;
    if (typeof target !== "function") throw new Error(`执行器 ${type} 必须提供 execute`);
    this.executors.set(type, { execute: target.bind(executor), instance: executor });
    return this;
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw new Error("事件订阅者必须是函数");
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  on(type, listener) {
    return this.subscribe((event) => {
      if (event.type === type) listener(event);
    });
  }

  startRun(assetOrVersionId, input = {}, options = {}) {
    const run = this.registry.createRun(assetOrVersionId, input, {
      versionId: options.versionId,
      executionMode: options.executionMode ?? this.executionMode,
    });
    const state = this.ensureState(run);
    run.status = "running";
    run.startedAt = this.now();
    run.updatedAt = run.startedAt;
    this.emit("run.started", state);
    this.persist(state);
    this.audit(state, "run.started");
    this.pump(state);
    return clone(run);
  }

  startDefinition(definition, input = {}, options = {}) {
    const run = this.registry.createDefinitionRun(definition, input, {
      chainId: options.chainId ?? null,
      executionMode: options.executionMode ?? "test",
    });
    const state = this.ensureState(run);
    run.status = "running";
    run.startedAt = this.now();
    run.updatedAt = run.startedAt;
    this.emit("run.started", state);
    this.persist(state);
    this.audit(state, "run.started");
    this.pump(state);
    return clone(run);
  }

  async executeDefinition(definition, input = {}, options = {}) {
    const run = this.startDefinition(definition, input, options);
    return this.waitForRun(run.id);
  }

  async execute(assetOrVersionId, input = {}, options = {}) {
    const run = this.startRun(assetOrVersionId, input, options);
    return this.waitForRun(run.id);
  }

  async run(assetOrVersionId, input = {}, options = {}) {
    return this.execute(assetOrVersionId, input, options);
  }

  getRun(runId) {
    return this.registry.getRun(runId);
  }

  waitForRun(runId) {
    const state = this.states.get(runId);
    if (state) return state.completion.then(clone);
    const run = this.registry.getRun(runId);
    if (!run) return Promise.reject(new Error(`运行不存在: ${runId}`));
    return Promise.resolve(clone(run));
  }

  pauseRun(runId) {
    const state = this.requireState(runId);
    const { run } = state;
    if (!["running", "waiting_input", "waiting_permission"].includes(run.status)) return clone(run);
    state.pausedFrom = run.status;
    run.status = "paused";
    run.updatedAt = this.now();
    for (const nodeRun of Object.values(run.nodeRuns)) {
      if (nodeRun.status === "running") {
        nodeRun.status = "paused";
        nodeRun.executionId = null;
        nodeRun.finishedAt = null;
      }
    }
    for (const controller of state.controllers.values()) controller.abort();
    state.controllers.clear();
    this.emit("run.paused", state);
    this.persist(state);
    this.audit(state, "run.paused");
    return clone(run);
  }

  resumeRun(runId) {
    const state = this.requireState(runId);
    const { run } = state;
    if (run.status === "blocked") {
      for (const nodeRun of Object.values(run.nodeRuns)) {
        if (nodeRun.status === "blocked") nodeRun.status = "pending";
      }
      run.status = "running";
      run.error = null;
    } else if (run.status === "paused") {
      run.status = WAITING_STATUSES.has(state.pausedFrom) ? state.pausedFrom : "running";
      for (const nodeRun of Object.values(run.nodeRuns)) {
        if (nodeRun.status === "paused") {
          nodeRun.status = "pending";
          nodeRun.executionId = null;
          nodeRun.startedAt = null;
          nodeRun.finishedAt = null;
          nodeRun.error = null;
          nodeRun.output = null;
        }
      }
    } else {
      return clone(run);
    }
    state.pausedFrom = null;
    run.updatedAt = this.now();
    this.emit("run.resumed", state);
    this.persist(state);
    this.audit(state, "run.resumed");
    if (run.status === "running") this.pump(state);
    return clone(run);
  }

  cancelRun(runId) {
    const state = this.requireState(runId);
    const { run } = state;
    if (TERMINAL_RUN_STATUSES.has(run.status)) return clone(run);
    run.status = "cancelled";
    run.error = null;
    run.finishedAt = this.now();
    run.updatedAt = run.finishedAt;
    for (const controller of state.controllers.values()) controller.abort();
    state.controllers.clear();
    for (const nodeRun of Object.values(run.nodeRuns)) {
      if (["pending", "running", "paused", "waiting_input", "waiting_permission", "blocked"].includes(nodeRun.status)) {
        nodeRun.status = "cancelled";
        nodeRun.executionId = null;
        nodeRun.finishedAt = run.finishedAt;
      }
    }
    this.emit("run.cancelled", state);
    this.persist(state);
    this.audit(state, "run.cancelled");
    this.resolveState(state);
    return clone(run);
  }

  retryNode(runId, nodeId) {
    const state = this.requireState(runId);
    const { run } = state;
    if (ACTIVE_RUN_STATUSES.has(run.status) && !["failed", "cancelled", "blocked", "paused"].includes(run.status)) {
      throw new Error("活动运行不能手动重试");
    }
    if (!run.nodeRuns[nodeId]) throw new Error(`节点不存在: ${nodeId}`);
    if (!["failed", "cancelled", "blocked", "skipped"].includes(run.nodeRuns[nodeId].status)) {
      throw new Error("只能重试失败、取消、阻塞或跳过的节点");
    }
    for (const controller of state.controllers.values()) controller.abort();
    state.controllers.clear();
    const affected = this.downstreamNodeIds(run.definition, nodeId);
    for (const [id, nodeRun] of Object.entries(run.nodeRuns)) {
      if (affected.has(id) || nodeRun.status === "cancelled" || nodeRun.status === "blocked") {
        run.nodeRuns[id] = new NodeRun({ nodeId: id, attempt: nodeRun.attempt });
      }
    }
    run.artifacts = run.artifacts.filter((artifact) => !affected.has(artifact.nodeId));
    for (const edge of run.definition.edges ?? []) {
      if (edge.kind === "loop" && affected.has(edge.from)) delete run.loopIterations[edge.id];
    }
    run.status = "running";
    run.error = null;
    run.finishedAt = null;
    run.startedAt = run.startedAt ?? this.now();
    run.updatedAt = this.now();
    state.pausedFrom = null;
    state.resolved = false;
    state.completion = new Promise((resolve) => { state.resolve = resolve; });
    this.emit("run.retried", state, { nodeId });
    this.persist(state);
    this.audit(state, "run.retried", { nodeId });
    this.pump(state);
    return clone(run);
  }

  retry(runId, nodeId) {
    return this.retryNode(runId, nodeId);
  }

  submitInput(runId, nodeId, value, { executionId } = {}) {
    const state = this.requireState(runId);
    const { run } = state;
    const nodeRun = run.nodeRuns[nodeId];
    if (!nodeRun || !WAITING_STATUSES.has(nodeRun.status) || !WAITING_STATUSES.has(run.status)) {
      throw new Error("当前节点没有等待输入");
    }
    if (executionId !== undefined && executionId !== nodeRun.executionId) {
      throw new Error("提交所属 executionId 已失效");
    }
    const node = run.definition.nodes.find((item) => item.id === nodeId);
    const schemaErrors = validateValue(value, node.outputSchema ?? { type: "object" });
    if (schemaErrors.length) {
      const error = new Error(schemaErrors[0].message);
      error.code = "OUTPUT_SCHEMA_MISMATCH";
      error.details = schemaErrors;
      throw error;
    }
    nodeRun.submittedInput = clone(value);
    nodeRun.output = clone(value);
    nodeRun.status = "succeeded";
    nodeRun.executionId = null;
    nodeRun.error = null;
    nodeRun.finishedAt = this.now();
    nodeRun.usage.elapsedMs = Math.max(0, Date.now() - Date.parse(nodeRun.startedAt ?? nodeRun.finishedAt));
    this.log(state, nodeId, "已接收结构化输入");
    run.status = "running";
    run.waitingNodeId = null;
    run.updatedAt = this.now();
    this.emit("input.submitted", state, { nodeId });
    this.persist(state);
    this.audit(state, "run.input_submitted", { nodeId });
    this.applyLoops(state, nodeId);
    this.pump(state);
    return clone(run);
  }

  ensureState(run, { parentRunId = null, depth = 0 } = {}) {
    const existing = this.states.get(run.id);
    if (existing) return existing;
    let resolve;
    const completion = new Promise((done) => { resolve = done; });
    const state = {
      run,
      controllers: new Map(),
      pumping: false,
      completion,
      resolve,
      resolved: false,
      parentRunId,
      depth,
      pausedFrom: null,
    };
    this.states.set(run.id, state);
    return state;
  }

  requireState(runId) {
    const existing = this.states.get(runId);
    if (existing) return existing;
    const run = this.registry.getRun(runId);
    if (!run) throw new Error(`运行不存在: ${runId}`);
    return this.ensureState(run);
  }

  pump(state) {
    if (state.pumping || state.run.status !== "running") return;
    state.pumping = true;
    try {
      const { run } = state;
      const running = Object.values(run.nodeRuns).filter((nodeRun) => nodeRun.status === "running").length;
      const capacity = this.concurrency(run.definition) - running;
      if (capacity <= 0) return;
      const ready = [];
      const skipped = [];
      for (const node of run.definition.nodes) {
        const nodeRun = run.nodeRuns[node.id];
        if (nodeRun.status !== "pending") continue;
        const dependencies = this.dependencies(node, run.definition);
        if (!dependencies.every((id) => SUCCESS_STATUSES.has(run.nodeRuns[id]?.status))) continue;
        const conditions = (run.definition.edges ?? []).filter((edge) => edge.kind === "condition" && edge.to === node.id);
        if (!conditions.length) {
          ready.push(node);
          continue;
        }
        if (!conditions.every((edge) => TERMINAL_RUN_STATUSES.has(run.nodeRuns[edge.from]?.status)
          || run.nodeRuns[edge.from]?.status === "skipped")) continue;
        const context = this.context(state, node);
        if (conditions.some((edge) => evaluateCondition(edge.condition, {
          ...context,
          output: run.nodeRuns[edge.from]?.output,
        }))) ready.push(node);
        else skipped.push(node);
      }
      for (const node of skipped) {
        const nodeRun = run.nodeRuns[node.id];
        nodeRun.status = "skipped";
        nodeRun.finishedAt = this.now();
        this.log(state, node.id, "条件不满足，节点已跳过");
        this.emit("node.skipped", state, { nodeId: node.id });
      }
      for (const node of ready.slice(0, capacity)) void this.executeNode(state, node);
      if (run.status !== "running") return;
      const stillRunning = Object.values(run.nodeRuns).some((nodeRun) => nodeRun.status === "running");
      if (stillRunning || ready.length > capacity) return;
      if (Object.values(run.nodeRuns).every((nodeRun) => SUCCESS_STATUSES.has(nodeRun.status))) {
        this.succeed(state);
      } else if (Object.values(run.nodeRuns).some((nodeRun) => nodeRun.status === "cancelled")) {
        this.finish(state, "cancelled");
      } else if (Object.values(run.nodeRuns).some((nodeRun) => nodeRun.status === "pending")) {
        this.block(state);
      }
    } finally {
      state.pumping = false;
    }
  }

  async executeNode(state, node) {
    const { run } = state;
    const nodeRun = run.nodeRuns[node.id];
    if (run.status !== "running" || nodeRun.status !== "pending") return;
    const executionId = this.idFactory("execution");
    const controller = new AbortController();
    const key = executionId;
    nodeRun.executionId = executionId;
    nodeRun.status = "running";
    nodeRun.attempt += 1;
    nodeRun.startedAt = this.now();
    nodeRun.finishedAt = null;
    nodeRun.error = null;
    nodeRun.input = clone(this.nodeInput(state, node));
    run.updatedAt = nodeRun.startedAt;
    state.controllers.set(key, controller);
    this.emit("node.started", state, { nodeId: node.id, executionId });
    let timer;
    let timedOut = false;
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(abortError());
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    void aborted.catch(() => {});
    try {
      const inputErrors = validateValue(nodeRun.input, node.inputSchema ?? { type: "object" });
      if (inputErrors.length) {
        const error = new Error(inputErrors[0].message);
        error.code = "NODE_INPUT_SCHEMA_MISMATCH";
        error.details = inputErrors;
        throw error;
      }
      this.checkBudget(state);
      const context = this.context(state, node, { executionId, controller });
      let execution;
      if (node.type === "map") execution = this.executeMap(state, node, context);
      else if (node.type === "subchain") execution = this.executeSubchain(state, node, context);
      else {
        const executor = this.executors.get(node.type);
        if (executor) execution = executor.execute(node, nodeRun.input, context, controller.signal);
        else if (node.type === "input" || node.type === "human") {
          execution = Promise.resolve({
            status: node.type === "human" && node.config?.requirePermission ? "waiting_permission" : "waiting_input",
            details: { prompt: node.config?.description ?? node.name, fields: clone(node.config?.fields ?? []) },
          });
        } else execution = Promise.reject(new Error(`未注册 ${node.type} 执行器`));
      }
      const nodeTimeout = node.timeout ?? DEFAULT_NODE_TIMEOUT_MS;
      const elapsedMs = run.startedAt ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : 0;
      const remainingMs = this.budgets.maxDurationMs === undefined ? Infinity : this.budgets.maxDurationMs - elapsedMs;
      const timeoutMs = Math.min(nodeTimeout, remainingMs);
      const timeoutCode = remainingMs < nodeTimeout ? "DURATION_BUDGET_EXCEEDED" : "NODE_TIMEOUT";
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          const error = new Error(timeoutCode === "NODE_TIMEOUT" ? `节点执行超时: ${timeoutMs}ms` : "运行超过时长预算");
          error.code = timeoutCode;
          reject(error);
        }, Math.max(1, timeoutMs));
      });
      const result = resultEnvelope(await Promise.race([execution, timeoutPromise, aborted]));
      if (result.error) throw result.error;
      const waiting = WAITING_STATUSES.has(result.status)
        ? result.status
        : result.waitingFor === "permission"
          ? "waiting_permission"
          : result.waitingFor === "input" || result.waitingFor === "human"
            ? "waiting_input"
            : null;
      if (waiting) {
        if (run.nodeRuns[node.id].executionId !== executionId || run.status !== "running") return;
        run.nodeRuns[node.id].status = waiting;
        run.nodeRuns[node.id].details = clone(result.details ?? {});
        run.status = waiting;
        run.waitingNodeId = node.id;
        run.updatedAt = this.now();
        this.emit("node.waiting", state, { nodeId: node.id, executionId });
        this.persist(state);
        this.audit(state, "run.waiting", { nodeId: node.id, status: waiting });
        return;
      }
      const schemaErrors = validateValue(result.output, node.outputSchema ?? { type: "object" });
      if (schemaErrors.length) {
        const error = new Error(schemaErrors[0].message);
        error.code = "OUTPUT_SCHEMA_MISMATCH";
        error.details = schemaErrors;
        throw error;
      }
      if (run.nodeRuns[node.id].executionId !== executionId || run.status !== "running") return;
      const finished = run.nodeRuns[node.id];
      finished.status = "succeeded";
      finished.output = clone(result.output);
      finished.artifacts = clone(result.artifacts ?? []);
      finished.details = clone(result.details ?? {});
      finished.error = null;
      finished.finishedAt = this.now();
      finished.usage = addUsage(clone(finished.usage), clone(result.usage ?? {}));
      finished.usage.elapsedMs = Math.max(0, Date.now() - Date.parse(finished.startedAt));
      for (const log of result.logs ?? []) this.log(state, node.id, typeof log === "string" ? log : log.text ?? "执行日志");
      addUsage(run.usage, finished.usage);
      run.artifacts = run.artifacts.filter((artifact) => artifact.nodeId !== node.id);
      for (const artifact of finished.artifacts) run.artifacts.push({ nodeId: node.id, artifact: clone(artifact) });
      this.checkBudget(state);
      this.emit("node.succeeded", state, { nodeId: node.id, executionId });
      this.persist(state);
      this.applyLoops(state, node.id);
      this.pump(state);
    } catch (cause) {
      const error = timedOut
        ? { code: timeoutCode, message: cause?.message ?? "节点执行超时", details: null }
        : normalizeError(cause);
      if (run.nodeRuns[node.id].executionId !== executionId || run.status !== "running") return;
      if (controller.signal.aborted && cause?.name === "AbortError") return;
      const failed = run.nodeRuns[node.id];
      failed.error = error;
      failed.finishedAt = this.now();
      if (failed.attempt <= node.retries) {
        failed.status = "pending";
        failed.executionId = null;
        failed.error = null;
        failed.finishedAt = null;
        this.log(state, node.id, `第 ${failed.attempt} 次尝试失败，自动重试: ${error.message}`);
        this.emit("node.retry_scheduled", state, { nodeId: node.id, executionId, error });
        this.persist(state);
        this.pump(state);
      } else {
        failed.status = "failed";
        this.log(state, node.id, `节点失败: ${error.message}`);
        this.emit("node.failed", state, { nodeId: node.id, executionId, error });
        this.fail(state, error, node.id);
      }
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      if (state.controllers.get(key) === controller) state.controllers.delete(key);
    }
  }

  executeMap(state, node, context) {
    const config = node.config;
    const items = this.mapItems(state, node);
    if (!Array.isArray(items)) {
      const error = new Error("Map 列表来源必须解析为数组");
      error.code = "MAP_LIST_SOURCE";
      return Promise.reject(error);
    }
    if (items.length > Math.min(config.maxItems, MAX_MAP_ITEMS)) {
      const error = new Error(`Map 展开 ${items.length} 项，超过上限 ${Math.min(config.maxItems, MAX_MAP_ITEMS)}`);
      error.code = "MAP_LIMIT_EXCEEDED";
      return Promise.reject(error);
    }
    const results = new Array(items.length);
    const errors = [];
    const controllers = new Set();
    let cursor = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && !context.signal.aborted) {
        const index = cursor++;
        if (index >= items.length) return;
        const itemController = new AbortController();
        controllers.add(itemController);
        const onAbort = () => itemController.abort();
        context.signal.addEventListener("abort", onAbort, { once: true });
        this.emit("map.item.started", state, { nodeId: node.id, index });
        let child;
        try {
          child = this.startDetached(
            state,
            this.mapDefinition(state, node),
            config.itemInputMapping
              ? mapInput(config.itemInputMapping, { item: items[index], index, input: state.run.input })
              : { item: clone(items[index]), index, input: clone(state.run.input) },
            node.config.subflow?.chainVersionId ?? node.config.subflow?.versionId,
          );
          try {
            await waitWithAbort(child.completion, itemController.signal, config.timeout, "MAP_ITEM_TIMEOUT");
            if (child.run.status !== "succeeded") {
              const error = new Error(child.run.error?.message ?? "Map 子流程失败");
              error.code = "MAP_ITEM_FAILED";
              error.details = child.run.error;
              throw error;
            }
            results[index] = {
              index,
              status: "succeeded",
              output: clone(child.run.output),
              runId: child.run.id,
              usage: clone(child.run.usage),
              artifacts: clone(child.run.artifacts),
            };
            this.emit("map.item.succeeded", state, { nodeId: node.id, index, runId: child.run.id });
          } catch (error) {
            this.abortDetached(child);
            throw error;
          } finally {
            context.signal.removeEventListener("abort", onAbort);
          }
        } catch (cause) {
          if (context.signal.aborted) throw abortError();
          const error = normalizeError(cause, "MAP_ITEM_FAILED");
          errors.push({ index, ...error });
          results[index] = {
            index,
            status: "failed",
            error,
            usage: clone(child?.run.usage ?? {}),
            artifacts: clone(child?.run.artifacts ?? []),
          };
          this.emit("map.item.failed", state, { nodeId: node.id, index, error });
          if (config.failurePolicy === "fail-fast") {
            stopped = true;
            for (const controller of controllers) controller.abort();
          }
        } finally {
          controllers.delete(itemController);
        }
      }
    };
    const workers = Array.from({ length: Math.min(config.concurrency, items.length) }, () => worker());
    return Promise.all(workers).then(() => {
      if (context.signal.aborted) throw abortError();
      const failure = errors[0];
      if (failure && config.failurePolicy === "fail-fast") {
        const error = new Error(failure.message);
        error.code = failure.code;
        error.details = failure.details;
        throw error;
      }
      const successful = results.filter((result) => result?.status === "succeeded");
      const merged = this.mergeMapResults(config, results, items, successful);
      const usage = results.reduce((total, result) => addUsage(total, result?.usage ?? {}), {});
      const artifacts = successful.flatMap((result) => result.artifacts ?? []);
      return {
        output: merged,
        usage,
        artifacts,
        details: { total: items.length, succeeded: successful.length, failed: errors.length, errors, results },
      };
    });
  }

  async executeSubchain(state, node, context) {
    const versionId = node.config.chainVersionId ?? node.config.versionId;
    const version = this.registry.getVersion(versionId);
    if (!version) {
      const error = new Error(`子链路版本不存在: ${versionId}`);
      error.code = "SUBCHAIN_VERSION_NOT_FOUND";
      throw error;
    }
    const child = this.startDetached(state, version.definition, mapInput(node.config.inputMapping, context.input), versionId);
    try {
      await waitWithAbort(child.completion, context.signal, node.timeout, "SUBCHAIN_TIMEOUT");
      if (child.run.status !== "succeeded") {
        const error = new Error(child.run.error?.message ?? "子链路失败");
        error.code = "SUBCHAIN_FAILED";
        error.details = child.run.error;
        throw error;
      }
      return {
        output: mapInput(node.config.outputMapping, child.run.output),
        usage: clone(child.run.usage),
        artifacts: clone(child.run.artifacts),
        details: { childRunId: child.run.id, childVersionId: versionId },
      };
    } catch (error) {
      this.abortDetached(child);
      throw error;
    }
  }

  startDetached(parent, definition, input, versionId = null) {
    if (parent.depth + 1 > this.budgets.maxSubchainDepth) {
      const error = new Error("子链路深度超过预算");
      error.code = "SUBCHAIN_DEPTH_EXCEEDED";
      throw error;
    }
    const run = versionId
      ? this.registry.createRun(versionId, input, { executionMode: parent.run.executionMode })
      : this.registry.createDefinitionRun(definition, input, {
        chainId: parent.run.chainId,
        executionMode: parent.run.executionMode,
        parentRunId: parent.run.id,
      });
    run.parentRunId = parent.run.id;
    run.status = "running";
    run.startedAt = this.now();
    run.updatedAt = run.startedAt;
    const state = this.ensureState(run, { parentRunId: parent.run.id, depth: parent.depth + 1 });
    this.emit("run.started", state);
    this.persist(state);
    this.audit(state, "run.started", { parentRunId: parent.run.id });
    this.pump(state);
    return state;
  }

  abortDetached(state) {
    if (TERMINAL_RUN_STATUSES.has(state.run.status)) return;
    state.run.status = "cancelled";
    state.run.finishedAt = this.now();
    for (const controller of state.controllers.values()) controller.abort();
    state.controllers.clear();
    for (const nodeRun of Object.values(state.run.nodeRuns)) {
      if (["pending", "running", "paused", "blocked", "waiting_input", "waiting_permission"].includes(nodeRun.status)) {
        nodeRun.status = "cancelled";
        nodeRun.executionId = null;
        nodeRun.finishedAt = state.run.finishedAt;
      }
    }
    this.emit("run.cancelled", state);
    this.persist(state);
    this.audit(state, "run.cancelled", { parentRunId: state.parentRunId });
    this.resolveState(state);
  }

  mapDefinition(state, node) {
    const config = node.config;
    const subflow = config.subflow;
    if (isVersionRef(subflow)) {
      const version = this.registry.getVersion(subflow.versionId ?? subflow.chainVersionId);
      if (!version) {
        const error = new Error("Map 子链路版本不存在");
        error.code = "MAP_SUBFLOW_VERSION_NOT_FOUND";
        throw error;
      }
      return version.definition;
    }
    if (Array.isArray(subflow) && subflow.every((item) => typeof item === "string")) {
      return this.selectDefinition(state.run.definition, subflow);
    }
    if (Array.isArray(subflow) && subflow.every((item) => item && typeof item === "object")) {
      return new ChainDefinition({ name: `${node.name}-map`, inputSchema: {}, outputSchema: {}, nodes: subflow, edges: config.subflowEdges ?? [] });
    }
    if (subflow?.nodeId || subflow?.nodeIds) {
      return this.selectDefinition(state.run.definition, subflow.nodeIds ?? [subflow.nodeId]);
    }
    if (Array.isArray(subflow?.nodes)) return new ChainDefinition(subflow);
    const error = new Error("Map 子流程配置无效");
    error.code = "MAP_SUBFLOW_INVALID";
    throw error;
  }

  selectDefinition(definition, nodeIds) {
    const selected = new Set(nodeIds);
    return new ChainDefinition({
      name: `${definition.name}-subflow`,
      nodes: definition.nodes
        .filter((node) => selected.has(node.id))
        .map((node) => ({ ...clone(node), dependsOn: (node.dependsOn ?? []).filter((id) => selected.has(id)) })),
      edges: (definition.edges ?? []).filter((edge) => selected.has(edge.from) && selected.has(edge.to)),
      inputSchema: {},
      outputSchema: {},
    });
  }

  mapItems(state, node) {
    if (Array.isArray(node.config.items)) return clone(node.config.items);
    const source = node.config.listSource;
    if (typeof source === "string") {
      if (source.startsWith("input.")) return readField(state.run.input, source.slice(6));
      if (source.startsWith("nodes.")) {
        const upstream = this.nodeInput(state, node);
        const [, nodeId, ...rest] = source.split(".");
        return readField(upstream[nodeId], rest.join("."));
      }
      return readField(state.run.input, source);
    }
    const upstream = this.nodeInput(state, node);
    if (source?.nodeId) return readField(upstream[source.nodeId], source.path);
    return readField(state.run.input, source?.path);
  }

  mergeMapResults(config, results, items, successful) {
    if (config.mergeRule === "concat") return successful.flatMap((result) => Array.isArray(result.output) ? result.output : [result.output]);
    if (config.mergeRule === "object" || config.mergeRule === "keyed") {
      return Object.fromEntries(successful.map((result) => {
        const key = config.keyField ? readField(items[result.index], config.keyField) : result.index;
        return [String(key ?? result.index), result.output];
      }));
    }
    if (config.mergeRule === "collect") return results.map((result, index) => result ?? { index, status: "cancelled" });
    return successful.map((result) => result.output);
  }

  applyLoops(state, nodeId) {
    const { run } = state;
    const loops = (run.definition.edges ?? []).filter((edge) => edge.kind === "loop" && edge.from === nodeId);
    const triggered = [];
    for (const edge of loops) {
      const exit = evaluateCondition(edge.condition, { ...this.context(state, run.definition.nodes.find((node) => node.id === nodeId)), output: run.nodeRuns[nodeId]?.output });
      if (exit) continue;
      const iteration = (run.loopIterations[edge.id] ?? 0) + 1;
      if (iteration >= edge.maxIterations) {
        const error = { code: "LOOP_LIMIT_EXCEEDED", message: `Loop 达到最大次数 ${edge.maxIterations}`, details: { edgeId: edge.id, nodeId } };
        this.fail(state, error, nodeId);
        return;
      }
      run.loopIterations[edge.id] = iteration;
      triggered.push(edge);
    }
    if (!triggered.length) return;
    const forward = this.topologyEdges(run.definition).filter((edge) => edge.kind !== "loop");
    const affected = new Set();
    for (const edge of triggered) {
      for (const id of this.reachable(run.definition, edge.to, forward)) affected.add(id);
    }
    affected.add(nodeId);
    for (const id of affected) {
      const nodeRun = run.nodeRuns[id];
      if (!nodeRun) continue;
      if (nodeRun.executionId) state.controllers.get(nodeRun.executionId)?.abort();
      run.nodeRuns[id] = new NodeRun({ nodeId: id, attempt: nodeRun.attempt, logs: nodeRun.logs });
    }
    run.artifacts = run.artifacts.filter((artifact) => !affected.has(artifact.nodeId));
    run.updatedAt = this.now();
    this.emit("loop.iterated", state, { nodeId, edges: triggered.map((edge) => edge.id), iterations: clone(run.loopIterations) });
    this.persist(state);
  }

  topologyEdges(definition) {
    const edges = clone(definition.edges ?? []);
    for (const node of definition.nodes) {
      for (const dependency of node.dependsOn ?? []) {
        if (!edges.some((edge) => edge.from === dependency && edge.to === node.id && edge.kind === "dependency")) {
          edges.push({ id: `dependsOn:${dependency}:${node.id}`, from: dependency, to: node.id, kind: "dependency" });
        }
      }
    }
    return edges;
  }

  reachable(definition, start, edges = this.topologyEdges(definition)) {
    const result = new Set();
    const queue = [start];
    while (queue.length) {
      const id = queue.shift();
      if (result.has(id)) continue;
      result.add(id);
      for (const edge of edges) if (edge.from === id) queue.push(edge.to);
    }
    return result;
  }

  concurrency(definition) {
    return Math.min(this.maxParallel ?? 16, definition.maxParallel ?? DEFAULT_MAX_PARALLEL);
  }

  isMockExecution() {
    return this.executors.size > 0 && [...this.executors.values()].every((executor) => executor.instance?.executionMode === "mock");
  }

  dependencies(node, definition) {
    const ids = new Set(node.dependsOn ?? []);
    for (const edge of definition.edges ?? []) {
      if (edge.kind === "dependency" && edge.to === node.id) ids.add(edge.from);
    }
    return [...ids];
  }

  downstreamNodeIds(definition, nodeId) {
    return this.reachable(definition, nodeId);
  }

  nodeInput(state, node) {
    const ids = new Set(this.dependencies(node, state.run.definition));
    for (const edge of state.run.definition.edges ?? []) {
      if (edge.kind === "condition" && edge.to === node.id) ids.add(edge.from);
    }
    if (!ids.size) return clone(state.run.input);
    return Object.fromEntries([...ids].map((id) => [id, clone(state.run.nodeRuns[id]?.output ?? null)]));
  }

  context(state, node, { executionId = null, controller = null } = {}) {
    const upstream = this.nodeInput(state, node);
    const explicitIds = new Set([
      ...this.dependencies(node, state.run.definition),
      ...(state.run.definition.edges ?? [])
        .filter((edge) => edge.kind === "condition" && edge.to === node.id)
        .map((edge) => edge.from),
    ]);
    const nodes = Object.fromEntries([...explicitIds].map((id) => [id, { output: clone(state.run.nodeRuns[id]?.output ?? null) }]));
    const nodeRuns = Object.fromEntries([...explicitIds].map((id) => [id, clone(state.run.nodeRuns[id])]));
    return {
      runId: state.run.id,
      parentRunId: state.parentRunId,
      chainId: state.run.chainId,
      chainVersionId: state.run.chainVersionId,
      nodeId: node.id,
      attempt: state.run.nodeRuns[node.id].attempt,
      executionId,
      input: clone(state.run.input),
      upstream: clone(upstream),
      outputs: clone(upstream),
      nodes,
      nodeRuns,
      subchainDepth: state.depth,
      permissions: clone(node.permissions ?? []),
      signal: controller?.signal ?? null,
      emit: (event) => this.onExecutorEvent(state, node.id, executionId, event),
    };
  }

  onExecutorEvent(state, nodeId, executionId, event) {
    const { run } = state;
    const nodeRun = run.nodeRuns[nodeId];
    if (!nodeRun || executionId !== nodeRun.executionId || run.status !== "running") return;
    if (event.type === "log") this.log(state, nodeId, event.text ?? event.message ?? "执行日志");
    if (event.type === "progress") nodeRun.details = { ...nodeRun.details, progress: event.progress };
    if (event.type === "usage") addUsage(nodeRun.usage, event.usage);
    if (event.type === "artifact") {
      nodeRun.artifacts.push(clone(event.artifact));
      run.artifacts.push({ nodeId, artifact: clone(event.artifact) });
    }
    this.emit("node.event", state, { nodeId, executionId, event: clone(event) });
  }

  checkBudget(state) {
    const { run } = state;
    const elapsedMs = run.startedAt ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : 0;
    const limits = [
      ["maxTokens", run.usage.tokens, "TOKEN_BUDGET_EXCEEDED"],
      ["maxCostUsd", run.usage.costUsd, "COST_BUDGET_EXCEEDED"],
      ["maxToolCalls", run.usage.toolCalls, "TOOL_BUDGET_EXCEEDED"],
      ["maxDurationMs", elapsedMs, "DURATION_BUDGET_EXCEEDED"],
    ];
    for (const [key, value, code] of limits) {
      if (this.budgets[key] !== undefined && value > this.budgets[key]) {
        const error = { code, message: `运行超过 ${key} 预算`, details: { limit: this.budgets[key], actual: value } };
        this.fail(state, error);
        throw Object.assign(new Error(error.message), error);
      }
    }
  }

  succeed(state) {
    const { run } = state;
    if (Object.values(run.nodeRuns).some((nodeRun) => nodeRun.status === "cancelled")) {
      this.finish(state, "cancelled");
      return;
    }
    const edges = run.definition.edges ?? [];
    const sources = new Set(edges.filter((edge) => edge.kind !== "loop").map((edge) => edge.from));
    for (const node of run.definition.nodes) {
      for (const dependency of node.dependsOn ?? []) sources.add(dependency);
    }
    const terminals = run.definition.nodes.filter((node) => !sources.has(node.id) && SUCCESS_STATUSES.has(run.nodeRuns[node.id].status));
    run.output = terminals.length === 1
      ? clone(run.nodeRuns[terminals[0].id].output)
      : Object.fromEntries(terminals.map((node) => [node.id, clone(run.nodeRuns[node.id].output)]));
    const schemaErrors = validateValue(run.output, run.definition.outputSchema ?? { type: "object" });
    if (schemaErrors.length) {
      const error = { code: "OUTPUT_SCHEMA_MISMATCH", message: schemaErrors[0].message, details: schemaErrors };
      this.fail(state, error);
      return;
    }
    this.finish(state, "succeeded");
  }

  block(state) {
    const { run } = state;
    if (run.status !== "running") return;
    run.status = "blocked";
    run.error = { code: "CHAIN_DEADLOCK", message: "没有可执行节点，链路等待解除阻塞", details: null };
    run.updatedAt = this.now();
    for (const nodeRun of Object.values(run.nodeRuns)) if (nodeRun.status === "pending") nodeRun.status = "blocked";
    this.emit("run.blocked", state);
    this.persist(state);
    this.audit(state, "run.blocked");
  }

  fail(state, error, nodeId = null) {
    const { run } = state;
    if (TERMINAL_RUN_STATUSES.has(run.status)) return;
    run.status = "failed";
    run.error = clone(error);
    run.finishedAt = this.now();
    run.updatedAt = run.finishedAt;
    for (const controller of state.controllers.values()) controller.abort();
    state.controllers.clear();
    for (const nodeRun of Object.values(run.nodeRuns)) {
      if (["running", "paused", "waiting_input", "waiting_permission"].includes(nodeRun.status)) {
        nodeRun.status = "cancelled";
        nodeRun.executionId = null;
        nodeRun.finishedAt = run.finishedAt;
      }
    }
    this.emit("run.failed", state, { nodeId, error: clone(error) });
    this.persist(state);
    this.audit(state, "run.failed", { nodeId, code: error.code });
    this.resolveState(state);
  }

  finish(state, status) {
    const { run } = state;
    if (state.resolved) return;
    if (status === "succeeded" && Object.values(run.nodeRuns).some((nodeRun) => nodeRun.status === "cancelled")) status = "cancelled";
    run.status = status;
    run.finishedAt = this.now();
    run.updatedAt = run.finishedAt;
    run.usage.elapsedMs = run.startedAt ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : 0;
    this.emit(`run.${status}`, state);
    this.persist(state);
    this.audit(state, `run.${status}`);
    this.resolveState(state);
  }

  resolveState(state) {
    if (state.resolved) return;
    state.resolved = true;
    state.resolve(clone(state.run));
    queueMicrotask(() => {
      if (this.states.get(state.run.id) === state && TERMINAL_RUN_STATUSES.has(state.run.status)) this.states.delete(state.run.id);
    });
  }

  log(state, nodeId, text) {
    const nodeRun = state.run.nodeRuns[nodeId];
    if (!nodeRun) return;
    nodeRun.logs.push({ at: this.now(), text: String(text) });
  }

  persist(state) {
    this.registry.saveRun(state.run);
  }

  audit(state, action, details = {}) {
    this.registry.audit(action, state.run.id, { ...details, parentRunId: state.parentRunId });
  }

  emit(type, state, details = {}) {
    const event = {
      type,
      runId: state.run.id,
      parentRunId: state.parentRunId,
      nodeId: details.nodeId ?? null,
      executionId: details.executionId ?? null,
      at: this.now(),
      run: clone(state.run),
      ...clone(details),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
  }
}

function isVersionRef(value) {
  return Boolean(value && typeof value === "object" && (value.versionId || value.chainVersionId));
}

export function createChainEngine(options) {
  return new ChainEngine(options);
}
