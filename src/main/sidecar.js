const net = require("net");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const {
  DEFAULT_OPENCODE_CLI,
  SIDECAR_POLL_INTERVAL_MS,
  SIDECAR_READY_TIMEOUT_MS,
  SIDECAR_REQUEST_TIMEOUT_MS,
  SIDECAR_RESPONSE_MAX_BYTES,
  SIDECAR_MAX_REQUEST_ATTEMPTS,
  SIDECAR_RETRY_BASE_MS,
  SIDECAR_RETRY_MAX_MS,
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

/**
 * 引擎长请求专用 undici 配置：三个超时全部 0 = 不限。
 * fetch 默认对响应体有 300s 静默超时，长任务被它掐断后会伪装成连接失败。
 */
const ENGINE_DISPATCHER_OPTIONS = { headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 0 } };
/** 真正跑模型的路径，只有它们允许不限时等待 */
const MODEL_REQUEST_PATH = /^\/session\/[^/]+\/(?:message|command|summarize)(?:[?#]|$)/;
/** undefined = 还没试过，null = 当前环境拿不到 undici */
let engineTransport;

/**
 * 取（并缓存）不限时的传输层。必须用 undici 自带的 fetch 配它自己的 Agent：
 * 把外部 undici v8 的 Agent 塞给 Node/Electron 内置 fetch 会直接抛
 * `fetch failed: invalid onRequestStart method`（内置处理器的协议版本更旧）。
 * 拿不到 undici 时返回 null，长请求退回默认 fetch 并记一条降级告警。
 */
function getEngineTransport() {
  if (engineTransport !== undefined) return engineTransport;
  try {
    const undici = require("undici");
    engineTransport = {
      fetch: undici.fetch.bind(undici),
      dispatcher: new undici.Agent(ENGINE_DISPATCHER_OPTIONS),
    };
  } catch {
    engineTransport = null;
  }
  return engineTransport;
}

/**
 * 可重试的失败：429 是限流（请求没被执行），502/504 是网关层失败，与业务无关；
 * 其余 5xx 只在幂等请求上重试，避免写请求被重复执行。
 */
function isRetriableStatus(status, idempotent) {
  if (status === 429 || status === 502 || status === 504) return true;
  return idempotent && status >= 500;
}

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
   * @param {{ fetch: typeof fetch, dispatcher: unknown } | null} [options.longRequestTransport]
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
    longRequestTransport = undefined,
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
    /** 当前 child 的 exit promise，stop 时等旧进程真正退出再让新进程启动 */
    this.childExit = null;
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
    /** 最近一次探活结果：只作被动健康信息，绝不驱动重启 */
    this.liveness = { ok: null, at: 0, status: 0, reason: null, failures: 0 };
    /** 跑模型的长请求专用传输层（拿不到 undici 时为 null，行为退回修复前） */
    this.longRequestTransport = longRequestTransport === undefined ? getEngineTransport() : longRequestTransport;
    if (!this.longRequestTransport) {
      this.logger.warn("engine undici transport unavailable; long requests keep default fetch timeouts", {
        event: "sidecar.dispatcher_unavailable",
        projectId: this.projectId,
      });
    }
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
      liveness: { ...this.liveness },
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
    this.childExit = new Promise((resolve) => child.once("exit", resolve));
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

  /**
   * 就绪检测：必须能超时。
   * 绝不能用长请求传输层——那次把无超时 dispatcher 套在探针上，
   * 引擎永远等不到就绪判定，启动直接卡在 60000ms 超时。
   * @param {number} generation
   */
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
    if (!child) return null;
    const exit = this.childExit;
    this.child = null;
    this.childExit = null;
    try {
      if (this.killImpl) this.killImpl(child);
      else if (process.platform === "win32") {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => {});
      } else child.kill("SIGKILL");
    } catch {}
    return exit;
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
  }

  /**
   * 定时探活：结果只写进 this.liveness 供诊断查询。
   * 绝不 kill、绝不累加重启计数——判死只看进程真实退出（见 #processGone）。
   */
  async #livenessTick() {
    this.livenessTimer = null;
    const child = this.child;
    if (this.stopping || this.closed || this.state !== "running" || this.restartTimer || !child || child.killed || child.exitCode !== null) {
      if (this.state === "running" && !this.stopping && !this.closed) this.#startLiveness();
      return;
    }
    const generation = this.generation;
    const alive = await this.#checkLiveness(generation);
    if (this.stopping || this.closed || generation !== this.generation) return;
    this.liveness = {
      ok: alive,
      at: Date.now(),
      status: alive ? 200 : this.liveness.status,
      reason: alive ? null : this.liveness.reason,
      failures: alive ? 0 : this.liveness.failures + 1,
    };
    this.#updateHealth();
    if (this.state === "running" && !this.restartTimer) this.#startLiveness();
  }

  /**
   * 探活请求固定用带超时的默认 fetch，绝不用长请求传输层。
   * @param {number} generation
   */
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
        this.liveness.status = response.status;
        this.liveness.reason = `HTTP ${response.status}`;
        this.logger.warn("sidecar liveness probe unhealthy", {
          event: "sidecar.liveness_failed",
          projectId: this.projectId,
          generation,
          status: response.status,
        });
      }
      return response.ok && generation === this.generation;
    } catch (err) {
      const reason = String(err?.message ?? err);
      this.liveness.status = 0;
      this.liveness.reason = reason;
      this.logger.warn("sidecar liveness probe failed", {
        event: "sidecar.liveness_failed",
        projectId: this.projectId,
        generation,
        status: 0,
        reason,
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 判死的唯一依据：子进程真的退出了，或根本没有子进程。网络类错误不构成判死。 */
  #processGone(generation) {
    if (generation !== this.generation) return true;
    const child = this.child;
    if (!child) return true;
    return child.exitCode !== null || child.signalCode != null;
  }

  /**
   * 只有确认进程已经没了才走这里。TypeError / 502 / ECONNRESET 都只让本次请求失败。
   * @param {*} err
   * @param {number} generation
   */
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
    const exit = this.#killCurrentChild();
    const pending = this.startPromise;
    this.stopPromise = (async () => {
      if (pending) await pending.catch(() => {});
      if (exit) {
        // Windows 上 taskkill 是异步的；旧 opencode 进程没退干净就拉起新进程，
        // 会因为锁/端口/配置目录竞争导致 /provider 探测失败。
        await Promise.race([exit, sleep(3000)]);
      }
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

  /**
   * 只有真正跑模型的长请求才拿到不限时传输层。
   * 探针、`/provider` 探活、健康检查必须能超时，永远不许走这里。
   * @param {string} method
   * @param {string} path
   */
  #usesUnlimitedTransport(method, path) {
    if (!this.longRequestTransport) return false;
    return method === "POST" && MODEL_REQUEST_PATH.test(path);
  }

  /**
   * 发一条引擎请求。
   * 失败分两类：可重试失败（429/502/504、幂等请求的其它 5xx、网络错误）重发同一条请求，
   * 最多 SIDECAR_MAX_REQUEST_ATTEMPTS 次，每次重试都经 options.onRetry 与 sidecar.retry 日志上报；
   * 第 30 次仍失败抛 ENGINE_RETRY_EXHAUSTED 终止本轮。进程侧只在子进程真的退出时才重启。
   * @param {Record<string, *>} [options]
   */
  async request(method = "GET", path, body, options = {}) {
    const startedAt = Date.now();
    const normalizedMethod = String(method).toUpperCase();
    const requestId = options.requestId ?? crypto.randomUUID();
    const idempotent = normalizedMethod === "GET" || normalizedMethod === "HEAD";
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
      const totalAttempts = Math.max(1, options.maxAttempts ?? this.config.maxRequestAttempts ?? SIDECAR_MAX_REQUEST_ATTEMPTS);
      const retryBaseMs = this.config.retryBaseMs ?? SIDECAR_RETRY_BASE_MS;
      const retryMaxMs = this.config.retryMaxMs ?? SIDECAR_RETRY_MAX_MS;
      const transport = this.#usesUnlimitedTransport(normalizedMethod, path) ? this.longRequestTransport : null;
      const fetchImpl = transport ? transport.fetch : this.fetchImpl;
      const timeoutMs = options.timeoutMs ?? this.config.requestTimeoutMs ?? SIDECAR_REQUEST_TIMEOUT_MS;
      // timeoutMs <= 0：不限时。长任务要等模型自己跑完，任何超时截断都会让界面状态错乱
      const unlimited = !(timeoutMs > 0);
      const deadline = unlimited ? Number.POSITIVE_INFINITY : startedAt + timeoutMs;
      await this.#ensureWithinDeadline(deadline, timeoutMs, options.signal);
      /** @type {{ status: number, message: string } | null} */
      let lastFailure = null;
      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        if (deadline - Date.now() <= 0) {
          return failureResult(new AppError("REQUEST_TIMEOUT", `sidecar 请求超时（${Math.round(timeoutMs / 1000)} 秒未响应）`, {
            status: 408,
            details: { timeoutMs },
          }), requestId);
        }
        await this.#ensureWithinDeadline(deadline, timeoutMs, options.signal);
        const generation = this.generation;
        const controller = new AbortController();
        let timedOut = false;
        const timer = unlimited ? null : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, Math.max(1, deadline - Date.now()));
        const onExternalAbort = () => controller.abort();
        if (options.signal?.aborted) controller.abort();
        else options.signal?.addEventListener("abort", onExternalAbort, { once: true });
        /** @type {RequestInit & { dispatcher?: unknown }} */
        const init = {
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
        };
        // 只有模型长请求带这个 dispatcher：headers/body/connect 超时全 0，避免 fetch 默认 300s 掐断
        if (transport) init.dispatcher = transport.dispatcher;
        try {
          const response = await fetchImpl(`${this.baseUrl}${path}`, init);
          const maxBytes = options.responseMaxBytes ?? this.config.responseMaxBytes ?? SIDECAR_RESPONSE_MAX_BYTES;
          const text = await this.#readResponse(response, maxBytes);
          let data = text;
          try {
            data = JSON.parse(text);
          } catch {}
          if (response.ok || !isRetriableStatus(response.status, idempotent)) {
            log.info("sidecar response", {
              event: "sidecar.response",
              durationMs: Date.now() - startedAt,
              status: response.status,
              generation,
              retries: attempt,
              unlimited: Boolean(transport),
            });
            return { ok: response.ok, status: response.status, data, requestId, generation, retries: attempt, attempts: attempt + 1 };
          }
          lastFailure = { status: response.status, message: `HTTP ${response.status}` };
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
          if (err instanceof AppError) throw err;
          // TypeError / ECONNRESET / 502 只算本次请求失败；只有进程真的没了才升级为重启
          if (this.#processGone(generation)) {
            this.#handleConnectionFailure(err, generation);
            throw err;
          }
          lastFailure = { status: 0, message: String(err?.message ?? err) };
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onExternalAbort);
        }

        const attempts = attempt + 1;
        if (attempts >= totalAttempts) {
          throw new AppError(
            "ENGINE_RETRY_EXHAUSTED",
            `引擎请求连续 ${attempts} 次失败，本轮终止：${lastFailure?.message ?? "未知原因"}`,
            {
              status: lastFailure?.status || 502,
              details: {
                attempts,
                lastStatus: lastFailure?.status ?? 0,
                lastReason: lastFailure?.message ?? null,
                method: normalizedMethod,
                path,
              },
            },
          );
        }
        this.metrics?.incrementRetry({ requestId, projectId: this.projectId, method: normalizedMethod });
        log.warn("sidecar request retry", {
          event: "sidecar.retry",
          method: normalizedMethod,
          path,
          status: lastFailure?.status ?? 0,
          attempt: attempts,
          total: totalAttempts,
          error: lastFailure?.message,
        });
        try {
          options.onRetry?.({
            attempt: attempts,
            total: totalAttempts,
            status: lastFailure?.status ?? 0,
            error: lastFailure?.message ?? null,
            method: normalizedMethod,
            path,
          });
        } catch {}
        const backoff = Math.min(retryBaseMs * 2 ** attempt, retryMaxMs);
        await this.sleepImpl(Math.max(0, Math.min(backoff, deadline - Date.now())));
      }
      throw new AppError("ENGINE_RETRY_EXHAUSTED", `引擎请求连续 ${totalAttempts} 次失败，本轮终止`, {
        status: 502,
        details: { attempts: totalAttempts, method: normalizedMethod, path },
      });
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

module.exports = { Sidecar, findFreePort, getEngineTransport, ENGINE_DISPATCHER_OPTIONS };
