const { EventEmitter } = require("events");
const { Sidecar } = require("./sidecar");
const { createDefaultConfig, getConfigStore } = require("./config-store");

class SidecarPool extends EventEmitter {
  /**
   * @param {object} options
   * @param {number} [options.max]
   * @param {number} [options.idleMs]
   * @param {string} [options.exe]
   * @param {*} [options.config]
   * @param {import("./lib/logger").LoggerLike | null} [options.logger]
   * @param {*} [options.metrics]
   * @param {(project: *) => *} [options.sidecarFactory]
   * @param {(project: *) => Record<string, string>} [options.environmentProvider]
   */
  constructor({
    max,
    idleMs,
    exe,
    config = null,
    logger = null,
    metrics = null,
    sidecarFactory = null,
    environmentProvider = null,
  } = {}) {
    super();
    const resolved = config ?? getConfigStore()?.read() ?? createDefaultConfig();
    this.max = max ?? resolved.sidecar.poolSize;
    this.idleMs = idleMs ?? resolved.sidecar.idleMs;
    this.exe = exe ?? resolved.engine.path;
    this.sidecarConfig = { ...resolved.sidecar };
    this.logger = logger;
    this.metrics = metrics;
    this.sidecarFactory = sidecarFactory;
    this.environmentProvider = environmentProvider;
    this.entries = new Map();
    this.starting = new Map();
    this.capacityQueue = Promise.resolve();
    this.leases = new Map();
    this.activeId = null;
    this.reaper = null;
  }

  configure(config) {
    if (!config) return;
    this.max = config.sidecar?.poolSize ?? this.max;
    this.idleMs = config.sidecar?.idleMs ?? this.idleMs;
    this.exe = config.engine?.path ?? this.exe;
    this.sidecarConfig = { ...(config.sidecar ?? this.sidecarConfig) };
  }

  get(projectId) {
    const sidecar = this.entries.get(projectId)?.sidecar;
    return sidecar?.healthy ? sidecar : null;
  }

  peek(projectId) {
    return this.entries.get(projectId)?.sidecar ?? null;
  }

  touch(projectId) {
    const entry = this.entries.get(projectId);
    if (entry) entry.lastUsed = Date.now();
  }

  acquire(projectId) {
    this.touch(projectId);
    this.leases.set(projectId, (this.leases.get(projectId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.leases.get(projectId) ?? 1) - 1;
      if (next <= 0) this.leases.delete(projectId);
      else this.leases.set(projectId, next);
      this.touch(projectId);
    };
  }

  getActive() {
    return this.activeId ? this.get(this.activeId) : null;
  }

  all() {
    return [...this.entries.values()].map((entry) => entry.sidecar).filter((sidecar) => sidecar.healthy);
  }

  async getOrCreate(project) {
    const existing = this.entries.get(project.id);
    if (existing) {
      existing.lastUsed = Date.now();
      if (!existing.sidecar.healthy) await existing.sidecar.ensureRunning();
      return existing.sidecar;
    }
    const pending = this.starting.get(project.id);
    if (pending) return pending;

    const promise = this.capacityQueue.then(async () => {
      const existingEntry = this.entries.get(project.id);
      if (existingEntry) {
        existingEntry.lastUsed = Date.now();
        if (!existingEntry.sidecar.healthy) await existingEntry.sidecar.ensureRunning();
        return existingEntry.sidecar;
      }
      if (this.entries.size >= this.max) {
        const candidates = [...this.entries.entries()]
          .filter(([id]) => id !== this.activeId && !this.leases.has(id))
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
        const victimId = candidates[0]?.[0];
        if (!victimId) {
          throw new Error(`Sidecar 池已满（${this.max}），所有项目均处于活动或租用状态`);
        }
        await this.stop(victimId, { reason: "capacity" });
      }
      const sidecar = this.sidecarFactory
        ? this.sidecarFactory(project)
        : new Sidecar({
            cwd: project.path,
            exe: this.exe,
            config: this.sidecarConfig,
            logger: this.logger?.child({ projectId: project.id }),
            metrics: this.metrics,
            projectId: project.id,
            environment: this.environmentProvider?.(project) ?? {},
            onLifecycle: (info) => this.emit("lifecycle", { ...info, projectId: project.id }),
          });
      await sidecar.start();
      this.entries.set(project.id, { project, sidecar, lastUsed: Date.now() });
      this.metrics?.setSidecarHealth(project.id, sidecar.snapshot());
      return sidecar;
    }).finally(() => {
      this.starting.delete(project.id);
    });

    this.capacityQueue = promise.catch(() => {});
    this.starting.set(project.id, promise);
    return promise;
  }

  async activate(project) {
    const sidecar = await this.getOrCreate(project);
    this.activeId = project.id;
    const entry = this.entries.get(project.id);
    if (entry) entry.lastUsed = Date.now();
    return sidecar;
  }

  /**
   * 停掉某个项目的 sidecar。
   * 停的那一刻无条件广播 interrupted（不等进程退出、不看 generation、不等新进程就绪），
   * 上层据此收敛「运行中」状态；sessionIds 由调用方补（如任务持有的会话）与在飞请求合并。
   * @param {string} projectId
   * @param {{ reason?: string, sessionIds?: string[] }} [options]
   */
  async stop(projectId, { reason = "stop", sessionIds = [] } = {}) {
    const tracked = new Set(sessionIds.filter(Boolean));
    const stopping = this.entries.get(projectId)?.sidecar ?? null;
    for (const id of stopping?.interruptedSessions?.() ?? []) tracked.add(id);
    this.emit("interrupted", { projectId, reason, sessionIds: [...tracked] });

    const pending = this.starting.get(projectId);
    if (pending) {
      void pending.then(async (sidecar) => {
        await sidecar.stop();
        const current = this.entries.get(projectId);
        if (current?.sidecar === sidecar) {
          this.entries.delete(projectId);
          this.emit("stopped", projectId);
        }
      }).catch(() => {});
    }
    const entry = this.entries.get(projectId);
    if (!entry) return;
    await entry.sidecar.stop();
    this.entries.delete(projectId);
    this.leases.delete(projectId);
    if (this.activeId === projectId) this.activeId = null;
    this.metrics?.setSidecarHealth(projectId, { state: "stopped", healthy: false });
    this.emit("stopped", projectId);
  }

  startReaper() {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      const cutoff = Date.now() - this.idleMs;
      for (const [id, entry] of this.entries) {
        if (id !== this.activeId && !this.leases.has(id) && entry.lastUsed < cutoff) {
          this.logger?.info("sidecar idle eviction", {
            event: "sidecar.idle_eviction",
            projectId: id,
          });
          void this.stop(id, { reason: "idle" });
        }
      }
    }, 60 * 1000);
    this.reaper.unref?.();
  }

  stopReaper() {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = null;
  }

  async stopAll() {
    this.stopReaper();
    const pending = [...this.starting.values()];
    this.starting.clear();
    await Promise.allSettled(pending.map(async (promise) => {
      const sidecar = await promise;
      await sidecar.stop();
    }));
    await Promise.allSettled([...this.entries.values()].map((entry) => entry.sidecar.stop()));
    this.entries.clear();
    this.leases.clear();
    this.activeId = null;
  }
}

module.exports = { SidecarPool };
