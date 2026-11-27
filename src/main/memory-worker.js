const { AppError } = require("./lib/errors");
const { Logger } = require("./lib/logger");
const {
  PROTOCOL,
  EmbeddingEngine,
  errorRecord,
  isProtocolMessage,
  silentLogger,
} = require("./memory/embedding");

class MemoryEmbeddingWorker {
  constructor({ engine = null, logger = silentLogger, port = null, exitOnShutdown = false, exitImpl = null } = {}) {
    this.engine = engine ?? new EmbeddingEngine({ logger });
    this.logger = logger;
    this.port = port;
    this.exitOnShutdown = exitOnShutdown;
    this.exitImpl = exitImpl ?? ((code) => process.exit(code));
    this.closing = false;
    this.disconnectHandler = null;
  }

  async start({ port = this.port } = {}) {
    this.port = port ?? process.parentPort ?? (typeof process.send === "function" ? process : null);
    if (!this.port || typeof this.port.on !== "function" || (typeof this.port.postMessage !== "function" && typeof this.port.send !== "function")) {
      throw new Error("memory embedding worker 需要 parentPort 或 Node IPC channel");
    }
    this.port.on("message", (message) => {
      void this.#dispatch(message);
    });
    if (!port && !process.parentPort && typeof process.once === "function") {
      this.disconnectHandler = () => {
        void this.#closeFromParent();
      };
      process.once("disconnect", this.disconnectHandler);
    }
    await this.#send({
      protocol: PROTOCOL.name,
      version: PROTOCOL.version,
      type: "event",
      event: "ready",
    });
    this.logger.info("memory embedding worker started", { event: "memory.embedding.worker_started" });
    return this.engine.status();
  }

  async handle(message) {
    if (!isProtocolMessage(message) || message.type !== "request" || typeof message.id !== "string") {
      await this.#error(message, new AppError("EMBEDDING_PROTOCOL_ERROR", "无效的 embedding worker 协议消息", { status: 400 }));
      return;
    }
    if (this.closing) {
      await this.#error(message, new AppError("EMBEDDING_WORKER_CLOSING", "embedding worker 正在关闭", { status: 503 }));
      return;
    }
    try {
      let result;
      switch (message.method) {
        case "initialize":
          result = await this.engine.initialize(message.params?.options ?? {});
          break;
        case "embed":
          result = await this.engine.embed(message.params?.texts, message.params?.options ?? {});
          break;
        case "status":
          result = this.engine.status();
          break;
        case "shutdown":
          result = await this.engine.dispose();
          this.closing = true;
          break;
        default:
          throw new AppError("EMBEDDING_UNKNOWN_METHOD", `不支持的 embedding worker 方法：${String(message.method)}`, { status: 400 });
      }
      await this.#send({
        protocol: PROTOCOL.name,
        version: PROTOCOL.version,
        type: "response",
        id: message.id,
        ok: true,
        result,
      });
      if (message.method === "shutdown") this.#scheduleExit();
    } catch (err) {
      await this.#error(message, err);
    }
  }

  #dispatch(message) {
    void this.handle(message).catch((err) => {
      this.logger.error("memory embedding worker dispatch failed", {
        event: "memory.embedding.dispatch_failed",
        error: err?.message ?? String(err),
      });
    });
  }

  async #error(message, err) {
    const error = errorRecord(err);
    await this.#send({
      protocol: PROTOCOL.name,
      version: PROTOCOL.version,
      type: "response",
      id: typeof message?.id === "string" ? message.id : null,
      ok: false,
      error,
    });
    this.logger.warn("memory embedding worker request failed", {
      event: "memory.embedding.request_failed",
      method: message?.method,
      code: error.code,
      error: error.message,
    });
  }

  async #send(message) {
    try {
      if (typeof this.port?.postMessage === "function") {
        this.port.postMessage(message);
      } else if (this.port === process && typeof process.send === "function") {
        await new Promise((resolve) => {
          process.send(message, (err) => {
            if (err) this.#logSendError(err);
            resolve();
          });
        });
      } else if (typeof this.port?.send === "function") {
        this.port.send(message);
      } else {
        throw new Error("embedding worker IPC channel 不可用");
      }
    } catch (err) {
      this.#logSendError(err);
    }
  }

  #logSendError(err) {
    this.logger.error("memory embedding worker send failed", {
      event: "memory.embedding.send_failed",
      error: err?.message ?? String(err),
    });
  }

  #scheduleExit() {
    if (!this.exitOnShutdown) return;
    setImmediate(() => {
      if (this.disconnectHandler) process.removeListener?.("disconnect", this.disconnectHandler);
      this.exitImpl(0);
    });
  }

  async #closeFromParent() {
    if (this.closing) return;
    this.closing = true;
    await this.engine.dispose().catch(() => {});
    if (this.exitOnShutdown) this.exitImpl(0);
  }
}

if (require.main === module || process.parentPort) {
  const logger = new Logger().child({ component: "memory-embedding-worker" });
  const worker = new MemoryEmbeddingWorker({ logger, exitOnShutdown: true });
  worker.start().catch((err) => {
    logger.error("memory embedding worker failed to start", {
      event: "memory.embedding.worker_start_failed",
      error: err?.message ?? String(err),
    });
    process.exit(1);
  });
}

module.exports = { MemoryEmbeddingWorker };
