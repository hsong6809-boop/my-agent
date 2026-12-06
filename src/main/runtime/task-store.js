const { AtomicJsonStore } = require("../lib/atomic-json");
const { Logger } = require("../lib/logger");
const { RuntimeError } = require("./errors");
const { clone, createTask, deserializeTask, iso, TERMINAL_TASK_STATUSES } = require("./models");

const DEFAULT_FLUSH_INTERVAL_MS = 200;
const TERMINAL_STATUS_SET = new Set(TERMINAL_TASK_STATUSES);

/**
 * 状态迁移决定落盘档位：终态与暂停立即写，其余中间态进 200 ms 防抖队列。
 * @param {string} status
 * @returns {"terminal" | "pause" | undefined}
 */
function dirtyKind(status) {
  if (TERMINAL_STATUS_SET.has(status)) return "terminal";
  if (status === "paused") return "pause";
  return undefined;
}

class TaskStore {
  /**
   * @param {{ filePath?: string, logger?: import("../lib/logger").LoggerLike, flushIntervalMs?: number }} [options]
   */
  constructor({ filePath, logger = new Logger({ level: "error" }), flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS } = {}) {
    if (!filePath) throw new RuntimeError("INVALID_CONFIG", "TaskStore 需要 filePath", { status: 400 });
    this.filePath = filePath;
    this.logger = logger.child ? logger.child({ component: "task-store" }) : logger;
    this.storage = new AtomicJsonStore(filePath, { version: 1, tasks: [] });
    this.flushIntervalMs = flushIntervalMs;
    this.document = null;
    this.dirty = false;
    this.flushTimer = null;
  }

  _load() {
    if (this.document) return this.document;
    const document = this.storage.read();
    if (!document || !Array.isArray(document.tasks)) {
      throw new RuntimeError("CORRUPT_TASK_STORE", "任务存储文档格式无效", { status: 500 });
    }
    this.document = { version: document.version ?? 1, tasks: document.tasks };
    return this.document;
  }

  /**
   * 分档落盘：终态/暂停立即写，其余进 200 ms 防抖队列。
   * @param {"terminal" | "pause"} [kind]
   */
  _markDirty(kind) {
    this.dirty = true;
    if (kind === "terminal" || kind === "pause") {
      this.flushNow();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flush();
      } catch (error) {
        this.logger.error("task store flush failed", { error: error.message });
      }
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  flush() {
    if (!this.dirty || !this.document) return false;
    this.dirty = false;
    try {
      this.storage.write(this.document);
      return true;
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  /** 立即落盘（终态、暂停、进程退出、全局异常都走这里） */
  flushNow() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    return this.flush();
  }

  close() {
    try {
      this.flushNow();
    } catch (error) {
      this.logger.error("task store flush on close failed", { error: error.message });
    }
    this.document = null;
  }

  get(id) {
    const raw = this._load().tasks.find((item) => item?.id === id);
    return raw ? clone(deserializeTask(raw)) : null;
  }

  /** @param {{ projectId?: string, statuses?: string[] }} [filters] */
  list({ projectId, statuses } = {}) {
    const statusSet = statuses ? new Set(statuses) : null;
    return this._load().tasks
      .map(deserializeTask)
      .filter((task) => (!projectId || task.projectId === projectId) && (!statusSet || statusSet.has(task.status)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone);
  }

  create(input) {
    const task = createTask(input);
    const document = this._load();
    if (document.tasks.some((item) => item?.id === task.id)) {
      throw new RuntimeError("TASK_EXISTS", `任务已存在: ${task.id}`, { status: 409 });
    }
    document.tasks.push(clone(task));
    this._markDirty(dirtyKind(task.status));
    this.logger.info("task.created", { taskId: task.id, projectId: task.projectId });
    return clone(task);
  }

  save(task) {
    const next = createTask(task);
    const document = this._load();
    const index = document.tasks.findIndex((item) => item?.id === next.id);
    if (index < 0) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${next.id}`, { status: 404 });
    document.tasks[index] = clone(next);
    this._markDirty(dirtyKind(next.status));
    return clone(next);
  }

  remove(id) {
    const document = this._load();
    const index = document.tasks.findIndex((item) => item?.id === id);
    if (index < 0) return false;
    document.tasks.splice(index, 1);
    // 删除必须立即落盘，否则硬杀进程会让已删任务复活
    this._markDirty("terminal");
    return true;
  }

  /**
   * @param {string} id
   * @param {(task: Record<string, *>) => Record<string, *>} mutator
   * @param {{ at?: Date | number | string, defer?: boolean }} [options] defer=true 强制防抖（高频中间态）
   */
  update(id, mutator, { at = new Date(), defer = false } = {}) {
    const document = this._load();
    const index = document.tasks.findIndex((item) => item?.id === id);
    if (index < 0) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${id}`, { status: 404 });
    const current = deserializeTask(document.tasks[index]);
    const next = mutator(clone(current));
    const updated = createTask({ ...(next ?? current), updatedAt: iso(at) });
    document.tasks[index] = clone(updated);
    this._markDirty(defer ? undefined : dirtyKind(updated.status));
    return clone(updated);
  }
}

module.exports = { TaskStore, DEFAULT_FLUSH_INTERVAL_MS };
