const { randomUUID } = require("crypto");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { Logger } = require("../lib/logger");
const {
  WorkflowError,
  clone,
  createWorkflowDefinition,
  createWorkflowRun,
  iso,
  transitionWorkflowRun,
  workflowDefinitionHash,
} = require("./models");

const WORKFLOW_STORE_SCHEMA_VERSION = 1;
const DEFAULT_RECENT_EVENT_LIMIT = 1000;

function conflict(code, message, details) {
  return new WorkflowError(code, message, { status: 409, details });
}

class WorkflowStore {
  /** @param {{ filePath?: string, logger?: Logger, recentEventLimit?: number }} [options] */
  constructor(options = {}) {
    const { filePath, logger = new Logger({ level: "error" }), recentEventLimit = DEFAULT_RECENT_EVENT_LIMIT } = options;
    if (!filePath) throw new WorkflowError("INVALID_CONFIG", "WorkflowStore 需要 filePath", { status: 400 });
    if (!Number.isInteger(recentEventLimit) || recentEventLimit < 1) {
      throw new WorkflowError("INVALID_CONFIG", "recentEventLimit 必须是正整数", { status: 400 });
    }
    this.filePath = filePath;
    this.logger = logger.child ? logger.child({ component: "workflow-store" }) : logger;
    this.recentEventLimit = recentEventLimit;
    this.storage = new AtomicJsonStore(filePath, {
      schemaVersion: WORKFLOW_STORE_SCHEMA_VERSION,
      definitions: [],
      definitionVersions: [],
      runs: [],
      events: [],
      recoveryLog: [],
    });
  }

  _load() {
    const document = this.storage.read();
    if (!document || document.schemaVersion !== WORKFLOW_STORE_SCHEMA_VERSION) {
      throw new WorkflowError("WORKFLOW_STORE_SCHEMA_UNSUPPORTED", "WorkflowStore schemaVersion 不受支持", { status: 500 });
    }
    for (const key of ["definitions", "definitionVersions", "runs", "events", "recoveryLog"]) {
      if (document[key] !== undefined && !Array.isArray(document[key])) {
        throw new WorkflowError("CORRUPT_WORKFLOW_STORE", `WorkflowStore 字段 ${key} 必须是数组`, { status: 500 });
      }
    }
    return document;
  }

  _trimEvents(document) {
    if (document.events.length > this.recentEventLimit) {
      document.events = document.events.slice(-this.recentEventLimit);
    }
  }

  _makeEvent(run, type, payload = {}, at = run.updatedAt) {
    const nodeId = payload.nodeId ?? payload.node?.nodeId ?? null;
    const node = nodeId ? run.nodes.find((item) => item.nodeId === nodeId) : null;
    return {
      ...clone(payload),
      schemaVersion: WORKFLOW_STORE_SCHEMA_VERSION,
      seq: run.eventSeq,
      runId: run.id,
      definitionId: run.definitionId,
      projectId: run.projectId,
      type,
      at,
      run: clone(run),
      ...(node ? { node: clone(node) } : {}),
    };
  }

  getDefinition(id) {
    const definition = this._load().definitions.find((item) => item?.id === id);
    return definition ? clone(definition) : null;
  }

  getDefinitionVersion(id, version) {
    const definitions = this._load().definitionVersions.filter((item) => item?.id === id && item.version === version);
    const definition = definitions.at(-1) ?? this._load().definitions.find((item) => item?.id === id && item.version === version);
    return definition ? clone(definition) : null;
  }

  /** @param {{ projectId?: string, statuses?: string[], status?: string }} [options] */
  listDefinitions(options = {}) {
    const { projectId, statuses, status } = options;
    const statusSet = statuses ? new Set(statuses) : status ? new Set([status]) : null;
    return this._load().definitions
      .filter((definition) => !projectId || definition.projectId === projectId)
      .filter((definition) => !statusSet || statusSet.has(definition.status))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
      .map(clone);
  }

  createDefinition(input) {
    const definition = createWorkflowDefinition(input);
    this.storage.update((document) => {
      if (document.definitions.some((item) => item?.id === definition.id)) {
        throw conflict("WORKFLOW_DEFINITION_EXISTS", `工作流定义已存在: ${definition.id}`);
      }
      document.definitions.push(clone(definition));
      return document;
    });
    return clone(definition);
  }

  /** @param {{ expectedVersion?: number, expectedStatus?: string }} [options] */
  saveDefinition(input, options = {}) {
    const { expectedVersion, expectedStatus } = options;
    let saved;
    this.storage.update((document) => {
      const index = document.definitions.findIndex((item) => item?.id === input.id);
      if (index < 0) {
        if (expectedVersion !== undefined || expectedStatus !== undefined) {
          throw conflict("WORKFLOW_DEFINITION_NOT_FOUND", `工作流定义不存在: ${input.id}`);
        }
        saved = createWorkflowDefinition(input);
        document.definitions.push(clone(saved));
        return document;
      }
      const current = document.definitions[index];
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw conflict("WORKFLOW_CAS_CONFLICT", "工作流定义版本不匹配", { expectedVersion, actualVersion: current.version });
      }
      if (expectedStatus !== undefined && current.status !== expectedStatus) {
        throw conflict("WORKFLOW_CAS_CONFLICT", "工作流定义状态不匹配", { expectedStatus, actualStatus: current.status });
      }
      document.definitionVersions.push(clone(current));
      saved = createWorkflowDefinition(input);
      document.definitions[index] = clone(saved);
      return document;
    });
    return clone(saved);
  }

  updateDefinition(id, patch, options = {}) {
    const current = this.getDefinition(id);
    if (!current) throw new WorkflowError("WORKFLOW_DEFINITION_NOT_FOUND", `工作流定义不存在: ${id}`, { status: 404 });
    const changes = typeof patch === "function" ? patch(clone(current)) : patch;
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      throw new WorkflowError("INVALID_WORKFLOW", "工作流定义更新必须是对象或函数", { status: 400 });
    }
    return this.saveDefinition({ ...current, ...clone(changes), id, version: current.version + 1 }, options);
  }

  archiveDefinition(id, options = {}) {
    return this.updateDefinition(id, { status: "archived" }, options);
  }

  getRun(id) {
    const run = this._load().runs.find((item) => item?.id === id);
    return run ? clone(run) : null;
  }

  findRunByLaunchKey(launchKey) {
    if (!launchKey) return null;
    for (const run of this._load().runs) {
      if (run.nodes?.some((node) => node.launchKey === launchKey)) return clone(run);
    }
    return null;
  }

  /** @param {{ projectId?: string, definitionId?: string, statuses?: string[], status?: string }} [options] */
  listRuns(options = {}) {
    const { projectId, definitionId, statuses, status } = options;
    const statusSet = statuses ? new Set(statuses) : status ? new Set([status]) : null;
    return this._load().runs
      .filter((run) => !projectId || run.projectId === projectId)
      .filter((run) => !definitionId || run.definitionId === definitionId)
      .filter((run) => !statusSet || statusSet.has(run.status))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
      .map(clone);
  }

  createRun(input = {}) {
    const value = typeof input === "string" ? { definitionId: input } : clone(input);
    let created;
    this.storage.update((document) => {
      const definition = value.definitionSnapshot
        ?? value.definition
        ?? document.definitions.find((item) => item.id === value.definitionId);
      if (!definition) throw new WorkflowError("WORKFLOW_DEFINITION_NOT_FOUND", `工作流定义不存在: ${value.definitionId}`, { status: 404 });
      if (document.runs.some((item) => item?.id === value.id)) {
        throw conflict("WORKFLOW_RUN_EXISTS", `工作流运行已存在: ${value.id}`);
      }
      created = createWorkflowRun({
        ...value,
        id: value.id ?? randomUUID(),
        definitionId: definition.id,
        definitionVersion: definition.version,
        definitionHash: workflowDefinitionHash(definition),
        definitionSnapshot: clone(definition),
        projectId: definition.projectId,
        eventSeq: 1,
      });
      document.runs.push(clone(created));
      document.events.push(this._makeEvent(created, "workflow.run.created"));
      this._trimEvents(document);
      return document;
    });
    return clone(created);
  }

  /**
   * @param {{ at?: Date | string | number, expectedStatus?: string, expectedEventSeq?: number, eventType?: string, eventPayload?: Record<string, *> }} [options]
   */
  updateRun(id, mutator, options = {}) {
    const {
      at = new Date(),
      expectedStatus,
      expectedEventSeq,
      eventType,
      eventPayload = {},
    } = options;
    let updated;
    this.storage.update((document) => {
      const index = document.runs.findIndex((item) => item?.id === id);
      if (index < 0) throw new WorkflowError("WORKFLOW_RUN_NOT_FOUND", `工作流运行不存在: ${id}`, { status: 404 });
      const current = document.runs[index];
      if (expectedStatus !== undefined && current.status !== expectedStatus) {
        throw conflict("WORKFLOW_CAS_CONFLICT", "工作流运行状态不匹配", {
          runId: id,
          expectedStatus,
          actualStatus: current.status,
        });
      }
      if (expectedEventSeq !== undefined && current.eventSeq !== expectedEventSeq) {
        throw conflict("WORKFLOW_CAS_CONFLICT", "工作流事件序号不匹配", {
          runId: id,
          expectedEventSeq,
          actualEventSeq: current.eventSeq,
        });
      }
      const next = mutator(clone(current));
      updated = createWorkflowRun({ ...(next ?? current), updatedAt: iso(at) });
      if (eventType) updated.eventSeq = current.eventSeq + 1;
      else if (updated.eventSeq !== current.eventSeq) {
        throw conflict("WORKFLOW_CAS_CONFLICT", "无事件更新不能修改 eventSeq", {
          runId: id,
          expectedEventSeq: current.eventSeq,
          actualEventSeq: updated.eventSeq,
        });
      }
      document.runs[index] = clone(updated);
      if (eventType) {
        if (typeof eventType !== "string" || !eventType) throw new WorkflowError("INVALID_WORKFLOW_EVENT", "eventType 不能为空", { status: 400 });
        document.events.push(this._makeEvent(updated, eventType, eventPayload, iso(at)));
        this._trimEvents(document);
      }
      return document;
    });
    return clone(updated);
  }

  transitionRun(id, nextStatus, options = {}) {
    return this.updateRun(id, (run) => transitionWorkflowRun(run, nextStatus, { at: options.at }), {
      ...options,
      eventType: options.eventType ?? `workflow.run.${nextStatus}`,
    });
  }

  appendEvent(runId, type, payload = {}, options = {}) {
    return this.updateRun(runId, (run) => run, { ...options, eventType: type, eventPayload: payload });
  }

  listEvents(runId, { afterSeq = 0, limit = this.recentEventLimit } = {}) {
    if (!Number.isInteger(afterSeq) || afterSeq < 0) throw new WorkflowError("INVALID_WORKFLOW_EVENT", "afterSeq 必须是非负整数", { status: 400 });
    if (!Number.isInteger(limit) || limit < 1) throw new WorkflowError("INVALID_WORKFLOW_EVENT", "limit 必须是正整数", { status: 400 });
    if (!this.getRun(runId)) throw new WorkflowError("WORKFLOW_RUN_NOT_FOUND", `工作流运行不存在: ${runId}`, { status: 404 });
    const bySeq = new Map();
    for (const event of this._load().events.filter((item) => item.runId === runId && item.seq > afterSeq)) {
      bySeq.set(event.seq, event);
    }
    return [...bySeq.values()].sort((left, right) => left.seq - right.seq).slice(0, limit).map(clone);
  }

  recordRecovery(runId, entry = {}) {
    const record = {
      runId,
      at: new Date().toISOString(),
      ...clone(entry),
    };
    this.storage.update((document) => {
      if (!document.runs.some((run) => run.id === runId)) {
        throw new WorkflowError("WORKFLOW_RUN_NOT_FOUND", `工作流运行不存在: ${runId}`, { status: 404 });
      }
      document.recoveryLog.push(record);
      if (document.recoveryLog.length > this.recentEventLimit) document.recoveryLog = document.recoveryLog.slice(-this.recentEventLimit);
      return document;
    });
    return clone(record);
  }

  listRecoveryLog(runId) {
    return this._load().recoveryLog.filter((entry) => !runId || entry.runId === runId).map(clone);
  }

  close() {}
}

module.exports = {
  WorkflowStore,
  WORKFLOW_STORE_SCHEMA_VERSION,
  DEFAULT_RECENT_EVENT_LIMIT,
};
