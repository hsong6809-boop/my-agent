const fs = require("fs");
const path = require("path");
const { redact } = require("./lib/logger");

class DataGovernanceService {
  /**
   * @param {{ userDataDir?: string, taskService?: *, memoryService?: *, sessionService?: *, logger?: import("./lib/logger").LoggerLike }} [options]
   */
  constructor({ userDataDir, taskService, memoryService, sessionService, logger } = {}) {
    this.userDataDir = userDataDir;
    this.taskService = taskService;
    this.memoryService = memoryService;
    this.sessionService = sessionService;
    this.logger = logger;
  }

  async export() {
    const [tasks, memories, sessions] = await Promise.all([
      this.taskService?.list?.() ?? [],
      this.memoryService?.list?.() ?? [],
      this.sessionService?.list?.() ?? [],
    ]);
    return redact({ exportedAt: new Date().toISOString(), tasks, memories, sessions });
  }

  async delete(scope, id) {
    if (scope === "task") return this.taskService?.delete?.(id);
    if (scope === "memory") return this.memoryService?.delete?.(id);
    if (scope === "session") return this.sessionService?.delete?.(id);
    if (scope === "logs") return this.deleteLogs();
    throw new Error(`不支持的删除范围: ${scope}`);
  }

  deleteLogs() {
    const logDir = path.join(this.userDataDir, "logs");
    if (!fs.existsSync(logDir)) return { ok: true, deleted: 0 };
    let deleted = 0;
    for (const name of fs.readdirSync(logDir)) {
      if (!name.endsWith(".jsonl")) continue;
      fs.unlinkSync(path.join(logDir, name));
      deleted += 1;
    }
    return { ok: true, deleted };
  }

  async sweep({ olderThanDays = 30, taskDays = olderThanDays, memoryDays = olderThanDays } = {}) {
    const now = Date.now();
    const tasks = await (this.taskService?.sweep?.(now - taskDays * 24 * 60 * 60 * 1000) ?? 0);
    const memories = await (this.memoryService?.sweep?.(now - memoryDays * 24 * 60 * 60 * 1000) ?? 0);
    return { tasks, memories };
  }
}

module.exports = { DataGovernanceService };
