const { AtomicJsonStore } = require("../lib/atomic-json");
const { Logger } = require("../lib/logger");
const { RuntimeError } = require("./errors");
const { clone, createTask, deserializeTask, iso } = require("./models");

class TaskStore {
  /**
   * @param {{ filePath?: string, logger?: import("../lib/logger").LoggerLike }} [options]
   */
  constructor({ filePath, logger = new Logger({ level: "error" }) } = {}) {
    if (!filePath) throw new RuntimeError("INVALID_CONFIG", "TaskStore 需要 filePath", { status: 400 });
    this.filePath = filePath;
    this.logger = logger.child ? logger.child({ component: "task-store" }) : logger;
    this.storage = new AtomicJsonStore(filePath, { version: 1, tasks: [] });
  }

  _read() {
    const document = this.storage.read();
    if (!document || !Array.isArray(document.tasks)) {
      throw new RuntimeError("CORRUPT_TASK_STORE", "任务存储文档格式无效", { status: 500 });
    }
    return { version: document.version ?? 1, tasks: document.tasks.map(deserializeTask) };
  }

  get(id) {
    const task = this._read().tasks.find((item) => item.id === id);
    return task ? clone(task) : null;
  }

  /** @param {{ projectId?: string, statuses?: string[] }} [filters] */
  list({ projectId, statuses } = {}) {
    const statusSet = statuses ? new Set(statuses) : null;
    return this._read().tasks
      .filter((task) => (!projectId || task.projectId === projectId) && (!statusSet || statusSet.has(task.status)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone);
  }

  create(input) {
    const task = createTask(input);
    this.storage.update((document) => {
      if (!Array.isArray(document.tasks)) {
        throw new RuntimeError("CORRUPT_TASK_STORE", "任务存储文档格式无效", { status: 500 });
      }
      if (document.tasks.some((item) => item.id === task.id)) {
        throw new RuntimeError("TASK_EXISTS", `任务已存在: ${task.id}`, { status: 409 });
      }
      document.tasks.push(clone(task));
      return document;
    });
    this.logger.info("task.created", { taskId: task.id, projectId: task.projectId });
    return clone(task);
  }

  save(task) {
    const next = createTask(task);
    const saved = this.storage.update((document) => {
      const index = document.tasks.findIndex((item) => item.id === next.id);
      if (index < 0) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${next.id}`, { status: 404 });
      document.tasks[index] = clone(next);
      return document;
    });
    return clone(saved.tasks.find((item) => item.id === next.id));
  }

  /**
   * @param {string} id
   * @param {(task: Record<string, *>) => Record<string, *>} mutator
   * @param {{ at?: Date | number | string }} [options]
   */
  update(id, mutator, { at = new Date() } = {}) {
    let updated = null;
    this.storage.update((document) => {
      const index = document.tasks.findIndex((item) => item.id === id);
      if (index < 0) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${id}`, { status: 404 });
      const current = deserializeTask(document.tasks[index]);
      const next = mutator(clone(current));
      updated = createTask({ ...(next ?? current), updatedAt: iso(at) });
      document.tasks[index] = clone(updated);
      return document;
    });
    return clone(updated);
  }
}

module.exports = { TaskStore };
