const { EventEmitter } = require("events");
const { Logger } = require("../lib/logger");
const { EngineError, RuntimeError, errorRecord } = require("../runtime/errors");
const { clone, iso, transitionStep, transitionTask } = require("../runtime/models");
const { emptyUsage, normalizeUsage } = require("./subagent-store");
const { SUBAGENT_BEHAVIOR_CORE } = require("../prompts/subagent-core");

const CONTEXT_SCOPES = new Set(["task", "project", "agent"]);
const ACTIVE_STATUSES = new Set(["queued", "creating", "running", "waiting_permission"]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const TASK_STATUS_MAP = Object.freeze({
  queued: "queued",
  planning: "creating",
  running: "running",
  waiting_permission: "waiting_permission",
  paused: "paused",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
});

function forbidden(message = "无权访问该子 Agent") {
  return new RuntimeError("SUBAGENT_FORBIDDEN", message, { status: 403 });
}

function conflict(message) {
  return new RuntimeError("SUBAGENT_STATUS_CONFLICT", message, { status: 409 });
}

function principalMatches(pattern, principal) {
  return pattern === "*" || pattern === principal || (
    pattern.endsWith(":*") && principal.startsWith(pattern.slice(0, -1))
  );
}

function aclAllows(acl, actor) {
  const principals = [
    actor.ownerId && `user:${actor.ownerId}`,
    actor.tenantId && `tenant:${actor.tenantId}`,
    actor.projectId && `project:${actor.projectId}`,
    actor.agentId && `agent:${actor.agentId}`,
  ].filter(Boolean);
  if (acl.deny.some((pattern) => principals.some((principal) => principalMatches(pattern, principal)))) return false;
  return !acl.allow.length || acl.allow.some((pattern) => principals.some((principal) => principalMatches(pattern, principal)));
}

/** @param {Record<string, *>} [actor] @returns {Record<string, *>} */
function normalizeActor(actor = {}) {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) {
    throw new RuntimeError("INVALID_ACTOR", "actor 必须是对象", { status: 400 });
  }
  return {
    ...clone(actor),
    ownerId: actor.ownerId ?? null,
    tenantId: actor.tenantId ?? null,
    projectId: actor.projectId ?? null,
    agentId: actor.agentId ?? null,
    capabilities: Array.isArray(actor.capabilities) ? actor.capabilities : [],
  };
}

function assertRecordAccess(record, actor) {
  if (actor.projectId && record.projectId !== actor.projectId) throw forbidden("不能跨项目访问子 Agent");
  if (actor.allowedProjects && !actor.allowedProjects.includes(record.projectId)) throw forbidden("项目不在允许范围内");
  if (actor.allowedAgents && !actor.allowedAgents.includes(record.agentName)) throw forbidden("Agent 不在允许范围内");
  if (actor.contextScopes && !actor.contextScopes.includes(record.contextScope)) throw forbidden("上下文范围不在允许范围内");
  if (actor.ownerId && record.ownerId && record.ownerId !== actor.ownerId) throw forbidden("不能跨用户访问子 Agent");
  if (actor.tenantId && record.tenantId && record.tenantId !== actor.tenantId) throw forbidden("不能跨租户访问子 Agent");
  if (
    actor.agentId && record.parentAgentId && actor.agentId !== record.parentAgentId
    && !actor.capabilities.includes("agents:manage")
  ) throw forbidden("只能访问当前 Agent 的子任务");
  if (!aclAllows(record.acl, actor)) throw forbidden("ACL 拒绝访问该子 Agent");
}

function normalizeModel(model) {
  if (!model) return undefined;
  if (typeof model === "string") {
    const slash = model.indexOf("/");
    if (slash < 1 || slash === model.length - 1) {
      throw new RuntimeError("INVALID_MODEL", "模型必须使用 provider/model 格式", { status: 400 });
    }
    return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
  }
  if (typeof model.providerID !== "string" || typeof model.modelID !== "string") {
    throw new RuntimeError("INVALID_MODEL", "模型需要 providerID 和 modelID", { status: 400 });
  }
  return clone(model);
}

function parseResult(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return { summary: text, changedFiles: [], verification: { commands: [], status: "not_run" } };
}

function validateResult(result) {
  const missing = [];
  if (typeof result?.summary !== "string" || !result.summary.trim()) missing.push("summary");
  if (!Array.isArray(result?.changedFiles) || result.changedFiles.some((item) => typeof item !== "string")) {
    missing.push("changedFiles");
  }
  const verification = result?.verification;
  if (!verification || typeof verification !== "object" || !Array.isArray(verification.commands)) {
    missing.push("verification.commands");
  }
  if (!["passed", "failed", "skipped", "not_run"].includes(verification?.status)) missing.push("verification.status");
  return {
    valid: missing.length === 0,
    ready: missing.length === 0 && verification?.status === "passed",
    testsPassed: verification?.status === "passed",
    missing,
  };
}

function sumUsage(records) {
  const total = emptyUsage();
  for (const record of records) {
    for (const usage of [record.usage, ...(record.attempts ?? []).map((attempt) => attempt.usage)]) {
      const normalized = normalizeUsage(usage);
      for (const key of Object.keys(total)) total[key] += normalized[key];
    }
  }
  total.totalTokens = total.inputTokens + total.outputTokens;
  return total;
}

function addUsage(left, right) {
  const total = emptyUsage();
  for (const key of Object.keys(total)) total[key] = (Number(left?.[key]) || 0) + (Number(right?.[key]) || 0);
  total.totalTokens = total.inputTokens + total.outputTokens;
  return total;
}

class Orchestrator extends EventEmitter {
  /**
   * @param {object} options
   * @param {*} [options.store]
   * @param {*} [options.runner]
   * @param {*} [options.engine]
   * @param {*} [options.subagentStore]
   * @param {*} [options.scheduler]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   * @param {() => number} [options.now]
   */
  constructor({ store, runner, engine, subagentStore, scheduler = null, logger = new Logger({ level: "error" }), now = Date.now } = {}) {
    super();
    if (!store || !runner || !engine || typeof engine.request !== "function") {
      throw new RuntimeError("INVALID_CONFIG", "Orchestrator 需要 store、runner 和 engine.request", { status: 400 });
    }
    if (!subagentStore) throw new RuntimeError("INVALID_CONFIG", "Orchestrator 需要 subagentStore", { status: 400 });
    this.store = store;
    this.runner = runner;
    this.engine = engine;
    this.subagentStore = subagentStore;
    this.scheduler = scheduler;
    this.logger = logger.child ? logger.child({ component: "orchestrator" }) : logger;
    this.now = now;
    this.pending = new Map();
    this.launches = new Map();
    this.onTaskEvent = (event) => this._onTaskEvent(event);
    this.runner.on?.("task.updated", this.onTaskEvent);
    this.runner.on?.("task.planning", this.onTaskEvent);
    this.runner.on?.("task.running", this.onTaskEvent);
    this.runner.on?.("task.succeeded", this.onTaskEvent);
    this.runner.on?.("task.failed", this.onTaskEvent);
    this.runner.on?.("task.paused", this.onTaskEvent);
    this.runner.on?.("task.resumed", this.onTaskEvent);
    this.runner.on?.("budget.updated", this.onTaskEvent);
    this.runner.on?.("permission.requested", this.onTaskEvent);
  }

  _emit(type, record) {
    this.emit(type, { subagentId: record.id, parentTaskId: record.parentTaskId, subagent: clone(record) });
  }

  async _request(method, path, body, context = {}) {
    const response = await this.engine.request(method, path, body, context);
    if (!response || typeof response.ok !== "boolean") {
      throw new EngineError("引擎返回了无效响应", { details: { path } });
    }
    if (!response.ok) {
      throw new EngineError(response.data?.message ?? response.data?.error?.message ?? `引擎请求失败: ${path}`, {
        details: { status: response.status, path, data: clone(response.data) },
      });
    }
    return response.data;
  }

  async listSubagents(actor = {}) {
    const identity = normalizeActor(actor);
    const data = await this._request("GET", "/agent", undefined, { projectId: identity.projectId });
    const definitions = Array.isArray(data) ? data : data?.agents;
    if (!Array.isArray(definitions)) throw new EngineError("Agent 目录格式无效");
    return definitions
      .filter((agent) => agent?.mode === "subagent" && agent.hidden !== true && agent.status !== "disabled")
      .filter((agent) => !identity.allowedAgents || identity.allowedAgents.includes(agent.name))
      .filter((agent) => aclAllows(agent.acl ?? { allow: [], deny: [] }, identity))
      .map((agent) => clone(agent));
  }

  _resolveAgent(agentName, identity) {
    return this.listSubagents(identity).then((agents) => {
      const agent = agents.find((item) => item.name === agentName);
      if (!agent) throw new RuntimeError("SUBAGENT_NOT_FOUND", `子 Agent 不存在或不可用: ${agentName}`, { status: 404 });
      return agent;
    });
  }

  /**
   * @param {Record<string, *>} input
   * @param {{ projectId: string, agentName: string, actor: Record<string, *>, contextScope?: string, parentAgentId?: string | null }} context
   */
  _context(input, { projectId, agentName, actor, contextScope }) {
    const scope = contextScope ?? input?.contextScope ?? "task";
    if (!CONTEXT_SCOPES.has(scope)) throw new RuntimeError("INVALID_CONTEXT_SCOPE", "contextScope 必须是 task、project 或 agent", { status: 400 });
    if (actor.contextScopes && !actor.contextScopes.includes(scope)) throw forbidden("上下文范围不在允许范围内");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new RuntimeError("INVALID_CONTEXT", "context 必须是对象", { status: 400 });
    }
    if ("history" in input || "messages" in input) {
      throw new RuntimeError("INVALID_CONTEXT", "不能向子 Agent 注入父会话历史", { status: 400 });
    }
    const checkpoint = input.checkpoint ?? null;
    if (checkpoint?.projectId && checkpoint.projectId !== projectId) throw forbidden("checkpoint 属于其他项目");
    const allowedMemoryScopes = scope === "task" ? [] : [scope];
    const requestedScopes = input.allowedMemoryScopes ?? allowedMemoryScopes;
    if (!Array.isArray(requestedScopes) || requestedScopes.some((item) => !allowedMemoryScopes.includes(item))) {
      throw new RuntimeError("INVALID_CONTEXT_SCOPE", "请求了不允许共享的记忆范围", { status: 400 });
    }
    if (input.memories !== undefined && !Array.isArray(input.memories)) {
      throw new RuntimeError("INVALID_CONTEXT", "memories 必须是对象数组", { status: 400 });
    }
    const memories = (input.memories ?? []).map((memory) => {
      if (!memory || typeof memory !== "object" || Array.isArray(memory)) {
        throw new RuntimeError("INVALID_CONTEXT", "memories 必须是对象数组", { status: 400 });
      }
      if (!requestedScopes.includes(memory.scope)) return null;
      if (memory.scope === "project" && memory.projectId !== projectId) return null;
      if (memory.scope === "agent" && (memory.agentId !== agentName || memory.projectId !== projectId)) return null;
      if (memory.agentId && memory.agentId !== agentName) return null;
      if (memory.ownerId && actor.ownerId && memory.ownerId !== actor.ownerId) return null;
      if (memory.tenantId && actor.tenantId && memory.tenantId !== actor.tenantId) return null;
      const childActor = { ...actor, agentId: agentName, projectId, ownerId: actor.ownerId ?? memory.ownerId };
      if (!aclAllows(memory.acl ?? { allow: [], deny: [] }, childActor)) return null;
      if (memory.sensitivity && memory.sensitivity !== "normal") {
        const allow = memory.acl?.allow ?? [];
        if (!allow.some((pattern) => principalMatches(pattern, `agent:${agentName}`))) return null;
      }
      return clone(memory);
    }).filter(Boolean);
    return { scope, checkpoint: clone(checkpoint), memories };
  }

  _prompt(prompt, context) {
    return [
      SUBAGENT_BEHAVIOR_CORE,
      `# Delegated task\n${prompt}`,
      `# Context scope\n${context.scope}; parent session history is not included.`,
      context.checkpoint ? `# Relevant checkpoint\n${JSON.stringify(context.checkpoint)}` : "",
      context.memories.length ? `# Allowed memories\n${JSON.stringify(context.memories)}` : "",
      '# Result contract\nReturn JSON with summary, changedFiles, and verification: {"commands":[],"status":"passed|failed|skipped|not_run"}.',
    ].filter(Boolean).join("\n\n");
  }

  async delegate(input, actor = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new RuntimeError("INVALID_DELEGATION", "委派参数必须是对象", { status: 400 });
    }
    const identity = normalizeActor(actor);
    const parent = this.store.get(input.parentTaskId);
    if (!parent) throw new RuntimeError("TASK_NOT_FOUND", `父任务不存在: ${input.parentTaskId}`, { status: 404 });
    if (identity.projectId && parent.projectId !== identity.projectId) throw forbidden("不能跨项目委派子任务");
    if (
      identity.agentId && parent.agent && identity.agentId !== parent.agent
      && !identity.capabilities.includes("agents:manage")
    ) throw forbidden("只能委派当前 Agent 的任务");
    const parentSessionId = input.parentSessionId ?? parent.sessionId;
    if (!parentSessionId) throw new RuntimeError("INVALID_DELEGATION", "父任务没有可用 sessionId", { status: 400 });
    if (parent.sessionId && parentSessionId !== parent.sessionId) throw forbidden("parentSessionId 与父任务不匹配");
    if (typeof input.agentName !== "string" || !input.agentName.trim()) {
      throw new RuntimeError("INVALID_DELEGATION", "agentName 不能为空", { status: 400 });
    }
    if (typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new RuntimeError("INVALID_DELEGATION", "prompt 不能为空", { status: 400 });
    }
    const timeoutMs = input.timeoutMs ?? parent.stepTimeoutMs ?? parent.budget?.maxDurationMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RuntimeError("INVALID_DELEGATION", "timeoutMs 必须是正整数", { status: 400 });
    }
    const agent = await this._resolveAgent(input.agentName, identity);
    const context = this._context(input.context ?? {}, {
      projectId: parent.projectId,
      agentName: agent.name,
      parentAgentId: parent.agent,
      actor: identity,
      contextScope: input.contextScope,
    });
    const active = this.subagentStore.list({ parentTaskId: parent.id, projectId: parent.projectId })
      .filter((item) => ACTIVE_STATUSES.has(item.status)).length;
    const limit = parent.budget?.maxSubagentConcurrency ?? 2;
    if (active >= limit) {
      throw new RuntimeError("CONCURRENCY_LIMIT", `子 Agent 并发达到上限: ${limit}`, {
        status: 409,
        details: { limit },
      });
    }
    const childBudget = this._childBudget(parent, timeoutMs, active);
    const record = this.subagentStore.create({
      projectId: parent.projectId,
      budgetReservation: {
        maxTokens: childBudget.maxTokens,
        maxCostUsd: childBudget.maxCostUsd,
      },
      ownerId: identity.ownerId,
      tenantId: identity.tenantId,
      parentTaskId: parent.id,
      parentSessionId,
      parentAgentId: parent.agent ?? identity.agentId ?? null,
      agentName: agent.name,
      prompt: input.prompt,
      contextScope: context.scope,
      context,
      acl: input.acl ?? agent.acl,
      status: "queued",
    });
    this._emit("subagent.created", record);
    const launch = this._launch(record, { input, parent, agent, context, timeoutMs, childBudget })
      .catch((error) => {
        this.logger.error("subagent launch failed", { subagentId: record.id, error: error.message });
      })
      .finally(() => {
        this.launches.delete(record.id);
      });
    this.launches.set(record.id, launch);
    return this.subagentStore.get(record.id);
  }

  async waitFor(id, { timeoutMs = 60_000 } = {}) {
    const launch = this.launches.get(id);
    if (launch) {
      let timer;
      try {
        await Promise.race([
          launch,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new RuntimeError("SUBAGENT_TIMEOUT", "等待子 Agent 完成超时", { status: 408 })),
              timeoutMs,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    const record = this.subagentStore.get(id);
    if (!record) throw new RuntimeError("SUBAGENT_NOT_FOUND", `子 Agent 不存在: ${id}`, { status: 404 });
    return record;
  }

  async _launch(record, { input, parent, agent, context, timeoutMs, childBudget }) {
    let childTask;
    try {
      const model = normalizeModel(input.model ?? agent.model ?? parent.model);
      const title = String(input.title ?? `${agent.name}: ${record.prompt.slice(0, 60)}`);
      childTask = this.store.create({
        projectId: parent.projectId,
        title,
        goal: record.prompt,
        agent: agent.name,
        model,
        status: "queued",
        stepTimeoutMs: timeoutMs,
        budget: childBudget,
        trigger: { type: "subagent", parentTaskId: parent.id, parentSessionId: record.parentSessionId, subagentId: record.id },
        plan: {
          steps: [{
            id: "delegate",
            title: `${agent.name} task`,
            instructions: this._prompt(record.prompt, context),
            dependsOn: [],
            retry: { maxAttempts: 1, backoffMs: 0, maxBackoffMs: 0 },
          }],
        },
      });
      record = this.subagentStore.setStatus(record.id, "creating", { childTaskId: childTask.id });
      const session = await this._request("POST", "/session", { title, parentID: record.parentSessionId }, { projectId: parent.projectId });
      if (!session?.id) throw new EngineError("创建子会话失败：引擎未返回 session id");
      if (this.subagentStore.get(record.id)?.status === "cancelled") {
        await this.engine.abortSession(session.id, { projectId: parent.projectId }).catch(() => {});
        this.store.update(childTask.id, (task) => ({ ...transitionTask(task, "cancelled"), sessionId: session.id }));
        return this.subagentStore.get(record.id);
      }
      childTask = this.store.update(childTask.id, (task) => ({ ...task, sessionId: session.id }));
      record = this.subagentStore.setStatus(record.id, "queued", { childSessionId: session.id });
      this._emit("subagent.updated", record);
      let pending;
      if (this.scheduler) {
        const queued = this.scheduler.enqueue(childTask.id);
        pending = queued ? this.scheduler.waitFor(childTask.id) : Promise.resolve(this.store.get(childTask.id));
      } else {
        pending = Promise.resolve(this.runner.run(childTask.id));
      }
      this.pending.set(record.id, pending);
      try {
        const finished = await pending;
        this._syncTask(finished ?? this.store.get(childTask.id));
      } finally {
        this.pending.delete(record.id);
      }
    } catch (error) {
      const failure = errorRecord(error);
      if (childTask) {
        const task = this.store.get(childTask.id);
        if (task && !["succeeded", "failed", "cancelled"].includes(task.status)) {
          this.store.update(task.id, (current) => ({
            ...current,
            status: "failed",
            error: failure,
            updatedAt: iso(this.now()),
          }));
        }
      }
      if (this.subagentStore.get(record.id)?.status !== "cancelled") {
        record = this.subagentStore.setStatus(record.id, "failed", { error: failure });
        this._emit("subagent.failed", record);
      }
    }
    this._updateParentSummary(record.parentTaskId);
    return this.subagentStore.get(record.id);
  }

  _onTaskEvent(event) {
    if (event?.task) this._syncTask(event.task);
  }

  _syncTask(task) {
    if (!task?.id) return;
    const record = this.subagentStore.list({ childTaskId: task.id })[0];
    if (!record || ["succeeded", "failed", "cancelled"].includes(record.status)) return;
    const status = TASK_STATUS_MAP[task.status];
    if (!status) return;
    const step = [...(task.plan?.steps ?? [])].reverse().find((item) => item.status === "succeeded");
    const result = step ? parseResult(step.result) : record.result;
    const updated = this.subagentStore.setStatus(record.id, status, {
      usage: normalizeUsage(task.budget?.usage),
      result,
      validation: result ? validateResult(result) : null,
      error: task.error ?? null,
      ...(status === "succeeded" || status === "failed" || status === "cancelled" ? { finishedAt: iso(this.now()) } : {}),
    });
    this._emit(status === "succeeded" ? "subagent.succeeded" : status === "failed" ? "subagent.failed" : "subagent.updated", updated);
    if (["succeeded", "failed", "cancelled"].includes(status)) this._updateParentSummary(record.parentTaskId);
  }

  _descendants(parentTaskId) {
    const records = this.subagentStore.list();
    const byParent = new Map();
    for (const record of records) {
      const siblings = byParent.get(record.parentTaskId) ?? [];
      siblings.push(record);
      byParent.set(record.parentTaskId, siblings);
    }
    const result = [];
    const visited = new Set([parentTaskId]);
    const visit = (id) => {
      for (const record of byParent.get(id) ?? []) {
        if (visited.has(record.id)) continue;
        visited.add(record.id);
        result.push(record);
        visit(record.childTaskId);
      }
    };
    visit(parentTaskId);
    return result;
  }

  _childBudget(parent, timeoutMs, activeSiblings = 0) {
    const budget = { ...clone(parent.budget), usage: undefined, maxDurationMs: timeoutMs };
    const own = normalizeUsage(parent.budget?.usage);
    const descendants = this._descendants(parent.id);
    const children = sumUsage(descendants);
    const reserved = descendants.reduce((total, item) => {
      const childTask = item.childTaskId ? this.store.get(item.childTaskId) : null;
      if (childTask && TERMINAL_STATUSES.has(childTask.status)) return total;
      const childUsage = normalizeUsage(childTask?.budget?.usage ?? item.usage);
      const spentTokens = childUsage.inputTokens + childUsage.outputTokens;
      total.tokens += Math.max(0, (Number(item.budgetReservation?.maxTokens) || 0) - spentTokens);
      total.costUsd += Math.max(0, (Number(item.budgetReservation?.maxCostUsd) || 0) - childUsage.costUsd);
      return total;
    }, { tokens: 0, costUsd: 0 });
    const spentTokens = own.inputTokens + own.outputTokens + children.inputTokens + children.outputTokens + reserved.tokens;
    const tokenLimit = Number(parent.budget?.maxTokens);
    if (Number.isFinite(tokenLimit) && tokenLimit >= 0) {
      const remaining = tokenLimit - spentTokens;
      if (remaining <= 0) {
        throw new RuntimeError("BUDGET_EXCEEDED", "父任务 token 预算已耗尽，无法继续委派子 Agent", {
          status: 409,
          details: { limit: tokenLimit, used: spentTokens },
        });
      }
      budget.maxTokens = remaining;
    }
    const costLimit = Number(parent.budget?.maxCostUsd);
    if (Number.isFinite(costLimit) && costLimit >= 0) {
      const spentCost = own.costUsd + children.costUsd + reserved.costUsd;
      const remaining = costLimit - spentCost;
      if (remaining <= 0) {
        throw new RuntimeError("BUDGET_EXCEEDED", "父任务成本预算已耗尽，无法继续委派子 Agent", {
          status: 409,
          details: { limit: costLimit, used: spentCost },
        });
      }
      budget.maxCostUsd = remaining;
    }
    const availableSlots = Math.max(1, (parent.budget?.maxSubagentConcurrency ?? 2) - activeSiblings);
    if (Number.isFinite(tokenLimit) && tokenLimit >= 0) budget.maxTokens = Math.floor((Number(budget.maxTokens) || 0) / availableSlots);
    if (Number.isFinite(costLimit) && costLimit >= 0) budget.maxCostUsd = (Number(budget.maxCostUsd) || 0) / availableSlots;
    return budget;
  }

  _updateParentSummary(parentTaskId, visited = new Set()) {    if (visited.has(parentTaskId)) return;
    visited.add(parentTaskId);
    const parent = this.store.get(parentTaskId);
    if (!parent) return;
    const children = this._descendants(parentTaskId);
    const subagentUsage = sumUsage(children);
    const totalUsage = addUsage(parent.budget?.usage, subagentUsage);
    const childSessionIds = children.map((item) => item.childSessionId).filter(Boolean);
    const previous = parent.subagentSummary;
    if (previous && JSON.stringify(previous) === JSON.stringify({ subagentUsage, totalUsage, childSessionIds })) return;
    this.store.update(parentTaskId, (task) => ({
      ...task,
      subagentUsage,
      totalUsage,
      childSessionIds,
      subagentSummary: { subagentUsage, totalUsage, childSessionIds },
    }));
    const link = this.subagentStore.list({ childTaskId: parentTaskId })[0];
    if (link) this._updateParentSummary(link.parentTaskId, visited);
  }

  list(filters = {}, actor = {}) {
    const identity = normalizeActor(actor);
    return this.subagentStore.list(filters).filter((record) => {
      try {
        assertRecordAccess(record, identity);
        return true;
      } catch {
        return false;
      }
    });
  }

  get(id, actor = {}) {
    const record = this.subagentStore.get(id);
    if (!record) throw new RuntimeError("SUBAGENT_NOT_FOUND", `子 Agent 不存在: ${id}`, { status: 404 });
    assertRecordAccess(record, normalizeActor(actor));
    return record;
  }

  async children(parentSessionId, actor = {}) {
    if (typeof parentSessionId !== "string" || !parentSessionId) {
      throw new RuntimeError("INVALID_SESSION", "parentSessionId 不能为空", { status: 400 });
    }
    const identity = normalizeActor(actor);
    const known = this.subagentStore.list({ parentSessionId });
    if (identity.projectId && known.length) {
      const accessible = known.filter((record) => {
        try {
          assertRecordAccess(record, identity);
          return true;
        } catch {
          return false;
        }
      });
      if (!accessible.length) throw forbidden("不能跨项目读取子会话");
    }
    const data = await this._request("GET", `/session/${encodeURIComponent(parentSessionId)}/children`, undefined, { projectId: identity.projectId });
    const sessions = Array.isArray(data) ? data : data?.children;
    if (!Array.isArray(sessions)) throw new EngineError("children 响应格式无效");
    return sessions.filter((session) => {
      if (session.parentID && session.parentID !== parentSessionId) return false;
      if (identity.projectId && session.projectID && session.projectID !== identity.projectId) return false;
      return aclAllows(session.acl ?? { allow: [], deny: [] }, identity);
    }).map(clone);
  }

  async cancel(id, actor = {}) {
    const record = this.get(id, actor);
    if (["succeeded", "failed", "cancelled"].includes(record.status)) return record;
    const task = record.childTaskId ? this.store.get(record.childTaskId) : null;
    if (task && !["succeeded", "failed", "cancelled"].includes(task.status)) {
      if (typeof this.runner.pause === "function") await this.runner.pause(task.id);
      else if (record.childSessionId) await this.engine.abortSession(record.childSessionId);
      const paused = this.store.get(task.id);
      if (paused && !["succeeded", "failed", "cancelled"].includes(paused.status)) {
        this.store.update(task.id, (current) => {
          const next = transitionTask(current, "cancelled", { at: this.now() });
          next.plan.steps = next.plan.steps.map((step) => (
            ["pending", "running", "waiting_permission"].includes(step.status)
              ? transitionStep(step, "cancelled")
              : step
          ));
          return next;
        });
      }
    }
    const cancelled = this.subagentStore.setStatus(id, "cancelled", { finishedAt: iso(this.now()) });
    this._emit("subagent.cancelled", cancelled);
    this._updateParentSummary(record.parentTaskId);
    return cancelled;
  }

  async retry(id, actor = {}, options = {}) {
    const record = this.get(id, actor);
    if (!["failed", "cancelled"].includes(record.status)) conflict("只有失败或取消的子 Agent 可以重试");
    const identity = normalizeActor(actor);
    const agent = await this._resolveAgent(record.agentName, identity);
    const parent = this.store.get(record.parentTaskId);
    if (!parent) throw new RuntimeError("TASK_NOT_FOUND", `父任务不存在: ${record.parentTaskId}`, { status: 404 });
    if (
      identity.agentId && parent.agent && identity.agentId !== parent.agent
      && !identity.capabilities.includes("agents:manage")
    ) throw forbidden("只能重试当前 Agent 的任务");
    const prompt = options.prompt ?? record.prompt;
    const context = options.context
      ? this._context({ ...options.context, contextScope: options.context.contextScope ?? record.contextScope }, {
        projectId: record.projectId,
        agentName: agent.name,
        parentAgentId: record.parentAgentId,
        actor: identity,
      })
      : clone(record.context);
    const timeoutMs = options.timeoutMs ?? parent.stepTimeoutMs ?? parent.budget?.maxDurationMs;
    const activeSiblings = this.subagentStore.list({ parentTaskId: parent.id, projectId: parent.projectId })
      .filter((item) => item.id !== id && ACTIVE_STATUSES.has(item.status)).length;
    const childBudget = this._childBudget(parent, timeoutMs, activeSiblings);
    let next;
    try {
      next = this.subagentStore.update(id, (current) => ({
        ...current,
        status: "queued",
        attempt: current.attempt + 1,
        attempts: [...current.attempts, {
          attempt: current.attempt,
          childTaskId: current.childTaskId,
          childSessionId: current.childSessionId,
          status: current.status,
          usage: clone(current.usage),
          result: clone(current.result),
          error: clone(current.error),
          finishedAt: current.finishedAt ?? iso(this.now()),
        }],
        childTaskId: null,
        childSessionId: null,
        prompt,
        context,
        contextScope: context.scope,
        usage: emptyUsage(),
        result: null,
        validation: null,
        error: null,
        finishedAt: null,
      }));
    } catch (error) {
      if (error.code === "SUBAGENT_STATUS_CONFLICT") throw error;
      throw error;
    }
    next = this.subagentStore.update(id, (current) => ({
      ...current,
      budgetReservation: { maxTokens: childBudget.maxTokens, maxCostUsd: childBudget.maxCostUsd },
    }));
    this._emit("subagent.retried", next);
    return this._launch(next, {
      input: { ...options, model: options.model ?? agent.model ?? parent.model, title: options.title },
      parent,
      agent,
      context,
      timeoutMs,
      childBudget,
    });
  }

  costSummary(parentTaskId, actor = {}) {
    const parent = this.store.get(parentTaskId);
    if (!parent) throw new RuntimeError("TASK_NOT_FOUND", `父任务不存在: ${parentTaskId}`, { status: 404 });
    const identity = normalizeActor(actor);
    if (identity.projectId && parent.projectId !== identity.projectId) throw forbidden("不能跨项目汇总成本");
    if (
      identity.agentId && parent.agent && identity.agentId !== parent.agent
      && !identity.capabilities.includes("agents:manage")
    ) throw forbidden("只能汇总当前 Agent 的任务");
    const children = this._descendants(parentTaskId).filter((record) => {
      try {
        assertRecordAccess(record, identity);
        return true;
      } catch {
        return false;
      }
    });
    const ownUsage = normalizeUsage(parent.budget?.usage);
    const subagentUsage = sumUsage(children);
    return {
      parentTaskId,
      ownUsage,
      subagentUsage,
      totalUsage: addUsage(ownUsage, subagentUsage),
      children: children.map((record) => ({
        id: record.id,
        childTaskId: record.childTaskId,
        childSessionId: record.childSessionId,
        agentName: record.agentName,
        status: record.status,
        usage: normalizeUsage(record.usage),
        validation: record.validation,
      })),
    };
  }

  close() {
    this.runner.off?.("task.updated", this.onTaskEvent);
    this.runner.off?.("task.planning", this.onTaskEvent);
    this.runner.off?.("task.running", this.onTaskEvent);
    this.runner.off?.("task.succeeded", this.onTaskEvent);
    this.runner.off?.("task.failed", this.onTaskEvent);
    this.runner.off?.("task.paused", this.onTaskEvent);
    this.runner.off?.("task.resumed", this.onTaskEvent);
    this.runner.off?.("budget.updated", this.onTaskEvent);
    this.runner.off?.("permission.requested", this.onTaskEvent);
    this.launches.clear();
    this.removeAllListeners();
  }
}

module.exports = {
  Orchestrator,
  CONTEXT_SCOPES,
  aclAllows,
  assertRecordAccess,
  parseResult,
  validateResult,
};
