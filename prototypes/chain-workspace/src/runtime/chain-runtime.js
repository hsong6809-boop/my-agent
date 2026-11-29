import { clone, createId, createRunSnapshot, isoNow } from "../core/models";
import { compilePrompt, validateNodeOutput } from "../core/prompt";
import { downstreamNodeIds, validateChain } from "../core/validation";
import { createEmptyDocument } from "./storage";

function createEmitter() {
  const listeners = new Set();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      for (const listener of listeners) listener(event);
    },
  };
}

export class ChainRuntime {
  constructor({ storage, executor, knownRoles = new Set(), maxParallel = 4, maxRunHistory = 20 }) {
    if (!storage || typeof storage.load !== "function" || typeof storage.save !== "function") throw new Error("ChainRuntime 需要存储适配器");
    if (!executor || typeof executor.execute !== "function") throw new Error("ChainRuntime 需要执行器");
    this.storage = storage;
    this.executor = executor;
    this.knownRoles = knownRoles;
    this.maxParallel = maxParallel;
    this.maxRunHistory = maxRunHistory;
    this.document = storage.load();
    this.events = createEmitter();
    this.controllers = new Map();
    this.pumping = new Set();
    this.storageError = null;
  }

  subscribe(listener) {
    return this.events.subscribe(listener);
  }

  listChains() {
    return [...this.document.chains].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getChain(chainId) {
    return clone(this.document.chains.find((chain) => chain.id === chainId) ?? null);
  }

  saveChain(chain) {
    const validation = validateChain(chain, { knownRoles: this.knownRoles, maxParallel: this.maxParallel });
    if (!validation.valid) {
      const error = new Error(validation.errors[0].message);
      error.code = "CHAIN_VALIDATION_FAILED";
      error.errors = validation.errors;
      throw error;
    }
    const next = { ...clone(chain), updatedAt: isoNow() };
    const index = this.document.chains.findIndex((item) => item.id === next.id);
    if (index >= 0) this.document.chains[index] = next;
    else this.document.chains.push(next);
    this._persist();
    this._publish("chain.saved", null);
    return clone(next);
  }

  deleteChain(chainId) {
    this.document.chains = this.document.chains.filter((chain) => chain.id !== chainId);
    this.document.runs = this.document.runs.filter((run) => run.chainId !== chainId);
    this._persist();
    this._publish("chain.deleted", null);
  }

  listRuns(chainId = null) {
    return this.document.runs
      .filter((run) => !chainId || run.chainId === chainId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone);
  }

  getRun(runId) {
    return clone(this.document.runs.find((run) => run.id === runId) ?? null);
  }

  startRun(chainId, input = {}) {
    const chain = this.getChain(chainId);
    if (!chain) throw new Error(`链路不存在: ${chainId}`);
    const validation = validateChain(chain, { knownRoles: this.knownRoles, maxParallel: this.maxParallel });
    if (!validation.valid) {
      const error = new Error(validation.errors[0].message);
      error.code = "CHAIN_VALIDATION_FAILED";
      error.errors = validation.errors;
      throw error;
    }
    const active = this.document.runs.find((run) => run.chainId === chainId && ["running", "paused", "waiting"].includes(run.status));
    if (active) throw new Error(`链路已有活动运行: ${active.id}`);
    const run = createRunSnapshot(chain, input);
    run.status = "running";
    run.startedAt = isoNow();
    run.updatedAt = run.startedAt;
    this.document.runs.push(run);
    this._persist();
    this._publish("run.started", run);
    this._pump(run.id);
    return clone(run);
  }

  pauseRun(runId) {
    const run = this._mutableRun(runId);
    if (run.status !== "running") return clone(run);
    run.status = "paused";
    run.updatedAt = isoNow();
    for (const node of run.chainSnapshot.nodes) {
      if (run.nodes[node.id].status === "running") run.nodes[node.id].status = "paused";
    }
    for (const [key, controller] of this.controllers) {
      if (key.startsWith(`${runId}:`)) controller.abort();
    }
    this._persist();
    this._publish("run.paused", run);
    return clone(run);
  }

  resumeRun(runId) {
    const run = this._mutableRun(runId);
    if (run.status !== "paused") return clone(run);
    run.status = "running";
    run.updatedAt = isoNow();
    for (const node of run.chainSnapshot.nodes) {
      if (run.nodes[node.id].status === "paused") {
        run.nodes[node.id].status = "pending";
        run.nodes[node.id].executionId = null;
      }
    }
    this._persist();
    this._publish("run.resumed", run);
    this._pump(runId);
    return clone(run);
  }

  cancelRun(runId) {
    const run = this._mutableRun(runId);
    if (["succeeded", "failed", "cancelled"].includes(run.status)) return clone(run);
    run.status = "cancelled";
    run.finishedAt = isoNow();
    run.updatedAt = run.finishedAt;
    for (const [key, controller] of this.controllers) {
      if (key.startsWith(`${runId}:`)) controller.abort();
    }
    for (const node of run.chainSnapshot.nodes) {
      if (["running", "paused", "pending"].includes(run.nodes[node.id].status)) {
        run.nodes[node.id].status = "cancelled";
        run.nodes[node.id].executionId = null;
        run.nodes[node.id].finishedAt = run.finishedAt;
      }
    }
    this._persist();
    this._publish("run.cancelled", run);
    return clone(run);
  }

  retryNode(runId, nodeId) {
    const run = this._mutableRun(runId);
    const node = run.chainSnapshot.nodes.find((item) => item.id === nodeId);
    if (!node) throw new Error(`节点不存在: ${nodeId}`);
    if (["running", "paused"].includes(run.status)) throw new Error("当前链路仍在运行，请先暂停或取消后再重试");
    if (!["failed", "cancelled", "succeeded"].includes(run.nodes[nodeId].status) && run.status !== "waiting") {
      throw new Error("只能重试失败、取消或已完成的节点");
    }

    for (const nodeRun of Object.values(run.nodes)) {
      if (nodeRun.status === "running") {
        nodeRun.status = "pending";
        nodeRun.executionId = null;
        nodeRun.finishedAt = null;
        nodeRun.error = null;
      }
    }
    for (const [key, controller] of this.controllers) {
      if (key.startsWith(`${runId}:`)) controller.abort();
    }
    if (run.status === "cancelled") {
      for (const nodeRun of Object.values(run.nodes)) {
        if (nodeRun.status === "cancelled") {
          nodeRun.status = "pending";
          nodeRun.executionId = null;
          nodeRun.finishedAt = null;
        }
      }
    }

    const affected = downstreamNodeIds(run.chainSnapshot, nodeId);
    for (const id of affected) {
      const previous = run.nodes[id];
      run.nodes[id] = {
        status: "pending",
        progress: 0,
        attempt: id === nodeId ? previous.attempt + 1 : 1,
        executionId: null,
        logs: [],
        output: null,
        error: null,
        usage: { elapsedMs: 0, tokens: 0, costUsd: 0 },
        startedAt: null,
        finishedAt: null,
      };
    }
    run.status = "running";
    run.waitingNodeId = null;
    run.finishedAt = null;
    run.updatedAt = isoNow();
    this._persist();
    this._publish("run.retried", run);
    this._pump(runId);
    return clone(run);
  }

  confirmReview(runId) {
    const run = this._mutableRun(runId);
    if (run.status !== "waiting" || !run.waitingNodeId) throw new Error("当前没有等待人工确认的验收节点");
    const nodeRun = run.nodes[run.waitingNodeId];
    nodeRun.status = "succeeded";
    nodeRun.progress = 100;
    nodeRun.output = { passed: true, manual: true, summary: "人工确认通过" };
    nodeRun.error = null;
    nodeRun.finishedAt = isoNow();
    run.waitingNodeId = null;
    run.status = "running";
    run.updatedAt = isoNow();
    this._persist();
    this._publish("run.review_confirmed", run);
    this._pump(runId);
    return clone(run);
  }

  setFailNodes(nodeIds) {
    if (typeof this.executor.setFailNodes === "function") this.executor.setFailNodes(nodeIds);
  }

  recoverInterruptedRuns() {
    let changed = false;
    for (const run of this.document.runs) {
      if (run.status !== "running") continue;
      run.status = "paused";
      run.updatedAt = isoNow();
      for (const node of run.chainSnapshot.nodes) {
        if (run.nodes[node.id].status === "running") {
          run.nodes[node.id].status = "paused";
          run.nodes[node.id].executionId = null;
        }
      }
      changed = true;
    }
    if (changed) {
      this._persist();
      this._publish("run.recovered", null);
    }
  }

  resetStorage() {
    this.document = createEmptyDocument();
    this.storageError = null;
    this._persist();
    this._publish("storage.reset", null);
  }

  _mutableRun(runId) {
    const run = this.document.runs.find((item) => item.id === runId);
    if (!run) throw new Error(`运行不存在: ${runId}`);
    return run;
  }

  _pump(runId) {
    if (this.pumping.has(runId)) return;
    this.pumping.add(runId);
    try {
      const run = this._mutableRun(runId);
      if (run.status !== "running") return;
      const runningCount = Object.values(run.nodes).filter((node) => node.status === "running").length;
      const capacity = Math.max(0, this.maxParallel - runningCount);
      const ready = run.chainSnapshot.nodes.filter((node) => {
        const nodeRun = run.nodes[node.id];
        return nodeRun.status === "pending" && node.dependsOn.every((id) => ["succeeded", "skipped"].includes(run.nodes[id]?.status));
      });
      for (const node of ready.slice(0, capacity)) void this._executeNode(runId, node);
      if (runningCount === 0 && ready.length === 0) this._settle(run);
    } finally {
      this.pumping.delete(runId);
    }
  }

  async _executeNode(runId, node) {
    const run = this._mutableRun(runId);
    const nodeRun = run.nodes[node.id];
    const controller = new AbortController();
    const executionId = createId("execution");
    const key = `${runId}:${executionId}`;
    let timedOut = false;
    let rejectTimeout;
    const timeoutMs = Math.max(1, Number(node.timeout) || 180) * 1000;
    const timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject; });
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectTimeout(Object.assign(new Error(`节点执行超时: ${node.timeout}s`), { code: "NODE_TIMEOUT" }));
    }, timeoutMs);
    this.controllers.set(key, controller);
    nodeRun.executionId = executionId;
    nodeRun.status = "running";
    nodeRun.startedAt = isoNow();
    nodeRun.updatedAt = isoNow();
    run.updatedAt = nodeRun.startedAt;
    this._log(run, node, "节点开始执行");
    this._persist();
    this._publish("node.started", run);

    const upstream = Object.fromEntries(node.dependsOn.map((id) => [id, run.nodes[id]?.output]));
    try {
      const prompt = compilePrompt(node.prompt, { goal: run.input.goal ?? run.chainSnapshot.goal, upstream });
      const execution = this.executor.execute({
        node,
        prompt,
        upstream,
        input: run.input,
        signal: controller.signal,
        onEvent: (event) => {
          const current = this._mutableRun(runId);
          if (current.nodes[node.id].executionId === executionId) this._onExecutorEvent(runId, node.id, event);
        },
      });
      const result = await Promise.race([execution, timeoutPromise]);
      const output = validateNodeOutput(result, node.outputSchema);
      if (node.role === "reviewer" && output.passed === false) {
        const error = new Error(output.issues?.length ? `验收未通过: ${output.issues.join("；")}` : "验收未通过");
        error.code = "REVIEW_REJECTED";
        throw error;
      }
      const current = this._mutableRun(runId);
      if (current.nodes[node.id].executionId !== executionId || current.status === "cancelled") return;
      const finished = current.nodes[node.id];
      finished.status = "succeeded";
      finished.progress = 100;
      finished.output = output;
      finished.error = null;
      finished.finishedAt = isoNow();
      finished.usage.elapsedMs = Date.now() - new Date(finished.startedAt).getTime();
      current.updatedAt = finished.finishedAt;
      this._log(current, node, "节点完成，输出已通过契约校验");
      this._persist();
      this._publish("node.succeeded", current);
      this._pump(runId);
    } catch (cause) {
      const error = timedOut ? Object.assign(new Error(`节点执行超时: ${node.timeout}s`), { code: "NODE_TIMEOUT" }) : cause;
      const current = this._mutableRun(runId);
      const finished = current.nodes[node.id];
      if (finished.executionId !== executionId) return;
      finished.error = { code: error.code ?? "NODE_EXECUTION_FAILED", message: error.message };
      finished.finishedAt = isoNow();
      finished.usage.elapsedMs = Date.now() - new Date(finished.startedAt).getTime();
      if (error.name === "AbortError" && current.status === "paused") {
        finished.status = "paused";
        finished.error = null;
      } else if (current.status === "cancelled") {
        finished.status = "cancelled";
      } else if (node.role === "reviewer") {
        finished.status = "failed";
        current.status = "waiting";
        current.waitingNodeId = node.id;
        this._log(current, node, `验收未通过: ${error.message}`);
      } else if (finished.attempt <= Number(node.retries ?? 0)) {
        finished.status = "pending";
        finished.progress = 0;
        finished.attempt += 1;
        finished.executionId = null;
        finished.error = null;
        finished.finishedAt = null;
        current.status = "running";
        current.finishedAt = null;
        this._log(current, node, `节点失败，准备第 ${finished.attempt} 次尝试: ${error.message}`);
        setTimeout(() => this._pump(runId), 200);
      } else {
        finished.status = "failed";
        current.status = "failed";
        current.finishedAt = isoNow();
        this._log(current, node, `节点失败: ${error.message}`);
      }
      current.updatedAt = finished.finishedAt ?? isoNow();
      this._persist();
      this._publish(finished.status === "failed" ? "node.failed" : "node.updated", current);
      if (current.status === "failed") this._publish("run.failed", current);
    } finally {
      clearTimeout(timeout);
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
    }
  }

  _onExecutorEvent(runId, nodeId, event) {
    const run = this._mutableRun(runId);
    const nodeRun = run.nodes[nodeId];
    if (event.type === "progress" && Number.isFinite(event.progress)) nodeRun.progress = Math.max(0, Math.min(100, event.progress));
    if (event.type === "log") this._log(run, run.chainSnapshot.nodes.find((node) => node.id === nodeId), event.text);
    run.updatedAt = isoNow();
    this._persist();
    this._publish("node.updated", run);
  }

  _settle(run) {
    const statuses = Object.values(run.nodes).map((node) => node.status);
    if (statuses.some((status) => status === "failed")) {
      run.status = "failed";
    } else if (statuses.every((status) => status === "succeeded" || status === "skipped")) {
      run.status = "succeeded";
    } else if (statuses.includes("cancelled")) {
      run.status = "cancelled";
    } else {
      run.status = "failed";
      run.error = { code: "CHAIN_DEADLOCK", message: "没有可执行节点，链路无法继续" };
    }
    run.finishedAt = isoNow();
    run.updatedAt = run.finishedAt;
    this._persist();
    this._publish(run.status === "succeeded" ? "run.succeeded" : "run.failed", run);
  }

  _log(run, node, text) {
    if (!node) return;
    run.nodes[node.id].logs.push({ id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, time: isoNow(), text });
  }

  _persist() {
    const active = this.document.runs.filter((run) => ["running", "paused", "waiting"].includes(run.status));
    const terminal = this.document.runs.filter((run) => !["running", "paused", "waiting"].includes(run.status));
    this.document.runs = [...active, ...terminal.slice(-this.maxRunHistory)];
    try {
      this.storage.save(this.document);
      this.storageError = null;
    } catch (error) {
      this.storageError = error;
      this._publish("storage.error", null);
    }
  }

  _publish(type, run) {
    this.events.emit({ type, run: run ? clone(run) : null, error: this.storageError });
  }
}
