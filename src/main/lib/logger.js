const fs = require("fs");
const path = require("path");

const SENSITIVE = /(password|token|secret|authorization|api[-_]?key|credential)/i;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * @typedef {object} LoggerOptions
 * @property {string} [filePath]
 * @property {"debug" | "info" | "warn" | "error"} [level]
 * @property {number} [maxBytes]
 */

/**
 * @typedef {object} LoggerLike
 * @property {(context?: Record<string, *>) => any} [child]
 * @property {(message: string, fields?: Record<string, *>) => void} debug
 * @property {(message: string, fields?: Record<string, *>) => void} info
 * @property {(message: string, fields?: Record<string, *>) => void} warn
 * @property {(message: string, fields?: Record<string, *>) => void} error
 * @property {() => number} [flush]
 */

/**
 * @param {*} value
 * @returns {*}
 */
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE.test(key) ? "[redacted]" : redact(item);
  }
  return out;
}

class Logger {
  /** @param {LoggerOptions} [options] */
  constructor({ filePath, level = "info", maxBytes = 5 * 1024 * 1024 } = {}) {
    this.filePath = filePath;
    this.level = LEVELS[level] ?? LEVELS.info;
    this.maxBytes = maxBytes;
    /** 磁盘上当前日志文件的大小；null = 还没量过，首次写入时 statSync 一次 */
    this.bytesOnDisk = null;
    this.dirReady = false;
    /** 待批量落盘的整行日志 */
    this.pending = [];
    this.flushHandle = null;
  }

  /**
   * @param {Record<string, *>} [context]
   * @returns {ChildLogger}
   */
  child(context = {}) {
    return new ChildLogger(this, context);
  }

  /**
   * @param {string} level
   * @param {string} message
   * @param {Record<string, *>} [fields]
   */
  log(level, message, fields = {}) {
    if ((LEVELS[level] ?? LEVELS.info) < this.level) return;
    const record = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...redact(fields),
    };
    const line = `${JSON.stringify(record)}\n`;
    if (!this.filePath) {
      const sink = level === "error" || level === "warn" ? console.error : console.log;
      sink(line.trimEnd());
      return;
    }
    // 可观测性优先：告警与错误必须立刻落盘，顺带把队列里的普通日志一起写掉保序
    if (level === "error" || level === "warn") {
      const lines = this.pending;
      this.pending = [];
      if (this.flushHandle) {
        clearImmediate(this.flushHandle);
        this.flushHandle = null;
      }
      lines.push(line);
      this.#append(lines);
      return;
    }
    this.pending.push(line);
    this.#scheduleFlush();
  }

  /** 普通级别攒到下一个事件循环批量写：一次 appendFileSync 落多行 */
  #scheduleFlush() {
    if (this.flushHandle) return;
    this.flushHandle = setImmediate(() => {
      this.flushHandle = null;
      this.flush();
    });
    this.flushHandle.unref?.();
  }

  /**
   * 立即把队列写盘；返回写入字节数（0 = 队列本来就是空的）。
   * @returns {number}
   */
  flush() {
    if (!this.pending.length) return 0;
    const lines = this.pending;
    this.pending = [];
    return this.#append(lines);
  }

  /** 退出前调用：取消防抖句柄并落盘 */
  close() {
    if (this.flushHandle) {
      clearImmediate(this.flushHandle);
      this.flushHandle = null;
    }
    try {
      this.flush();
    } catch {}
  }

  /**
   * @param {string[]} lines
   * @returns {number}
   */
  #append(lines) {
    const text = lines.join("");
    const bytes = Buffer.byteLength(text, "utf8");
    try {
      if (this.bytesOnDisk === null) this.bytesOnDisk = this.#statSize();
      if (!this.dirReady) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      if (this.bytesOnDisk > 0 && this.bytesOnDisk + bytes > this.maxBytes) {
        fs.renameSync(this.filePath, `${this.filePath}.1`);
        this.bytesOnDisk = 0;
      }
      fs.appendFileSync(this.filePath, text, "utf8");
      this.bytesOnDisk += bytes;
      return bytes;
    } catch {
      // 落盘失败不放大成崩溃；下次写入重新量一次真实大小再试
      this.bytesOnDisk = null;
      return 0;
    }
  }

  #statSize() {
    try {
      return fs.statSync(this.filePath).size;
    } catch {
      return 0;
    }
  }

  /** @param {string} message @param {Record<string, *>} [fields] */
  debug(message, fields) { this.log("debug", message, fields); }
  /** @param {string} message @param {Record<string, *>} [fields] */
  info(message, fields) { this.log("info", message, fields); }
  /** @param {string} message @param {Record<string, *>} [fields] */
  warn(message, fields) { this.log("warn", message, fields); }
  /** @param {string} message @param {Record<string, *>} [fields] */
  error(message, fields) { this.log("error", message, fields); }
}

class ChildLogger {
  /**
   * @param {Logger} parent
   * @param {Record<string, *>} context
   */
  constructor(parent, context) {
    this.parent = parent;
    this.context = context;
  }

  /**
   * @param {Record<string, *>} [context]
   * @returns {ChildLogger}
   */
  child(context = {}) {
    return new ChildLogger(this.parent, { ...this.context, ...context });
  }

  /**
   * @param {string} level
   * @param {string} message
   * @param {Record<string, *>} [fields]
   */
  log(level, message, fields = {}) {
    this.parent.log(level, message, { ...this.context, ...fields });
  }

  /** @returns {number} */
  flush() { return this.parent.flush(); }

  /** 退出前调用，落盘父 logger 的队列 */
  close() { this.parent.close(); }

  /** @param {string} message @param {Record<string, *>} [fields] */
  debug(message, fields) { this.log("debug", message, fields); }
  /** @param {string} message @param {Record<string, *>} [fields] */
  info(message, fields) { this.log("info", message, fields); }
  /** @param {string} message @param {Record<string, *>} [fields] */
  warn(message, fields) { this.log("warn", message, fields); }
  /** @param {string} message @param {Record<string, *>} [fields] */
  error(message, fields) { this.log("error", message, fields); }
}

module.exports = { Logger, redact };
