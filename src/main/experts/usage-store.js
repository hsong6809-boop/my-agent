const { AtomicJsonStore } = require("../lib/atomic-json");

const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };
const MAX_SESSIONS_PER_AGENT = 500;

function emptyUsage() {
  return { version: 1, usage: {} };
}

/** 记录专家/团队 agent 的使用次数与最近使用时间，供专家库展示。 */
class ExpertUsageStore {
  /** @param {{ filePath: string, logger?: import("../lib/logger").LoggerLike }} options */
  constructor(options = /** @type {any} */ ({})) {
    const { filePath, logger = quietLogger } = options;
    if (!filePath) throw new Error("ExpertUsageStore 需要 filePath");
    this.logger = logger.child ? logger.child({ component: "expert-usage-store" }) : logger;
    this.store = new AtomicJsonStore(filePath, emptyUsage());
  }

  read() {
    const value = this.store.read();
    if (!value || value.version !== 1 || !value.usage || typeof value.usage !== "object") return emptyUsage();
    return value;
  }

  record(agentName, sessionId) {
    if (typeof agentName !== "string" || !agentName.startsWith("expert-")) return null;
    const state = this.read();
    const usage = state.usage[agentName] ?? { runs: 0, sessions: [], lastUsedAt: null };
    usage.runs += 1;
    if (typeof sessionId === "string" && sessionId && !usage.sessions.includes(sessionId)) {
      usage.sessions.push(sessionId);
      if (usage.sessions.length > MAX_SESSIONS_PER_AGENT) usage.sessions = usage.sessions.slice(-MAX_SESSIONS_PER_AGENT);
    }
    usage.lastUsedAt = new Date().toISOString();
    state.usage[agentName] = usage;
    this.store.write(state);
    return { ...usage, sessions: usage.sessions.length };
  }

  list() {
    const result = {};
    for (const [agentName, usage] of Object.entries(this.read().usage)) {
      result[agentName] = {
        runs: Number(usage.runs) || 0,
        sessions: Array.isArray(usage.sessions) ? usage.sessions.length : 0,
        lastUsedAt: usage.lastUsedAt ?? null,
      };
    }
    return result;
  }

  prune(predicate) {
    if (typeof predicate !== "function") return;
    const state = this.read();
    let changed = false;
    for (const agentName of Object.keys(state.usage)) {
      if (predicate(agentName)) {
        delete state.usage[agentName];
        changed = true;
      }
    }
    if (changed) this.store.write(state);
  }
}

module.exports = { ExpertUsageStore };
