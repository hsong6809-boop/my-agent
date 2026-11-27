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
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      if (fs.existsSync(this.filePath) && fs.statSync(this.filePath).size > this.maxBytes) {
        fs.renameSync(this.filePath, `${this.filePath}.1`);
      }
      fs.appendFileSync(this.filePath, line, "utf8");
    } catch {}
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
