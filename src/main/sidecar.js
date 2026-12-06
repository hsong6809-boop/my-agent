const net = require("net");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const {
  DEFAULT_OPENCODE_CLI,
  SIDECAR_POLL_INTERVAL_MS,
  SIDECAR_READY_TIMEOUT_MS,
  SIDECAR_REQUEST_TIMEOUT_MS,
  SIDECAR_RESPONSE_MAX_BYTES,
  SIDECAR_GET_MAX_RETRIES,
  SIDECAR_RESTART_BASE_MS,
  SIDECAR_RESTART_MAX_MS,
  SIDECAR_LIVENESS_INTERVAL_MS,
  SIDECAR_LIVENESS_TIMEOUT_MS,
  IPC_MAX_BODY_BYTES,
} = require("../shared/constants");
const { AppError, normalizeError } = require("./lib/errors");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silentLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };
/** 诊断用的 stdout 尾巴：只留最近几行，不把引擎日志灌进主日志 */
const STDOUT_TAIL_LINES = 200;
/** 半行累积的上限，防止引擎不换行时无限涨 */
const STDOUT_PARTIAL_MAX_CHARS = 64 * 1024;
/** 连续多少次探活失败判定「活着但卡死」 */
const LIVENESS_FAILURES_BEFORE_RESTART = 2;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("net").AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

function failureResult(err, requestId, fallbackStatus = 0) {
  const error = normalizeError(err);
  const status = error.status === 500 ? fallbackStatus || 500 : error.status;
  return {
    ok: false,
    status,
    data: error.message,
    error: {
      code: error.code,
      message: error.message,
      status,
      details: error.details,
      requestId: error.requestId ?? requestId,
    },
  };
}

class Sidecar {
  /**
   * @param {object} options
   * @param {string} [options.exe]
   * @param {string} [options.cwd]
   * @param {Record<string, *>} [options.config]
   * @param {import("./lib/logger").LoggerLike} [options.logger]
   * @param {*} [options.metrics]
   * @param {string | null} [options.projectId]
   * @param {Record<string, string | undefined>} [options.environment]
   * @param {typeof spawn} [options.spawnImpl]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {(ms: number) => Promise<void>} [options.sleepImpl]
   * @param {((child: import("child_process").ChildProcess) => void) | null} [options.killImpl]
   * @param {((info: { type: string, generation: number, reason?: string | null }) => void) | null} [options.onLifecycle]
   */
  constructor({
    exe = DEFAULT_OPENCODE_CLI,
    cwd,
    config = {},
    logger = silentLogger,
    metrics = null,
    projectId = null,
    environment = {},
    spawnImpl = spawn,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    killImpl = null,
    onLifecycle = null,
  } = {}) {
    this.exe = exe;
    this.cwd = cwd;
    this.config = { ...config };
    this.logger = logger;
    this.metrics = metrics;
    this.projectId = projectId;
    this.environment = { ...environment };
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.killImpl = killImpl;
    this.onLifecycle = onLifecycle;
    this.port = 0;
    this.child = null;
    this.childGeneration = 0;
    this.generation = 0;
    this.state = "stopped";
    /** @type {Record<string, *> | null} */
    this.exitReason = null;
    this.restartAttempt = 0;
    this.startPromise = null;
    this.stopPromise = null;
    this.restartTimer = null;
    this.restartPromise = null;
    this.resolveRestart = null;
    this.rejectRestart = null;
    this.stopping = false;
    this.closed = false;
    /** stdout 半行累积 + 最近 200 行环形缓冲（诊断/错误信息用） */
    this.stdoutPartial = "";
    this.stdoutTail = [];
    this.livenessTimer = null;
    this.livenessFailures = 0;
    /** 仍在飞的请求所属会话，停进程时用来生成被中断的会话列表 */
    this.inflightSessions = new Map();
    /** 上次触发重启的原因，重启成功后随 lifecycle 一起广播 */
    this.restartReason = null;
    this.password = crypto.randomBytes(24).toString("base64url");
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  get healthy() {
    return this.state === "running" && Boolean(this.child) && !this.child.killed && this.child.exitCode === null;
  }

  get authHeaders() {
    const credentials = Buffer.from(`opencode:${this.password}`, "utf8").toString("base64");
    return { Authorization: `Basic ${credentials}` };
  }

  /** 最近 N 行 stdout，供诊断与错误信息使用 */
  recentStdout(limit = STDOUT_TAIL_LINES) {
    return this.stdoutTail.slice(-limit);
  }

  /** 被中断的会话 id：停进程那一刻还在飞的请求所属会话 */
  interruptedSessions() {
    return [...this.inflightSessions.keys()];
  }

  snapshot() {
    return {
      state: this.state,
      generation: this.generation,
      exitReason: this.exitReason,
      restartAttempt: this.restartAttempt,
      healthy: this.healthy,
      port: this.port,
    };
  }

  start() {
    const begin = () => {
      this.closed = false;
      this.restartAttempt = 0;
      this.restartExhausted = false;
      return this.ensureRunning();
    };
    return this.stopPromise ? this.stopPromise.then(begin, begin) : begin();
  }

  ensureRunning() {
    if (this.healthy) return Promise.resolve(this.port);
    if (this.closed) {
      return Promise.reject(new AppError("SIDECAR_STOPPED", "sidecar 已停止", { status: 503 }));
    }
    if (this.restartExhausted) {
      return Promise.reject(new AppError("SIDECAR_RESTART_EXHAUSTED", "sidecar 重启次数已达上限，需手动重启", { status: 503 }));
    }
    if (this.stopping) {
      return Promise.reject(new AppError("SIDECAR_STOPPING", "sidecar 正在停止", { status: 503 }));
    }
    if (this.startPromise) return this.startPromise;
    if (this.restartTimer && this.restartPromise) return this.restartPromise;
    const promise = this.#spawnAndReady().finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    return promise;
  }

  async #spawnAndReady() {
    if (this.stopping) throw new AppError("SIDECAR_STOPPING", "sidecar 正在停止", { status: 503 });
    if (this.closed) throw new AppError("SIDECAR_STOPPED", "sidecar 已停止", { status: 503 });
    const generation = ++this.generation;
    this.state = "starting";
    this.exitReason = null;
    this.#stopLiveness();
    this.port = await findFreePort();
    if (this.stopping || generation !== this.generation) {
      throw new AppError("SIDECAR_STOPPING", "sidecar 启动已取消", { status: 503 });
    }

    // 引擎可以是一个由 Node 执行的脚本（.js/.mjs/.cjs），此时用 Electron 自带的
    // node 模式拉起；原生可执行文件则直接 spawn。Windows 新版 Node 出于安全考虑
    // 拒绝直接 spawn .cmd，所以脚本引擎必须走这条路径。
    const scriptEngine = /\.[cm]?js$/.test(this.exe);
    const serveArgs = ["serve", "--port", String(this.port), "--hostname", "127.0.0.1"];
    const child = this.spawnImpl(
      scriptEngine ? process.execPath : this.exe,
      scriptEngine ? [this.exe, ...serveArgs] : serveArgs,
      {
        cwd: this.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          ...this.environment,
          OPENCODE_SERVER_PASSWORD: this.password,
          ...(scriptEngine ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
      },
    );
    this.child = child;
    this.childGeneration = generation;
    /** @type {Error | null} */
    let spawnError = null;
    let exited = false;

    child.on("error", (err) => {
      if (this.child !== child) return;
      spawnError = err;
      this.logger.error("sidecar spawn failed", {
        event: "sidecar.spawn_failed",
        projectId: this.projectId,
        generation,
        error: err.message,
      });
      if (this.state === "running") this.#handleConnectionFailure(err, generation);
    });
    child.stderr?.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) this.logger.warn("sidecar stderr", {
        event: "sidecar.stderr",
        projectId: this.projectId,
        generation,
        detail: text.slice(0, 2000),
      });
    });
    // stdout 必须消费：写满管道缓冲后引擎会永久阻塞，表现为随机卡死且无日志
    child.stdout?.on("data", (chunk) => this.#consumeStdout(chunk, generation));
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.#stopLiveness();
      const wasRunning = this.state === "running";
      const reason = { type: "exit", code, signal, generation };
      this.exitReason = reason;
      exited = true;
      if (this.stopping || this.state === "stopping") {
        this.state = "stopped";
        this.#updateHealth();
        return;
      }
      this.state = "failed";
      this.logger.error("sidecar exited", {
        event: "sidecar.exit",
        projectId: this.projectId,
        generation,
        status: code ?? 0,
        reason: signal ?? String(code),
      });
      this.#updateHealth();
      if (wasRunning || this.restartAttempt > 0) this.#scheduleRestart(reason);
    });

    const timeoutMs = this.config.readyTimeoutMs ?? SIDECAR_READY_TIMEOUT_MS;
    const pollMs = this.config.pollIntervalMs ?? SIDECAR_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.stopping || generation !== this.generation || this.child !== child) {
        throw new AppError("SIDECAR_STOPPING", "sidecar 启动已取消", { status: 503 });
      }
      if (spawnError) {
        this.state = "failed";
        this.exitReason = { type: "spawn-error", message: spawnError.message, generation };
        this.child = null;
        this.#updateHealth();
        throw new AppError("SIDECAR_START_FAILED", `无法启动 opencode（${this.exe}）：${spawnError.message}`, { status: 503 });
      }
      if (exited) {
        this.state = "failed";
        this.exitReason ??= { type: "early-exit", generation };
        this.#updateHealth();
        throw new AppError("SIDECAR_START_FAILED", "opencode 在就绪前退出", {
          status: 503,
          details: this.exitReason,
        });
      }
      try {
        const ready = await this.#probe(generation);
        if (ready) {
          this.state = "running";
          this.restartAttempt = 0;
          this.logger.info("sidecar ready", {
            event: "sidecar.ready",
            projectId: this.projectId,
            generation,
            status: 200,
            port: this.port,
          });
          this.#updateHealth();
          // generation > 1 = 这是一次重启：上一轮在跑的任务已经不存在了，
          // 上层必须据此清掉「运行中」状态，否则界面永远停在思考中
          this.onLifecycle?.({
            type: generation > 1 ? "restarted" : "started",
            generation,
            reason: generation > 1 ? this.restartReason : null,
          });
          this.restartReason = null;
          this.#startLiveness();
          return this.port;
        }
      } catch {}
      await this.sleepImpl(pollMs);
    }

    this.state = "failed";
    this.exitReason = { type: "start-timeout", timeoutMs, generation };
    this.#killCurrentChild();
    this.#updateHealth();
    throw new AppError("SIDECAR_START_TIMEOUT", `opencode 启动超时（${timeoutMs}ms 内未就绪）`, { status: 503 });
  }

  async #probe(generation) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(2000, this.config.requestTimeoutMs ?? SIDECAR_REQUEST_TIMEOUT_MS));
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/provider`, {
        method: "GET",
        headers: { ...this.authHeaders, Accept: "application/json" },
        signal: controller.signal,
        redirect: "error",
      });
      await response.body?.cancel?.();
      return generation === this.generation && response.ok;
    } finally {
      clearTimeout(timer);
    }
  }

  #killCurrentChild() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    try {
      if (this.killImpl) this.killImpl(child);
      else if (process.platform === "win32") {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => {});
      } else child.kill("SIGKILL");
    } catch {}
  }

  /** @param {Buffer | string} chunk */
  #consumeStdout(chunk, generation) {
    const text = this.stdoutPartial + String(chunk);
    const lines = text.split(/\r?\n/);
    this.stdoutPartial = lines.pop() ?? "";
    if (this.stdoutPartial.length > STDOUT_PARTIAL_MAX_CHARS) {
      this.stdoutPartial = this.stdoutPartial.slice(-STDOUT_PARTIAL_MAX_CHARS);
    }
    for (const line of lines) {
      const trimmed = line.trimEnd();
      if (!trimmed) continue;
      this.stdoutTail.push(trimmed);
      if (this.stdoutTail.length > STDOUT_TAIL_LINES) {
        this.stdoutTail.splice(0, this.stdoutTail.length - STDOUT_TAIL_LINES);
      }
      if (this.logger.debug) {
        this.logger.debug("sidecar stdout", {
          event: "sidecar.stdout",
          projectId: this.projectId,
          generation,
          detail: trimmed.slice(0, 2000),
        });
      }
    }
  }

  #startLiveness() {
    if (this.livenessTimer) return;
    const intervalMs = this.config.livenessIntervalMs ?? SIDECAR_LIVENESS_INTERVAL_MS;
    if (!(intervalMs > 0)) return;
    this.livenessTimer = setTimeout(() => void this.#livenessTick(), intervalMs);
    this.livenessTimer.unref?.();
  }

  #stopLiveness() {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
    this.livenessFailures = 0;
  }

  /** 定时探活：只在 child 存在且未退出时探测，退出中/重启中自动暂停 */
  async #livenessTick() {
    this.livenessTimer = null;
    const child = this.child;
    if (this.stopping || this.closed || this.state !== "running" || this.restartTimer || !child || child.killed || child.exitCode !== null) {
      if (this.state === "running" && !this.stopping && !this.closed) this.#startLiveness();
      return;
    }
    const generation = this.generation;
    const alive = await this.#checkLiveness(generation);
    if (this.stopping || this.closed || this.state !== "running" || this.restartTimer || generation !== this.generation) return;
    if (alive) {
      this.livenessFailures = 0;
      this.#startLiveness();
      return;
    }
    this.livenessFailures += 1;
    if (this.livenessFailures < LIVENESS_FAILURES_BEFORE_RESTART) {
      this.#startLiveness();
      return;
    }
    this.logger.error("sidecar unresponsive; restarting", {
      event: "sidecar.unresponsive",
      projectId: this.projectId,
      generation,
      status: 0,
      reason: "unresponsive",
      failures: this.livenessFailures,
    });
    this.#stopLiveness();
    this.#handleUnresponsive(generation);
  }

  /** @param {number} generation */
  async #checkLiveness(generation) {
    const timeoutMs = this.config.livenessTimeoutMs ?? SIDECAR_LIVENESS_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/provider`, {
        method: "GET",
        headers: { ...this.authHeaders, Accept: "application/json" },
        signal: controller.signal,
        redirect: "error",
      });
      await response.body?.cancel?.();
      if (!response.ok) {
        this.logger.warn("sidecar liveness probe unhealthy", {
          event: "sidecar.liveness_failed",
          projectId: this.projectId,
          generation,
          status: response.status,
        });
      }
      return response.ok && generation === this.generation;
    } catch (err) {
      this.logger.warn("sidecar liveness probe failed", {
        event: "sidecar.liveness_failed",
        projectId: this.projectId,
        generation,
        status: 0,
        reason: String(err?.message ?? err),
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 活着但卡死：走与连接失败相同的重启路径，只是原因记为 unresponsive */
  #handleUnresponsive(generation) {
    if (this.stopping || generation !== this.generation || this.state !== "running") return;
    this.state = "failed";
    this.exitReason = { type: "unresponsive", generation, failures: LIVENESS_FAILURES_BEFORE_RESTART };
    this.#killCurrentChild();
    this.#updateHealth();
    this.#scheduleRestart(this.exitReason);
  }

  #handleConnectionFailure(err, generation) {
    if (this.stopping || generation !== this.generation || this.state !== "running") return;
    this.state = "failed";
    this.exitReason = { type: "connection", message: String(err?.message ?? err), generation };
    this.#stopLiveness();
    this.#killCurrentChild();
    this.#updateHealth();
    this.#scheduleRestart(this.exitReason);
  }

  #scheduleRestart(reason) {
    if (this.stopping || this.closed || this.restartTimer) return;
    this.#stopLiveness();
    this.restartReason = reason?.type ?? null;
    const maxAttempts = this.config.maxRestartAttempts ?? 5;
    if (this.restartAttempt >= maxAttempts) {
      const error = new AppError("SIDECAR_RESTART_EXHAUSTED", "sidecar 重启次数已达上限", {
        status: 503,
        details: { attempts: this.restartAttempt, reason },
      });
      this.state = "failed";
      this.restartExhausted = true;
      this.rejectRestart?.(error);
      this.restartPromise = null;
      this.resolveRestart = null;
      this.rejectRestart = null;
      this.#updateHealth();
      return;
    }
    const base = this.config.restartBaseMs ?? SIDECAR_RESTART_BASE_MS;
    const max = this.config.restartMaxMs ?? SIDECAR_RESTART_MAX_MS;
    const delay = Math.min(base * 2 ** this.restartAttempt, max);
    this.restartAttempt += 1;
    if (!this.restartPromise) {
      this.restartPromise = new Promise((resolve, reject) => {
        this.resolveRestart = resolve;
        this.rejectRestart = reject;
      });
      void this.restartPromise.catch(() => {});
    }
    this.logger.warn("sidecar restart scheduled", {
      event: "sidecar.restart_scheduled",
      projectId: this.projectId,
      generation: this.generation,
      durationMs: delay,
      reason,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.ensureRunning().then(
        () => {
          this.restartPromise = null;
          this.resolveRestart?.(this.port);
          this.resolveRestart = null;
          this.rejectRestart = null;
        },
        (err) => {
          this.state = "failed";
          this.#updateHealth();
          this.logger.error("sidecar restart failed", {
            event: "sidecar.restart_failed",
            projectId: this.projectId,
            generation: this.generation,
            error: err.message,
          });
          this.#scheduleRestart(err.message);
        },
      );
    }, delay);
    this.restartTimer.unref?.();
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.closed = true;
    this.state = "stopping";
    this.generation += 1;
    this.#stopLiveness();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.rejectRestart?.(new AppError("SIDECAR_STOPPED", "sidecar 已停止", { status: 503 }));
    this.restartPromise = null;
    this.resolveRestart = null;
    this.rejectRestart = null;
    this.#killCurrentChild();
    const pending = this.startPromise;
    this.stopPromise = (async () => {
      if (pending) await pending.catch(() => {});
      this.state = "stopped";
      this.stopping = false;
      this.#updateHealth();
    })();
    return this.stopPromise;
  }

  #updateHealth() {
    this.metrics?.setSidecarHealth(this.projectId, this.snapshot());
  }

  async #readResponse(response, maxBytes) {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.();
      throw new AppError("RESPONSE_TOO_LARGE", "sidecar 响应超过大小上限", {
        status: 413,
        details: { limit: maxBytes },
      });
    }
    if (!response.body?.getReader) {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new AppError("RESPONSE_TOO_LARGE", "sidecar 响应超过大小上限", { status: 413 });
      }
      return text;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AppError("RESPONSE_TOO_LARGE", "sidecar 响应超过大小上限", {
            status: 413,
            details: { limit: maxBytes },
          });
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      reader.releaseLock?.();
    }
  }

  async #ensureWithinDeadline(deadline, timeoutMs, signal) {
    if (signal?.aborted) throw new AppError("REQUEST_ABORTED", "请求已取消", { status: 499 });
    if (this.healthy) return;
    const remaining = deadline - Date.now();
    if (Number.isFinite(remaining) && remaining <= 0) {
      throw new AppError("REQUEST_TIMEOUT", `sidecar 请求超时（${Math.round(timeoutMs / 1000)} 秒）`, { status: 408, details: { timeoutMs } });
    }
    let timer;
    let onAbort = () => {};
    try {
      await Promise.race([
        this.ensureRunning(),
        new Promise((_, reject) => {
          onAbort = () => reject(new AppError("REQUEST_ABORTED", "请求已取消", { status: 499 }));
          // 不限时（remaining 非有限）就不装定时器，否则 setTimeout(Infinity) 会被压成 1ms 立刻超时
          if (Number.isFinite(remaining)) {
            timer = setTimeout(() => reject(new AppError("REQUEST_TIMEOUT", "等待 sidecar 就绪超时", {
              status: 408,
              details: { timeoutMs },
            })), remaining);
            timer.unref?.();
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 记录仍在飞的请求属于哪个会话，停进程时用它生成 engine.interrupted 的会话列表。
   * 只做簿记，不参与超时/重试判断。
   * @param {string | null | undefined} sessionId
   * @returns {(() => void) | null}
   */
  #trackSession(sessionId) {
    if (!sessionId) return null;
    const key = String(sessionId);
    this.inflightSessions.set(key, (this.inflightSessions.get(key) ?? 0) + 1);
    return () => {
      const next = (this.inflightSessions.get(key) ?? 1) - 1;
      if (next <= 0) this.inflightSessions.delete(key);
      else this.inflightSessions.set(key, next);
    };
  }

  /** @param {Record<string, *>} [options] */
  async request(method = "GET", path, body, options = {}) {
    const startedAt = Date.now();
    const normalizedMethod = String(method).toUpperCase();
    const requestId = options.requestId ?? crypto.randomUUID();
    const untrackSession = this.#trackSession(options.sessionId);
    const log = this.logger.child({
      requestId,
      traceId: options.traceId,
      projectId: options.projectId ?? this.projectId,
      sessionId: options.sessionId,
      windowId: options.windowId,
    });
    log.debug("sidecar request", { event: "sidecar.request", method: normalizedMethod, path });
    try {
      if (options.signal?.aborted) return failureResult(new AppError("REQUEST_ABORTED", "请求已取消", { status: 499 }), requestId);
      const serializedBody = body === undefined ? undefined : JSON.stringify(body);
      if (serializedBody !== undefined && Buffer.byteLength(serializedBody, "utf8") > (options.maxBodyBytes ?? IPC_MAX_BODY_BYTES)) {
        throw new AppError("BODY_TOO_LARGE", "sidecar 请求体超过大小上限", { status: 413 });
      }
      const maxRetries = normalizedMethod === "GET" ? (this.config.getMaxRetries ?? SIDECAR_GET_MAX_RETRIES) : 0;
      const timeoutMs = options.timeoutMs ?? this.config.requestTimeoutMs ?? SIDECAR_REQUEST_TIMEOUT_MS;
      // timeoutMs <= 0：不限时。长任务要等模型自己跑完，任何超时截断都会让界面状态错乱
      const unlimited = !(timeoutMs > 0);
      const deadline = unlimited ? Number.POSITIVE_INFINITY : startedAt + timeoutMs;
      await this.#ensureWithinDeadline(deadline, timeoutMs, options.signal);
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return failureResult(new AppError("REQUEST_TIMEOUT", `sidecar 请求超时（${Math.round(timeoutMs / 1000)} 秒未响应）`, {
            status: 408,
            details: { timeoutMs },
          }), requestId);
        }
        await this.#ensureWithinDeadline(deadline, timeoutMs, options.signal);
        const generation = this.generation;
        let responseStatus = 0;
        const controller = new AbortController();
        let timedOut = false;
        const timer = unlimited ? null : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, Math.max(1, deadline - Date.now()));
        const onExternalAbort = () => controller.abort();
        if (options.signal?.aborted) controller.abort();
        else options.signal?.addEventListener("abort", onExternalAbort, { once: true });
        try {
          const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
            method: normalizedMethod,
            headers: {
              ...(options.headers ?? {}),
              ...this.authHeaders,
              Accept: "application/json",
              ...(serializedBody === undefined ? {} : { "Content-Type": "application/json" }),
            },
            body: serializedBody,
            signal: controller.signal,
            redirect: "error",
          });
          responseStatus = response.status;
          const maxBytes = options.responseMaxBytes ?? this.config.responseMaxBytes ?? SIDECAR_RESPONSE_MAX_BYTES;
          const text = await this.#readResponse(response, maxBytes);
          let data = text;
          try {
            data = JSON.parse(text);
          } catch {}
          const retryable = normalizedMethod === "GET" && attempt < maxRetries && (response.status === 429 || response.status >= 500);
          if (!retryable) {
            log.info("sidecar response", {
              event: "sidecar.response",
              durationMs: Date.now() - startedAt,
              status: response.status,
              generation,
              retries: attempt,
            });
            return { ok: response.ok, status: response.status, data, requestId, generation, retries: attempt };
          }
        } catch (err) {
          if (options.signal?.aborted) {
            return failureResult(new AppError("REQUEST_ABORTED", "请求已取消", { status: 499 }), requestId);
          }
          if (timedOut) {
            return failureResult(new AppError("REQUEST_TIMEOUT", `sidecar 请求超时（${Math.round(timeoutMs / 1000)} 秒未响应，引擎可能仍在处理）`, {
              status: 408,
              details: { timeoutMs },
            }), requestId);
          }
          if (err instanceof AppError && err.status === 413) throw err;
          const connectionFailed = generation !== this.generation || !this.healthy || err?.name === "TypeError";
          if (attempt < maxRetries) {
            this.metrics?.incrementRetry({ requestId, projectId: this.projectId, method: normalizedMethod });
            log.warn("sidecar GET retry", {
              event: "sidecar.retry",
              method: normalizedMethod,
              status: 0,
              attempt: attempt + 1,
              error: err.message,
            });
            await this.sleepImpl(Math.max(0, Math.min(100 * 2 ** attempt, 2000, deadline - Date.now())));
            continue;
          }
          if (connectionFailed) this.#handleConnectionFailure(err, generation);
          throw err;
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onExternalAbort);
        }

        this.metrics?.incrementRetry({ requestId, projectId: this.projectId, method: normalizedMethod });
        log.warn("sidecar GET retry", {
          event: "sidecar.retry",
          method: normalizedMethod,
          status: responseStatus,
          attempt: attempt + 1,
        });
        await this.sleepImpl(Math.max(0, Math.min(100 * 2 ** attempt, 2000, deadline - Date.now())));
      }
      throw new AppError("SIDECAR_REQUEST_FAILED", "sidecar 请求失败", { status: 502 });
    } catch (err) {
      const result = failureResult(err, requestId, 502);
      log.error("sidecar request failed", {
        event: "sidecar.request_failed",
        durationMs: Date.now() - startedAt,
        status: result.status,
        error: err.message,
      });
      return result;
    } finally {
      untrackSession?.();
    }
  }
}

module.exports = { Sidecar, findFreePort };
