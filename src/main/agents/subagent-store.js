const { randomUUID } = require("crypto");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { Logger } = require("../lib/logger");
const { RuntimeError } = require("../runtime/errors");
const { clone, iso } = require("../runtime/models");

const SUBAGENT_STATUSES = Object.freeze([
  "queued",
  "creating",
  "running",
  "waiting_permission",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

function emptyUsage() {
  return { steps: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, elapsedMs: 0 };
}

function normalizeUsage(value = {}) {
  const usage = { ...emptyUsage(), ...clone(value ?? {}) };
  for (const key of Object.keys(emptyUsage())) {
    const amount = Number(usage[key]);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new RuntimeError("INVALID_SUBAGENT_USAGE", `${key} 必须是非负有限数字`, { status: 400 });
    }
    usage[key] = amount;
  }
  usage.totalTokens = usage.inputTokens + usage.outputTokens;
  return usage;
}

function normalizeAcl(value) {
  if (value == null) return { allow: [], deny: [] };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_SUBAGENT_ACL", "acl 必须是对象", { status: 400 });
  }
  const list = (items, field) => {
    if (items == null) return [];
    if (!Array.isArray(items) || items.some((item) => typeof item !== "string" || !item)) {
      throw new RuntimeError("INVALID_SUBAGENT_ACL", `acl.${field} 必须是字符串数组`, { status: 400 });
    }
    return [...new Set(items)];
  };
  return { allow: list(value.allow, "allow"), deny: list(value.deny, "deny") };
}

/**
 * @param {Record<string, *>} input
 * @param {{ at?: Date | number | string }} [options]
 */
function normalizeRecord(input, { at = new Date() } = {}) {
  for (const field of ["parentTaskId", "parentSessionId", "agentName", "prompt"]) {
    if (typeof input[field] !== "string" || !input[field].trim()) {
      throw new RuntimeError("INVALID_SUBAGENT", `${field} 不能为空`, { status: 400 });
    }
  }
  const status = input.status ?? "queued";
  if (!SUBAGENT_STATUSES.includes(status)) {
    throw new RuntimeError("INVALID_SUBAGENT", `子 Agent 状态非法: ${status}`, { status: 400 });
  }
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    projectId: input.projectId ?? null,
    parentTaskId: input.parentTaskId,
    parentSessionId: input.parentSessionId,
    parentAgentId: input.parentAgentId ?? null,
    childTaskId: input.childTaskId ?? null,
    childSessionId: input.childSessionId ?? null,
    agentName: input.agentName,
    prompt: input.prompt,
    status,
    usage: normalizeUsage(input.usage),
    attempts: clone(input.attempts) ?? [],
    attempt: Math.max(1, Math.floor(Number(input.attempt) || 1)),
    contextScope: input.contextScope ?? "task",
    context: clone(input.context) ?? { checkpoint: null, memories: [] },
    acl: normalizeAcl(input.acl),
    result: clone(input.result) ?? null,
    error: clone(input.error) ?? null,
    createdAt: iso(input.createdAt ?? at),
    updatedAt: iso(input.updatedAt ?? at),
  };
}

class SubagentStore {
  /**
   * @param {{ filePath?: string, logger?: import("../lib/logger").LoggerLike }} [options]
   */
  constructor({ filePath, logger = new Logger({ level: "error" }) } = {}) {
    if (!filePath) throw new RuntimeError("INVALID_CONFIG", "SubagentStore 需要 filePath", { status: 400 });
    this.filePath = filePath;
    this.logger = logger.child ? logger.child({ component: "subagent-store" }) : logger;
    this.storage = new AtomicJsonStore(filePath, { version: 1, subagents: [] });
  }

  _read() {
    const document = this.storage.read();
    if (!document || !Array.isArray(document.subagents)) {
      throw new RuntimeError("CORRUPT_SUBAGENT_STORE", "子 Agent 存储文档格式无效", { status: 500 });
    }
    return document.subagents.map((item) => normalizeRecord(item));
  }

  get(id) {
    const record = this._read().find((item) => item.id === id);
    return record ? clone(record) : null;
  }

  /**
   * @param {{ projectId?: string, parentTaskId?: string, parentSessionId?: string, childTaskId?: string, childSessionId?: string, agentName?: string, statuses?: string[] }} [filters]
   */
  list({ projectId, parentTaskId, parentSessionId, childTaskId, childSessionId, agentName, statuses } = {}) {
    const statusSet = statuses ? new Set(statuses) : null;
    return this._read()
      .filter((item) => (!projectId || item.projectId === projectId))
      .filter((item) => (!parentTaskId || item.parentTaskId === parentTaskId))
      .filter((item) => (!parentSessionId || item.parentSessionId === parentSessionId))
      .filter((item) => (!childTaskId || item.childTaskId === childTaskId))
      .filter((item) => (!childSessionId || item.childSessionId === childSessionId))
      .filter((item) => (!agentName || item.agentName === agentName))
      .filter((item) => (!statusSet || statusSet.has(item.status)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(clone);
  }

  create(input) {
    const record = normalizeRecord(input);
    this.storage.update((document) => {
      if (!Array.isArray(document.subagents)) {
        throw new RuntimeError("CORRUPT_SUBAGENT_STORE", "子 Agent 存储文档格式无效", { status: 500 });
      }
      if (document.subagents.some((item) => item.id === record.id)) {
        throw new RuntimeError("SUBAGENT_EXISTS", `子 Agent 已存在: ${record.id}`, { status: 409 });
      }
      document.subagents.push(clone(record));
      return document;
    });
    return clone(record);
  }

  /**
   * @param {string} id
   * @param {(record: Record<string, *>) => Record<string, *>} mutator
   * @param {{ at?: Date | number | string, expectedStatus?: string }} [options]
   */
  update(id, mutator, { at = new Date(), expectedStatus } = {}) {
    let updated;
    this.storage.update((document) => {
      const index = document.subagents?.findIndex((item) => item.id === id) ?? -1;
      if (index < 0) throw new RuntimeError("SUBAGENT_NOT_FOUND", `子 Agent 不存在: ${id}`, { status: 404 });
      const current = normalizeRecord(document.subagents[index]);
      if (expectedStatus && current.status !== expectedStatus) {
        throw new RuntimeError("SUBAGENT_STATUS_CONFLICT", `子 Agent 当前状态为 ${current.status}`, { status: 409 });
      }
      const next = mutator(clone(current));
      updated = normalizeRecord({ ...(next ?? current), id, createdAt: current.createdAt, updatedAt: iso(at) });
      document.subagents[index] = clone(updated);
      return document;
    });
    return clone(updated);
  }

  setStatus(id, status, patch = {}, options = {}) {
    return this.update(id, (current) => ({ ...current, ...clone(patch), status }), options);
  }

  removeProject(projectId) {
    let removed = 0;
    this.storage.update((document) => {
      if (!Array.isArray(document.subagents)) {
        throw new RuntimeError("CORRUPT_SUBAGENT_STORE", "子 Agent 存储文档格式无效", { status: 500 });
      }
      const kept = document.subagents.filter((item) => item.projectId !== projectId);
      removed = document.subagents.length - kept.length;
      document.subagents = kept;
      return document;
    });
    return removed;
  }
}

module.exports = {
  SubagentStore,
  SUBAGENT_STATUSES,
  TERMINAL_STATUSES,
  emptyUsage,
  normalizeUsage,
  normalizeAcl,
};
