const { AtomicJsonStore } = require("../lib/atomic-json");

const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

/**
 * 会话 -> agent 绑定。opencode 1.x 的会话没有可靠的扩展元数据落点，
 * 这里用本地 JSON 维护；会话删除后残留的绑定不影响运行。
 */
class SessionAgentStore {
  /** @param {{ filePath: string, logger?: import("../lib/logger").LoggerLike }} options */
  constructor(options = /** @type {any} */ ({})) {
    const { filePath, logger = quietLogger } = options;
    if (!filePath) throw new Error("SessionAgentStore 需要 filePath");
    this.logger = logger.child ? logger.child({ component: "expert-session-store" }) : logger;
    this.store = new AtomicJsonStore(filePath, { version: 1, bindings: {} });
  }

  read() {
    const value = this.store.read();
    if (!value || value.version !== 1 || !value.bindings || typeof value.bindings !== "object") {
      return { version: 1, bindings: {} };
    }
    return value;
  }

  get(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const agent = this.read().bindings[sessionId];
    return typeof agent === "string" && agent ? agent : null;
  }

  set(sessionId, agentName) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const state = this.read();
    if (typeof agentName === "string" && agentName) state.bindings[sessionId] = agentName;
    else delete state.bindings[sessionId];
    this.store.write(state);
    return this.get(sessionId);
  }

  remove(sessionId) {
    return this.set(sessionId, null);
  }

  stats() {
    const bindings = this.read().bindings;
    return { sessions: Object.keys(bindings).length, byAgent: bindings };
  }
}

module.exports = { SessionAgentStore };
