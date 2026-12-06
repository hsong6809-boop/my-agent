const fs = require("fs");
const path = require("path");

const BACKUP_GENERATIONS = 3;

const CONSOLE_FALLBACK = {
  debug(...args) {
    console.debug(...args);
  },
  info(...args) {
    console.info(...args);
  },
  warn(...args) {
    console.warn(...args);
  },
  error(...args) {
    console.error(...args);
  },
};

let injectedLogger = null;

function activeLogger() {
  return injectedLogger ?? CONSOLE_FALLBACK;
}

class AtomicJsonStore {
  /**
   * 全局注入 logger（兼容 lib/logger.js 的 Logger/ChildLogger 或任意同形对象）；
   * 传 null 恢复 console 兜底。
   */
  static setLogger(logger) {
    injectedLogger = null;
    if (!logger || typeof logger !== "object") return;
    // Logger 的方法依赖 this，必须绑定后再存
    const pick = (level) =>
      typeof logger[level] === "function"
        ? logger[level].bind(logger)
        : CONSOLE_FALLBACK[level];
    injectedLogger = {
      debug: pick("debug"),
      info: pick("info"),
      warn: pick("warn"),
      error: pick("error"),
    };
  }

  static getLogger() {
    return activeLogger();
  }

  constructor(filePath, defaultValue = {}) {
    this.filePath = filePath;
    this.defaultValue = defaultValue;
    this._degraded = false;
    this._recoveredFrom = null;
  }

  /** 主文件与所有备份都不可用、只能回退默认值时为 true */
  get degraded() {
    return this._degraded;
  }

  /** 最近一次从哪个备份恢复，形如 "bak.1"；未恢复过为 null */
  get recoveredFrom() {
    return this._recoveredFrom;
  }

  read() {
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return this._readWithoutPrimary();
      // I/O 失败（EBUSY/EPERM/EACCES）不代表内容损坏；此时回退默认值会在下次写盘时
      // 把空文档覆盖上去，所以直接抛给调用方。
      throw err;
    }
    try {
      return JSON.parse(raw);
    } catch (err) {
      return this._recoverFromBackups(err);
    }
  }

  write(value) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    try {
      this._rotateBackups();
      fs.renameSync(temp, this.filePath);
    } catch (err) {
      // 提交步失败：主文件若已被轮转走，从 bak.1 回滚，保证「失败 = 状态不变」
      if (!fs.existsSync(this.filePath) && fs.existsSync(this._backupPath(1))) {
        try {
          fs.renameSync(this._backupPath(1), this.filePath);
        } catch (rollbackError) {
          activeLogger().warn("atomic-json rollback failed", {
            file: this.filePath,
            error: rollbackError?.message ?? String(rollbackError),
          });
        }
      }
      try {
        fs.unlinkSync(temp);
      } catch {}
      activeLogger().error("atomic-json write failed", {
        file: this.filePath,
        temp,
        error: err?.message ?? String(err),
      });
      throw err;
    }
    return value;
  }

  update(mutator) {
    const current = this.read();
    const next = mutator(current);
    this.write(next);
    return next;
  }

  _backupPath(generation) {
    return `${this.filePath}.bak.${generation}`;
  }

  /** 主文件不存在（首次运行）：静默尝试备份，不告警、不置 degraded */
  _readWithoutPrimary() {
    for (let i = 1; i <= BACKUP_GENERATIONS; i++) {
      try {
        const value = JSON.parse(fs.readFileSync(this._backupPath(i), "utf8"));
        this._recoveredFrom = `bak.${i}`;
        activeLogger().debug("atomic-json primary file missing, loaded backup", {
          file: this.filePath,
          backup: this._recoveredFrom,
        });
        return value;
      } catch {}
    }
    return structuredClone(this.defaultValue);
  }

  _recoverFromBackups(primaryError) {
    const logger = activeLogger();
    for (let i = 1; i <= BACKUP_GENERATIONS; i++) {
      try {
        const value = JSON.parse(fs.readFileSync(this._backupPath(i), "utf8"));
        this._recoveredFrom = `bak.${i}`;
        logger.warn(`atomic-json recovered from bak.${i}`, {
          file: this.filePath,
          backup: this._recoveredFrom,
          error: primaryError?.message ?? String(primaryError),
        });
        return value;
      } catch {}
    }
    const quarantined = this._quarantineCorrupt();
    this._degraded = true;
    logger.error("atomic-json fell back to defaults: primary and all backups unreadable", {
      file: this.filePath,
      quarantined,
      error: primaryError?.message ?? String(primaryError),
    });
    return structuredClone(this.defaultValue);
  }

  _quarantineCorrupt() {
    if (!fs.existsSync(this.filePath)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = `${this.filePath}.corrupt-${stamp}`;
    try {
      fs.renameSync(this.filePath, target);
      return target;
    } catch (err) {
      activeLogger().warn("atomic-json could not quarantine corrupted file", {
        file: this.filePath,
        error: err?.message ?? String(err),
      });
      return null;
    }
  }

  /** .bak.3 删除 → .bak.2→.bak.3 → .bak.1→.bak.2 → 主文件→.bak.1，全部 rename */
  _rotateBackups() {
    this._dropIfExists(this._backupPath(BACKUP_GENERATIONS));
    for (let i = BACKUP_GENERATIONS - 1; i >= 1; i--) {
      this._renameIfExists(this._backupPath(i), this._backupPath(i + 1));
    }
    this._renameIfExists(this.filePath, this._backupPath(1));
  }

  _dropIfExists(target) {
    try {
      fs.rmSync(target, { force: true });
    } catch (err) {
      activeLogger().warn("atomic-json backup cleanup skipped", {
        target,
        error: err?.message ?? String(err),
      });
    }
  }

  _renameIfExists(from, to) {
    if (!fs.existsSync(from)) return;
    try {
      fs.renameSync(from, to);
    } catch (err) {
      // 跨设备/权限问题只跳过该代，绝不抛给调用方
      activeLogger().warn("atomic-json backup rotation step skipped", {
        from,
        to,
        error: err?.message ?? String(err),
      });
    }
  }
}

module.exports = { AtomicJsonStore };
