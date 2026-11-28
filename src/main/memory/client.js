const crypto = require("crypto");
const path = require("path");
const { fork } = require("child_process");
const { AppError } = require("../lib/errors");
const {
  PROTOCOL,
  DEFAULT_MODEL_ID,
  DEFAULT_DIMENSION,
  DEFAULT_DTYPE,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  errorRecord,
  isProtocolMessage,
  normalizeInitOptions,
  normalizeTexts,
  silentLogger,
} = require("./embedding");

function positiveTimeout(value, fallback, label) {
  if (value == null) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new AppError("EMBEDDING_INVALID_CONFIG", `${label} 必须是正数`, { status: 400 });
  }
  return value;
}

function getUtilityProcess() {
  if (!process.versions?.electron) return null;
  try {
    return require("electron")?.utilityProcess ?? null;
  } catch {
    return null;
  }
}

class EmbeddingWorkerClient {
  constructor({
    workerPath = path.resolve(__dirname, "../memory-worker.js"),
    backend = "auto",
    workerFactory = null,
    forkImpl = fork,
    utilityProcessImpl = null,
    cwd = process.cwd(),
    env = null,
    logger = silentLogger,
    modelId = DEFAULT_MODEL_ID,
    dimension = modelId === DEFAULT_MODEL_ID ? DEFAULT_DIMENSION : null,
    dtype = DEFAULT_DTYPE,
    allowRemoteModels = false,
    cacheDir = null,
    localModelPath = null,
    startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    if (!["auto", "fork", "utilityProcess"].includes(backend)) {
      throw new AppError("EMBEDDING_INVALID_CONFIG", "backend 必须是 auto、fork 或 utilityProcess", { status: 400 });
    }
    this.workerPath = path.resolve(workerPath);
    this.backend = backend;
    this.workerFactory = workerFactory;
    this.forkImpl = forkImpl;
    this.utilityProcessImpl = utilityProcessImpl;
    this.cwd = cwd;
    this.env = env;
    this.logger = logger;
    this.modelConfig = {
      modelId,
      dimension,
      dtype,
      allowRemoteModels,
      cacheDir,
      localModelPath,
    };
    this.startupTimeoutMs = positiveTimeout(startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS, "startupTimeoutMs");
    this.initTimeoutMs = positiveTimeout(initTimeoutMs, DEFAULT_INIT_TIMEOUT_MS, "initTimeoutMs");
    this.requestTimeoutMs = positiveTimeout(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs");
    this.shutdownTimeoutMs = positiveTimeout(shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS, "shutdownTimeoutMs");
    this.state = "stopped";
    this.runtime = null;
    this.child = null;
    this.pending = new Map();
    this.startup = null;
    this.startPromise = null;
    this.shutdownPromise = null;
    this.workerStatus = null;
    this.lastError = null;
    this.exitInfo = null;
    this.requestPrefix = crypto.randomUUID();
    this.requestSequence = 0;
  }

  get pendingCount() {
    return this.pending.size;
  }

  snapshot() {
    const workerStatus = this.workerStatus;
    const workerAlive = Boolean(this.runtime && !this.runtime.exited);
    const ready = this.state === "ready" && workerAlive;
    const currentWorkerStatus = workerAlive && (this.state === "ready" || this.state === "idle") ? workerStatus : null;
    return {
      state: currentWorkerStatus?.state ?? this.state,
      processState: this.state,
      mode: ready ? "vector" : "lexical",
      ready,
      workerAlive,
      modelId: currentWorkerStatus?.modelId ?? this.modelConfig.modelId,
      dimension: currentWorkerStatus?.dimension ?? this.modelConfig.dimension,
      expectedDimension: currentWorkerStatus?.expectedDimension ?? this.modelConfig.dimension,
      modelSource: ready ? currentWorkerStatus?.modelSource ?? "unavailable" : "unavailable",
      allowRemoteModels: currentWorkerStatus?.allowRemoteModels ?? this.modelConfig.allowRemoteModels,
      cacheDir: currentWorkerStatus?.cacheDir ?? this.modelConfig.cacheDir,
      localModelPath: currentWorkerStatus?.localModelPath ?? this.modelConfig.localModelPath,
      dtype: currentWorkerStatus?.dtype ?? this.modelConfig.dtype,
      backend: this.runtime?.backend ?? this.backend,
      error: this.lastError ?? workerStatus?.error ?? null,
    };
  }

  start() {
    if (this.state === "idle" || this.state === "ready") return Promise.resolve(this.snapshot());
    if (this.startPromise) return this.startPromise;
    if (this.state === "stopping") {
      return Promise.reject(new AppError("EMBEDDING_STOPPING", "embedding worker 正在停止", { status: 503 }));
    }
    this.state = "starting";
    this.lastError = null;
    this.workerStatus = null;
    this.exitInfo = null;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new AppError("EMBEDDING_START_TIMEOUT", `embedding worker 启动超时（${this.startupTimeoutMs}ms）`, {
          status: 503,
          details: { timeoutMs: this.startupTimeoutMs },
        });
        this.lastError = errorRecord(error);
        this.#rejectStartup(error);
        if (this.state === "starting") this.state = "failed";
        this.#killRuntime(this.runtime);
        reject(error);
      }, this.startupTimeoutMs);
      this.startup = {
        resolve: () => {
          clearTimeout(timer);
          this.state = "idle";
          resolve(this.snapshot());
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      try {
        this.#spawn();
      } catch (err) {
        const error = new AppError("EMBEDDING_START_FAILED", `无法启动 embedding worker：${err?.message ?? err}`, {
          status: 503,
          details: { reason: err?.message ?? String(err) },
        });
        this.lastError = errorRecord(error);
        this.#rejectStartup(error);
        if (this.state === "starting") this.state = "failed";
        this.logger.error("memory embedding worker spawn failed", {
          event: "memory.embedding.spawn_failed",
          error: error.message,
        });
      }
    }).finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    return promise;
  }

  async initialize(input = {}) {
    if (this.startPromise) await this.startPromise;
    const options = { ...this.modelConfig, ...input };
    try {
      const status = await this.#request("initialize", { options }, this.initTimeoutMs);
      this.workerStatus = status;
      this.modelConfig = { ...this.modelConfig, ...options };
      if (status.ready) this.state = "ready";
      return status;
    } catch (err) {
      this.lastError = errorRecord(err);
      if (this.state !== "stopping" && this.state !== "stopped") this.state = "idle";
      throw err;
    }
  }

  async embed(texts, options = {}) {
    const normalized = normalizeTexts(texts);
    if (this.startPromise) await this.startPromise;
    const result = await this.#request("embed", { texts: normalized, options }, this.requestTimeoutMs);
    if (result?.dimension) this.workerStatus = { ...(this.workerStatus ?? {}), dimension: result.dimension };
    return result;
  }

  async status() {
    if (this.startPromise) await this.startPromise;
    if (!this.runtime || this.runtime.exited || this.state === "stopping") return this.snapshot();
    const status = await this.#request("status", {}, this.requestTimeoutMs);
    this.workerStatus = status;
    return status;
  }

  async request(method, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.startPromise) await this.startPromise;
    if (this.state === "stopping") {
      throw new AppError("EMBEDDING_STOPPING", "embedding worker 正在停止", { status: 503 });
    }
    return this.#request(method, params, timeoutMs);
  }

  #request(method, params, timeoutMs) {
    const runtime = this.runtime;
    if (!runtime || runtime.exited) {
      throw new AppError("EMBEDDING_WORKER_NOT_RUNNING", "embedding worker 未运行", { status: 503 });
    }
    const id = `${this.requestPrefix}:${++this.requestSequence}`;
    const message = {
      protocol: PROTOCOL.name,
      version: PROTOCOL.version,
      type: "request",
      id,
      method,
      params,
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new AppError("EMBEDDING_REQUEST_TIMEOUT", `embedding ${method} 请求超时`, {
          status: 408,
          details: { method, timeoutMs },
          requestId: id,
        }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, runtime });
      try {
        runtime.send(message);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new AppError("EMBEDDING_SEND_FAILED", `无法发送 embedding ${method} 请求：${err?.message ?? err}`, {
          status: 503,
          requestId: id,
        }));
      }
    });
  }

  shutdown({ timeoutMs = this.shutdownTimeoutMs } = {}) {
    if (this.shutdownPromise) return this.shutdownPromise;
    const timeout = positiveTimeout(timeoutMs, this.shutdownTimeoutMs, "timeoutMs");
    const promise = this.#shutdown(timeout).finally(() => {
      if (this.shutdownPromise === promise) this.shutdownPromise = null;
    });
    this.shutdownPromise = promise;
    return promise;
  }

  async #shutdown(timeoutMs) {
    if (this.state !== "stopped") this.state = "stopping";
    this.#rejectStartup(new AppError("EMBEDDING_STOPPING", "embedding worker 启动已取消", { status: 503 }));
    const starting = this.startPromise;
    if (starting) await starting.catch(() => {});
    const runtime = this.runtime;
    if (!runtime) {
      this.state = "stopped";
      this.workerStatus = null;
      return this.snapshot();
    }

    const deadline = Date.now() + timeoutMs;
    let graceful = false;
    if (!runtime.exited) {
      try {
        await this.#request("shutdown", {}, timeoutMs);
        graceful = true;
      } catch (err) {
        this.logger.warn("memory embedding graceful shutdown failed", {
          event: "memory.embedding.shutdown_failed",
          error: err?.message ?? String(err),
        });
      }
    }
    if (!runtime.exited) {
      const waitMs = graceful ? Math.max(50, deadline - Date.now()) : Math.max(0, deadline - Date.now());
      const exited = await this.#waitForExit(runtime, waitMs);
      if (!exited) {
        this.logger.warn("memory embedding worker forced to stop", {
          event: "memory.embedding.shutdown_forced",
          timeoutMs,
        });
        this.#killRuntime(runtime);
      }
    }
    this.#rejectPending(new AppError("EMBEDDING_WORKER_STOPPED", "embedding worker 已停止", { status: 503 }));
    if (this.runtime === runtime) {
      this.runtime = null;
      this.child = null;
    }
    this.state = "stopped";
    this.workerStatus = null;
    return this.snapshot();
  }

  #spawn() {
    const env = { ...process.env, ...(this.env ?? {}) };
    let child;
    let send;
    let backend;
    if (this.workerFactory) {
      child = this.workerFactory(this.workerPath, { cwd: this.cwd, env });
      send = (message) => {
        if (typeof child.postMessage === "function") child.postMessage(message);
        else child.send(message);
      };
      backend = "fake";
    } else {
      const utilityProcess = this.utilityProcessImpl ?? (
        this.backend === "utilityProcess" || (this.backend === "auto" && process.versions?.electron)
          ? getUtilityProcess()
          : null
      );
      if (utilityProcess?.fork) {
        child = utilityProcess.fork(this.workerPath, [], {
          cwd: this.cwd,
          env,
          execArgv: [],
          stdio: ["ignore", "pipe", "pipe"],
          serviceName: "lian code Memory Embedding",
        });
        send = (message) => child.postMessage(message);
        backend = "utilityProcess";
      } else {
        if (this.backend === "utilityProcess") {
          throw new Error("当前 Electron 环境不提供 utilityProcess");
        }
        if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = "1";
        child = this.forkImpl(this.workerPath, [], {
          cwd: this.cwd,
          env,
          execArgv: [],
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        send = (message) => child.send(message);
        backend = "fork";
      }
    }
    if (!child || typeof child.on !== "function") throw new Error("worker 必须实现 EventEmitter 接口");
    const runtime = {
      child,
      send,
      backend,
      exited: false,
      exitPromise: null,
      resolveExit: null,
    };
    runtime.exitPromise = new Promise((resolve) => {
      runtime.resolveExit = resolve;
    });
    this.runtime = runtime;
    this.child = child;
    child.on("message", (message) => this.#handleMessage(runtime, message));
    child.on("error", (err) => this.#handleError(runtime, err));
    child.once("exit", (code, signal) => this.#handleExit(runtime, code, signal));
    child.stdout?.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) this.logger.debug("memory embedding worker stdout", { detail: text.slice(0, 2000) });
    });
    child.stderr?.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) this.logger.warn("memory embedding worker stderr", { detail: text.slice(0, 2000) });
    });
    this.logger.info("memory embedding worker starting", {
      event: "memory.embedding.worker_starting",
      backend,
      workerPath: this.workerPath,
    });
  }

  #handleMessage(runtime, message) {
    if (this.runtime !== runtime || !isProtocolMessage(message)) return;
    if (message.type === "event" && message.event === "ready") {
      if (this.state !== "starting" || !this.startup) return;
      const startup = this.startup;
      this.startup = null;
      startup.resolve();
      this.logger.info("memory embedding worker ready", {
        event: "memory.embedding.worker_ready",
        backend: runtime.backend,
      });
      return;
    }
    if (message.type !== "response" || typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending || pending.runtime !== runtime) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.ok === true) {
      pending.resolve(message.result);
      return;
    }
    const error = message.error ?? {};
    pending.reject(new AppError(
      typeof error.code === "string" ? error.code : "EMBEDDING_WORKER_ERROR",
      typeof error.message === "string" ? error.message : "embedding worker 请求失败",
      {
        status: Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502,
        details: error.details,
        requestId: message.id,
      },
    ));
  }

  #handleError(runtime, err) {
    if (this.runtime !== runtime) return;
    const error = new AppError("EMBEDDING_WORKER_ERROR", `embedding worker 错误：${err?.message ?? err}`, { status: 503 });
    this.lastError = errorRecord(error);
    this.#rejectStartup(error);
    this.#rejectPending(error);
    this.#killRuntime(runtime);
    if (this.state !== "stopping") this.state = "failed";
    this.logger.error("memory embedding worker error", {
      event: "memory.embedding.worker_error",
      error: error.message,
    });
  }

  #handleExit(runtime, code, signal) {
    runtime.exited = true;
    runtime.resolveExit?.({ code, signal });
    if (this.runtime !== runtime) return;
    this.runtime = null;
    this.child = null;
    this.exitInfo = { code, signal };
    const error = new AppError("EMBEDDING_WORKER_EXIT", `embedding worker 已退出（code=${code}, signal=${signal ?? "none"}）`, {
      status: 503,
      details: this.exitInfo,
    });
    this.#rejectStartup(error);
    this.#rejectPending(error);
    if (this.state !== "stopping") {
      this.lastError = errorRecord(error);
      this.state = "failed";
      this.logger.error("memory embedding worker exited", {
        event: "memory.embedding.worker_exit",
        code,
        signal,
      });
    }
  }

  #rejectStartup(error) {
    const startup = this.startup;
    if (!startup) return;
    this.startup = null;
    startup.reject(error);
  }

  #rejectPending(error) {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  #killRuntime(runtime) {
    if (!runtime || runtime.exited) return;
    try {
      runtime.child.kill();
    } catch (err) {
      this.logger.warn("memory embedding worker kill failed", {
        event: "memory.embedding.kill_failed",
        error: err?.message ?? String(err),
      });
    }
  }

  #waitForExit(runtime, timeoutMs) {
    if (runtime.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (exited) => {
        clearTimeout(timer);
        resolve(exited);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      void runtime.exitPromise.then(() => finish(true));
    });
  }
}

class EmbeddingService {
  constructor({
    enabled = true,
    modelId = DEFAULT_MODEL_ID,
    dimension = modelId === DEFAULT_MODEL_ID ? DEFAULT_DIMENSION : null,
    dtype = DEFAULT_DTYPE,
    allowRemoteModels = false,
    cacheDir = null,
    localModelPath = null,
    logger = silentLogger,
    client = null,
    clientFactory = null,
    workerPath = null,
    backend = "auto",
    workerFactory = null,
    forkImpl = null,
    utilityProcessImpl = null,
    cwd = process.cwd(),
    env = null,
    startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    this.enabled = enabled !== false;
    this.logger = logger;
    this.modelOptions = normalizeInitOptions({
      modelId,
      dimension,
      dtype,
      allowRemoteModels,
      cacheDir,
      localModelPath,
    });
    const clientOptions = {
      ...this.modelOptions,
      logger,
      backend,
      cwd,
      env,
      startupTimeoutMs,
      initTimeoutMs,
      requestTimeoutMs,
      shutdownTimeoutMs,
      ...(workerPath ? { workerPath } : {}),
      ...(workerFactory ? { workerFactory } : {}),
      ...(forkImpl ? { forkImpl } : {}),
      ...(utilityProcessImpl ? { utilityProcessImpl } : {}),
    };
    this.client = client ?? (clientFactory ? clientFactory(clientOptions) : new EmbeddingWorkerClient(clientOptions));
    if (!this.client || typeof this.client.initialize !== "function") {
      throw new AppError("EMBEDDING_INVALID_CONFIG", "client 必须实现 initialize/embed/shutdown", { status: 400 });
    }
    this.state = this.enabled ? "idle" : "disabled";
    this.workerStatus = null;
    this.lastError = null;
    this.fallbackReason = this.enabled ? "embedding 尚未初始化" : "embedding 已禁用";
    this.startPromise = null;
    this.shutdownPromise = null;
    this.lastRetryAt = 0;
  }

  status() {
    const workerSnapshot = this.client.snapshot?.();
    if (this.state === "ready" && workerSnapshot?.workerAlive === false) {
      this.state = "lexical";
      this.workerStatus = null;
      this.lastError = workerSnapshot.error ?? {
        code: "EMBEDDING_WORKER_EXIT",
        message: "embedding worker 已退出",
        status: 503,
      };
      this.fallbackReason = `本地 embedding 不可用，已降级为 lexical：${this.lastError.message}`;
    }
    const ready = this.enabled && this.state === "ready";
    return {
      enabled: this.enabled,
      state: this.state,
      mode: ready ? "vector" : (this.enabled ? "lexical" : "unavailable"),
      ready,
      fallback: this.enabled && !ready,
      modelId: this.modelOptions.modelId,
      dimension: this.workerStatus?.dimension ?? this.modelOptions.dimension,
      expectedDimension: this.modelOptions.dimension,
      modelSource: ready ? (this.modelOptions.allowRemoteModels ? "huggingface-or-cache" : "local") : "unavailable",
      allowRemoteModels: this.modelOptions.allowRemoteModels,
      cacheDir: this.modelOptions.cacheDir,
      localModelPath: this.modelOptions.localModelPath,
      dtype: this.modelOptions.dtype,
      reason: ready ? null : this.fallbackReason,
      error: this.lastError ?? this.workerStatus?.error ?? null,
    };
  }

  start() {
    if (!this.enabled) return Promise.resolve(this.status());
    if (this.state === "ready") return Promise.resolve(this.status());
    if (this.startPromise) return this.startPromise;
    this.state = "starting";
    this.fallbackReason = "embedding 正在初始化";
    const promise = (async () => {
      try {
        await this.client.start();
        const status = await this.client.initialize(this.modelOptions);
        if (!status?.ready) throw new AppError("EMBEDDING_NOT_READY", "embedding worker 未报告模型就绪", { status: 503 });
        this.workerStatus = status;
        this.lastError = null;
        this.fallbackReason = null;
        this.state = "ready";
        this.logger.info("memory embedding service ready", {
          event: "memory.embedding.service_ready",
          modelId: this.modelOptions.modelId,
        });
      } catch (err) {
        await this.#degrade(err);
      }
      return this.status();
    })().finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    return promise;
  }

  async embed(texts, options = {}) {
    const normalized = normalizeTexts(texts);
    if (!this.enabled) return this.#fallbackResult();
    if (this.startPromise) await this.startPromise;
    if (this.state === "idle" || this.state === "stopped") await this.start();
    if (this.state === "lexical" && Date.now() - this.lastRetryAt > 60_000) {
      this.lastRetryAt = Date.now();
      await this.start();
    }
    if (this.state !== "ready") return this.#fallbackResult();
    try {
      const result = await this.client.embed(normalized, options);
      if (!Array.isArray(result?.vectors) || result.vectors.length !== normalized.length) {
        throw new AppError("EMBEDDING_INVALID_OUTPUT", "embedding client 返回了无效结果", { status: 502 });
      }
      this.workerStatus = { ...(this.workerStatus ?? {}), dimension: result.dimension };
      return {
        mode: "vector",
        vectors: result.vectors,
        dimension: result.dimension,
        modelId: result.modelId ?? this.modelOptions.modelId,
        inputType: result.inputType ?? options.inputType ?? null,
      };
    } catch (err) {
      await this.#degrade(err);
      return this.#fallbackResult();
    }
  }

  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    const promise = (async () => {
      if (this.startPromise) await this.startPromise.catch(() => {});
      await this.client.shutdown?.();
      this.workerStatus = null;
      this.state = this.enabled ? "stopped" : "disabled";
      this.fallbackReason = this.enabled ? "embedding worker 已停止" : "embedding 已禁用";
      return this.status();
    })().finally(() => {
      if (this.shutdownPromise === promise) this.shutdownPromise = null;
    });
    this.shutdownPromise = promise;
    return promise;
  }

  async #degrade(err) {
    const error = errorRecord(err);
    this.lastError = error;
    this.workerStatus = null;
    this.state = this.enabled ? "lexical" : "disabled";
    this.lastRetryAt = Date.now();
    this.fallbackReason = `本地 embedding 不可用，已降级为 lexical：${error.message}`;
    this.logger.warn("memory embedding lexical fallback", {
      event: "memory.embedding.lexical_fallback",
      code: error.code,
      error: error.message,
    });
    await this.client.shutdown?.().catch(() => {});
  }

  #fallbackResult() {
    return {
      mode: this.enabled ? "lexical" : "unavailable",
      vectors: null,
      dimension: this.modelOptions.dimension,
      modelId: this.modelOptions.modelId,
      reason: this.fallbackReason,
      error: this.lastError,
    };
  }
}

module.exports = {
  EmbeddingService,
  EmbeddingWorkerClient,
  getUtilityProcess,
  positiveTimeout,
};
