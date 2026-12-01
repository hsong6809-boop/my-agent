const { createHash, randomUUID } = require("crypto");
const { EventEmitter } = require("events");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { Logger } = require("../lib/logger");
const { nextCronRun, parseCron } = require("./cron");
const { RuntimeError } = require("./errors");
const { clone, createTask, iso } = require("./models");

class Scheduler extends EventEmitter {
  /**
   * @param {object} options
   * @param {*} [options.store]
   * @param {*} [options.runner]
   * @param {string} [options.filePath]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   * @param {number} [options.globalConcurrency]
   * @param {number} [options.projectConcurrency]
   * @param {() => number} [options.now]
   */
  constructor({
    store,
    runner,
    filePath,
    logger = new Logger({ level: "error" }),
    globalConcurrency = 2,
    projectConcurrency = 1,
    now = Date.now,
  } = {}) {
    super();
    if (!store || !runner || !filePath) {
      throw new RuntimeError("INVALID_CONFIG", "Scheduler 需要 store、runner 和 filePath", { status: 400 });
    }
    this.store = store;
    this.runner = runner;
    this.logger = logger.child ? logger.child({ component: "scheduler" }) : logger;
    this.now = now;
    if (!Number.isInteger(globalConcurrency) || globalConcurrency < 1 || !Number.isInteger(projectConcurrency) || projectConcurrency < 1) {
      throw new RuntimeError("INVALID_CONFIG", "调度并发上限必须是正整数", { status: 400 });
    }
    this.globalConcurrency = globalConcurrency;
    this.projectConcurrency = projectConcurrency;
    this.storage = new AtomicJsonStore(filePath, { version: 1, schedules: [], fired: [] });
    this.queues = new Map();
    this.active = new Map();
    this.completions = new Map();
    this.runOptions = new Map();
    this.pendingRunOptions = new Map();
    this.started = false;
    this.stopped = false;
    this.accepting = false;
    this.timer = null;
  }

  _read() {
    const document = this.storage.read();
    return {
      version: document.version ?? 1,
      schedules: (document.schedules ?? []).map(clone),
      fired: (document.fired ?? []).map(clone),
    };
  }

  register(input) {
    if (!input.name || !input.projectId) {
      throw new RuntimeError("INVALID_SCHEDULE", "调度需要 name 和 projectId", { status: 400 });
    }
    const trigger = input.trigger ?? { type: "manual" };
    if (!["manual", "cron", "event"].includes(trigger.type)) {
      throw new RuntimeError("INVALID_SCHEDULE", `不支持的触发类型: ${trigger.type}`, { status: 400 });
    }
    if (trigger.type === "cron") {
      parseCron(trigger.cron);
      if (!input.task?.goal) {
        throw new RuntimeError("INVALID_SCHEDULE", "定时调度需要 task.goal", { status: 400 });
      }
    }
    if (trigger.type === "event" && !trigger.event) {
      throw new RuntimeError("INVALID_SCHEDULE", "事件调度需要 trigger.event", { status: 400 });
    }
    const schedule = {
      ...clone(input),
      id: input.id ?? randomUUID(),
      trigger,
      enabled: input.enabled ?? true,
      task: clone(input.task) ?? {},
      createdAt: iso(input.createdAt),
      updatedAt: iso(input.updatedAt),
      lastRunAt: input.lastRunAt ?? null,
      nextRunAt:
        trigger.type === "cron"
          ? input.nextRunAt ?? nextCronRun(trigger.cron, new Date(this.now())).toISOString()
          : null,
    };
    this.storage.update((document) => {
      const index = document.schedules.findIndex((item) => item.id === schedule.id);
      if (index < 0) document.schedules.push(clone(schedule));
      else document.schedules[index] = clone(schedule);
      return document;
    });
    this.emit("schedule.registered", { schedule: clone(schedule) });
    this._arm();
    return clone(schedule);
  }

  update(id, patch) {
    let updated;
    this.storage.update((document) => {
      const index = document.schedules.findIndex((item) => item.id === id);
      if (index < 0) throw new RuntimeError("SCHEDULE_NOT_FOUND", `调度不存在: ${id}`, { status: 404 });
      const current = document.schedules[index];
      const trigger = patch.trigger ?? current.trigger;
      if (trigger.type === "cron") parseCron(trigger.cron);
      updated = {
        ...current,
        ...clone(patch),
        trigger: clone(trigger),
        updatedAt: iso(this.now()),
        nextRunAt:
          trigger.type === "cron"
            ? patch.nextRunAt ??
              (patch.trigger || trigger.cron !== current.trigger.cron
                ? nextCronRun(trigger.cron, new Date(this.now())).toISOString()
                : current.nextRunAt)
            : null,
      };
      document.schedules[index] = clone(updated);
      return document;
    });
    this._arm();
    return clone(updated);
  }

  remove(id) {
    this.storage.update((document) => {
      document.schedules = document.schedules.filter((item) => item.id !== id);
      return document;
    });
    this._arm();
  }

  removeProject(projectId) {
    let removed = 0;
    this.storage.update((document) => {
      const kept = document.schedules.filter((item) => item.projectId !== projectId);
      removed = document.schedules.length - kept.length;
      document.schedules = kept;
      return document;
    });
    this.queues.delete(projectId);
    const error = new RuntimeError("PROJECT_REMOVED", "项目已删除", { status: 404 });
    for (const [taskId, completion] of this.completions) {
      if (this.store.get(taskId)?.projectId !== projectId) continue;
      completion.reject(error);
      this.completions.delete(taskId);
      this.runOptions.delete(taskId);
    }
    this._arm();
    return removed;
  }

  list(projectId) {
    return this._read().schedules.filter((item) => !projectId || item.projectId === projectId).map(clone);
  }

  enqueue(taskId, options = {}) {
    const task = this.store.get(taskId);
    if (!task) throw new RuntimeError("TASK_NOT_FOUND", `任务不存在: ${taskId}`, { status: 404 });
    if (this.active.has(taskId) || this.queues.get(task.projectId)?.includes(taskId)) return false;
    if (this.stopped) throw new RuntimeError("SCHEDULER_STOPPED", "调度器已停止接收任务", { status: 409 });
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => {});
    this.completions.set(taskId, { promise, resolve, reject });
    this.runOptions.set(taskId, clone(options));
    const queue = this.queues.get(task.projectId) ?? [];
    queue.push(taskId);
    this.queues.set(task.projectId, queue);
    this.emit("task.queued", { taskId, projectId: task.projectId, options: clone(options) });
    if (this.accepting) this._pump();
    return true;
  }

  waitFor(taskId) {
    return this.completions.get(taskId)?.promise ?? Promise.resolve(this.store.get(taskId));
  }

  resume(taskId, options = {}) {
    if (!this.accepting && !this.stopped) {
      this.pendingRunOptions.set(taskId, clone(options));
      return Promise.resolve(this.store.get(taskId));
    }
    this.enqueue(taskId, options);
    return this.waitFor(taskId);
  }

  _projectActive(projectId) {
    let count = 0;
    for (const taskId of this.active.keys()) {
      if (this.store.get(taskId)?.projectId === projectId) count += 1;
    }
    return count;
  }

  _pump() {
    if (!this.accepting) return;
    while (this.active.size < this.globalConcurrency) {
      let selected = null;
      for (const [projectId, queue] of this.queues) {
        if (!queue.length || this._projectActive(projectId) >= this.projectConcurrency) continue;
        selected = { projectId, taskId: queue.shift() };
        break;
      }
      if (!selected) break;
      const promise = Promise.resolve()
        .then(() => this.runner.run(selected.taskId, this.runOptions.get(selected.taskId) ?? {}))
        .then((result) => {
          this.completions.get(selected.taskId)?.resolve(result);
          return result;
        })
        .catch((error) => {
          this.logger.error("scheduler.run_failed", { taskId: selected.taskId, error: error.message });
          this.emit("task.failed", { taskId: selected.taskId, error });
          this.completions.get(selected.taskId)?.reject(error);
        })
        .finally(() => {
          this.active.delete(selected.taskId);
          this.completions.delete(selected.taskId);
          this.runOptions.delete(selected.taskId);
          this._pump();
        });
      this.active.set(selected.taskId, promise);
    }
  }

  _recordTrigger(schedule, triggerKey, taskId, at) {
    this.storage.update((current) => {
      if (!current.fired.some((item) => item.key === triggerKey)) {
        current.fired.push({ key: triggerKey, scheduleId: schedule.id, taskId, at: iso(at) });
        current.fired = current.fired.slice(-1000);
      }
      const index = current.schedules.findIndex((item) => item.id === schedule.id);
      if (index >= 0) {
        current.schedules[index].lastRunAt = iso(at);
        if (schedule.trigger.type === "cron") {
          current.schedules[index].nextRunAt = nextCronRun(
            schedule.trigger.cron,
            new Date(at),
          ).toISOString();
        }
      }
      return current;
    });
  }

  _createTriggered(schedule, triggerKey, at) {
    const document = this._read();
    if (document.fired.some((item) => item.key === triggerKey)) return null;
    const triggerHash = createHash("sha256").update(triggerKey).digest("hex");
    const id = `scheduled-${schedule.id}-${triggerHash}`;
    const existing = this.store.get(id);
    if (existing) {
      this._recordTrigger(schedule, triggerKey, id, at);
      return null;
    }
    const task = createTask({
      ...clone(schedule.task),
      id,
      projectId: schedule.projectId,
      trigger: { ...clone(schedule.trigger), scheduleId: schedule.id, triggerKey, triggeredAt: iso(at) },
    });
    this.store.create(task);
    this._recordTrigger(schedule, triggerKey, id, at);
    return task;
  }

  /**
   * @param {string} scheduleId
   * @param {{ payload?: *, eventId?: string, at?: number }} [options]
   */
  trigger(scheduleId, { payload, eventId, at = this.now() } = {}) {
    const schedule = this._read().schedules.find((item) => item.id === scheduleId && item.enabled);
    if (!schedule) throw new RuntimeError("SCHEDULE_NOT_FOUND", `调度不存在或未启用: ${scheduleId}`, { status: 404 });
    if (!this.accepting) throw new RuntimeError("SCHEDULER_STOPPED", "调度器已停止接收任务", { status: 409 });
    const triggerKey =
      schedule.trigger.type === "cron"
        ? `${schedule.id}:cron:${schedule.nextRunAt}`
        : schedule.trigger.type === "event"
          ? `${schedule.id}:event:${eventId ?? randomUUID()}`
          : `${schedule.id}:manual:${randomUUID()}`;
    const task = this._createTriggered(schedule, triggerKey, at);
    if (!task) return null;
    if (payload !== undefined) {
      const updated = this.store.update(task.id, (current) => ({ ...current, triggerPayload: clone(payload) }));
      this.enqueue(updated.id);
    } else {
      this.enqueue(task.id);
    }
    this.emit("schedule.triggered", { scheduleId, taskId: task.id, triggerKey });
    return clone(task);
  }

  /**
   * @param {string} event
   * @param {*} payload
   * @param {{ eventId?: string, at?: number }} [options]
   */
  dispatchEvent(event, payload, { eventId, at = this.now() } = {}) {
    const schedules = this._read().schedules.filter(
      (item) => item.enabled && item.trigger.type === "event" && item.trigger.event === event,
    );
    return schedules.map((schedule) => this.trigger(schedule.id, { payload, eventId, at })).filter(Boolean);
  }

  _dueSchedules() {
    const at = this.now();
    return this._read().schedules.filter(
      (item) => item.enabled && item.trigger.type === "cron" && new Date(item.nextRunAt).getTime() <= at,
    );
  }

  _arm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.accepting) return;
    const upcoming = this._read().schedules
      .filter((item) => item.enabled && item.trigger.type === "cron")
      .map((item) => new Date(item.nextRunAt).getTime())
      .filter(Number.isFinite);
    if (!upcoming.length) return;
    const delay = Math.max(0, Math.min(...upcoming) - this.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this._tick();
    }, Math.min(delay, 2 ** 31 - 1));
    this.timer.unref?.();
  }

  _tick() {
    if (!this.accepting) return;
    for (const schedule of this._dueSchedules()) this.trigger(schedule.id, { at: this.now() });
    this._arm();
  }

  start() {
    if (this.started && this.accepting) return;
    this.started = true;
    this.stopped = false;
    this.accepting = true;
    for (const task of this.store.list({ statuses: ["queued", "planning", "running"] })) {
      const options = this.pendingRunOptions.get(task.id) ?? {};
      this.pendingRunOptions.delete(task.id);
      this.enqueue(task.id, options);
    }
    this._pump();
    this._tick();
    this.emit("scheduler.started");
  }

  async stop({ drain = false } = {}) {
    this.started = false;
    this.stopped = true;
    this.accepting = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (drain) await Promise.allSettled([...this.active.values()]);
    const error = new RuntimeError("SCHEDULER_STOPPED", "调度器已停止", { status: 503 });
    for (const completion of this.completions.values()) completion.reject(error);
    this.completions.clear();
    this.runOptions.clear();
    this.pendingRunOptions.clear();
    this.queues.clear();
  }

  snapshot() {
    return {
      accepting: this.accepting,
      globalActive: this.active.size,
      projects: Object.fromEntries(
        [...this.queues].map(([projectId, queue]) => [projectId, { queued: queue.length, active: this._projectActive(projectId) }]),
      ),
    };
  }
}

module.exports = { Scheduler };
