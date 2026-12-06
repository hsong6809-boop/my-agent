/* global describe, it, expect */
const { EventEmitter } = require("events");
const { Sidecar } = require("../../src/main/sidecar");

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.exitCode = null;
    this.signalCode = null;
  }

  kill() {
    this.killed = true;
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  }

  /** 真死：exitCode 落地并发 exit，这是唯一允许触发重启的情形 */
  crash(code = 1) {
    this.killed = true;
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

function okResponse(data = {}) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
}

function hangUntilAborted(options) {
  return new Promise((_resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

async function waitFor(predicate, label = "condition", timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const DISPATCHER = { kind: "unlimited-undici-agent" };

/**
 * fetchImpl = 探针/探活/普通请求；modelFetch = 只服务模型长请求。
 * 两者分开记录，才能盯住「探针绝不带 dispatcher」。
 */
function harness({ fetchImpl, modelFetch = null, transport, overrides = {} } = {}) {
  const children = [];
  const logs = [];
  const providerCalls = [];
  const plainCalls = [];
  const modelCalls = [];
  const logger = {
    child() { return this; },
    debug(message, fields) { logs.push({ level: "debug", message, ...fields }); },
    info(message, fields) { logs.push({ level: "info", message, ...fields }); },
    warn(message, fields) { logs.push({ level: "warn", message, ...fields }); },
    error(message, fields) { logs.push({ level: "error", message, ...fields }); },
  };
  const sidecar = new Sidecar({
    cwd: process.cwd(),
    projectId: "prj_long",
    logger,
    spawnImpl() {
      const child = new FakeChild(3000 + children.length);
      children.push(child);
      return child;
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith("/provider")) providerCalls.push({ url, options });
      else plainCalls.push({ url, options });
      return fetchImpl(url, options);
    },
    killImpl(child) { child.kill(); },
    longRequestTransport: transport === undefined ? {
      fetch: async (url, options) => {
        modelCalls.push({ url, options });
        return modelFetch(url, options);
      },
      dispatcher: DISPATCHER,
    } : transport,
    config: {
      pollIntervalMs: 5,
      readyTimeoutMs: 500,
      requestTimeoutMs: 200,
      responseMaxBytes: 1024,
      retryBaseMs: 1,
      retryMaxMs: 2,
      restartBaseMs: 5,
      restartMaxMs: 20,
    },
    ...overrides,
  });
  return { sidecar, children, logs, providerCalls, plainCalls, modelCalls };
}

describe("引擎长请求不限时传输层", () => {
  it("模型请求走不限时传输层并带上 dispatcher", async () => {
    const { sidecar, modelCalls, plainCalls } = harness({
      fetchImpl: async () => okResponse({ ok: true }),
      modelFetch: async () => okResponse({ info: { id: "msg_1" } }),
    });
    await sidecar.start();
    const result = await sidecar.request("POST", "/session/ses_1/message", { parts: [] }, { timeoutMs: 0 });
    expect(result.ok).toBe(true);
    expect(result.data.info.id).toBe("msg_1");
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0].options.dispatcher).toBe(DISPATCHER);
    expect(plainCalls).toHaveLength(0);
    expect(result.attempts).toBe(1);
    await sidecar.stop();
  });

  it("command 与 summarize 同样走不限时传输层，读历史不走", async () => {
    const { sidecar, modelCalls, plainCalls } = harness({
      fetchImpl: async () => okResponse([]),
      modelFetch: async () => okResponse({ ok: true }),
    });
    await sidecar.start();
    await sidecar.request("POST", "/session/ses_1/command", { command: "/x", arguments: "" }, { timeoutMs: 0 });
    await sidecar.request("POST", "/session/ses_1/summarize", { providerID: "p", modelID: "m" }, { timeoutMs: 0 });
    const history = await sidecar.request("GET", "/session/ses_1/message");
    expect(modelCalls.map((call) => call.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, ""))).toEqual([
      "/session/ses_1/command",
      "/session/ses_1/summarize",
    ]);
    expect(plainCalls).toHaveLength(1);
    expect(history.ok).toBe(true);
    await sidecar.stop();
  });

  it("就绪探针与 /provider 探活都不带 dispatcher", async () => {
    const { sidecar, providerCalls, modelCalls, logs } = harness({
      fetchImpl: async () => okResponse(),
      modelFetch: async () => okResponse({ ok: true }),
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          retryBaseMs: 1,
          retryMaxMs: 2,
          livenessIntervalMs: 10,
          livenessTimeoutMs: 20,
        },
      },
    });
    await sidecar.start();
    await sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    await waitFor(() => providerCalls.length >= 3, "liveness ticks");

    expect(providerCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of providerCalls) {
      expect("dispatcher" in call.options).toBe(false);
    }
    // 模型传输层完全没有碰过 /provider
    expect(modelCalls.every((call) => !call.url.endsWith("/provider"))).toBe(true);
    // 探针仍然带可超时的 signal
    for (const call of providerCalls) {
      expect(call.options.signal).toBeInstanceOf(AbortSignal);
    }
    expect(logs.some((item) => item.event === "sidecar.dispatcher_unavailable")).toBe(false);
    await sidecar.stop();
  });

  it("探针超时能力仍在：探针挂住时启动按就绪超时报错，不会无限等", async () => {
    const { sidecar, children } = harness({
      fetchImpl: async (url, options) => (
        url.endsWith("/provider") ? hangUntilAborted(options) : okResponse()
      ),
      overrides: {
        config: { pollIntervalMs: 5, readyTimeoutMs: 120, requestTimeoutMs: 20, livenessTimeoutMs: 20 },
      },
    });
    const startedAt = Date.now();
    await expect(sidecar.start()).rejects.toMatchObject({ code: "SIDECAR_START_TIMEOUT" });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(2000);
    expect(children[0].killed).toBe(true);
  });
});

describe("判死条件", () => {
  it("TypeError 只让本次请求失败，不重启", async () => {
    const { sidecar, children, logs } = harness({
      fetchImpl: async () => okResponse(),
      modelFetch: async () => { throw new TypeError("fetch failed"); },
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          maxRequestAttempts: 2,
          retryBaseMs: 1,
          retryMaxMs: 2,
          restartBaseMs: 5,
          restartMaxMs: 20,
        },
      },
    });
    await sidecar.start();
    const result = await sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(result.error.details.attempts).toBe(2);
    expect(children).toHaveLength(1);
    expect(children[0].killed).toBe(false);
    expect(sidecar.state).toBe("running");
    expect(sidecar.healthy).toBe(true);
    expect(logs.some((item) => item.event === "sidecar.restart_scheduled")).toBe(false);
    await sidecar.stop();
  });

  it("502 也只让本次请求失败，不重启", async () => {
    const { sidecar, children, logs } = harness({
      fetchImpl: async () => okResponse(),
      modelFetch: async () => new Response("bad gateway", { status: 502 }),
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          maxRequestAttempts: 2,
          retryBaseMs: 1,
          retryMaxMs: 2,
          restartBaseMs: 5,
          restartMaxMs: 20,
        },
      },
    });
    await sidecar.start();
    const result = await sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    expect(result.ok).toBe(false);
    expect(result.error.details.lastStatus).toBe(502);
    expect(children).toHaveLength(1);
    expect(sidecar.healthy).toBe(true);
    expect(logs.some((item) => item.event === "sidecar.restart_scheduled")).toBe(false);
    await sidecar.stop();
  });

  it("子进程真的退出才重启", async () => {
    let rejectModel;
    const { sidecar, children } = harness({
      fetchImpl: async () => okResponse(),
      modelFetch: () => new Promise((_resolve, reject) => { rejectModel = reject; }),
      overrides: {
        onLifecycle: null,
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          maxRequestAttempts: 1,
          retryBaseMs: 1,
          retryMaxMs: 2,
          restartBaseMs: 5,
          restartMaxMs: 20,
        },
      },
    });
    await sidecar.start();
    const pending = sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    await waitFor(() => Boolean(rejectModel), "model request in flight");
    children[0].crash();
    rejectModel(new TypeError("fetch failed"));
    const result = await pending;
    expect(result.ok).toBe(false);
    await waitFor(() => children.length === 2, "respawned child");
    await waitFor(() => sidecar.healthy, "healthy after restart");
    expect(sidecar.generation).toBe(2);
    await sidecar.stop();
  });
});

describe("重试语义", () => {
  it("可重试失败重发同一请求，30 次后抛 ENGINE_RETRY_EXHAUSTED", async () => {
    const retries = [];
    const { sidecar, logs, modelCalls } = harness({
      fetchImpl: async () => okResponse(),
      modelFetch: async () => { throw new TypeError("fetch failed"); },
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          retryBaseMs: 0,
          retryMaxMs: 0,
        },
      },
    });
    await sidecar.start();
    const result = await sidecar.request("POST", "/session/ses_1/message", {}, {
      timeoutMs: 0,
      onRetry: (info) => retries.push(info),
    });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(result.error.details.attempts).toBe(30);
    expect(result.error.details.lastReason).toContain("fetch failed");
    expect(modelCalls).toHaveLength(30);
    expect(retries).toHaveLength(29);
    expect(retries[0].attempt).toBe(1);
    expect(retries.at(-1).total).toBe(30);
    expect(logs.filter((item) => item.event === "sidecar.retry")).toHaveLength(29);
    // 重试全程都不判死
    expect(sidecar.healthy).toBe(true);
    await sidecar.stop();
  });

  it("429 对任意方法重试，500 只对幂等请求重试，4xx 与写请求 503 不重试", async () => {
    const { sidecar, modelCalls, plainCalls } = harness({
      // 普通请求：GET 500 重试；POST 500 不重试
      fetchImpl: async (url, options) => {
        if (url.endsWith("/provider")) return okResponse();
        if (options.method === "GET") return new Response("boom", { status: 500 });
        return new Response("boom", { status: 500 });
      },
      modelFetch: async () => new Response("rate limited", { status: 429 }),
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          maxRequestAttempts: 3,
          retryBaseMs: 0,
          retryMaxMs: 0,
        },
      },
    });
    await sidecar.start();

    const limited = await sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    expect(limited.ok).toBe(false);
    expect(limited.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(modelCalls).toHaveLength(3);

    const readFail = await sidecar.request("GET", "/session");
    expect(readFail.ok).toBe(false);
    expect(readFail.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(plainCalls.filter((call) => call.options.method === "GET")).toHaveLength(3);

    const writeFail = await sidecar.request("POST", "/session", { title: "x" });
    expect(writeFail.status).toBe(500);
    expect(writeFail.retries).toBe(0);
    expect(plainCalls.filter((call) => call.options.method === "POST")).toHaveLength(1);
    await sidecar.stop();
  });

  it("4xx 不重试", async () => {
    const seen = [];
    const { sidecar } = harness({
      fetchImpl: async (url) => {
        if (url.endsWith("/provider")) return okResponse();
        seen.push(url);
        return new Response("nope", { status: 400 });
      },
    });
    await sidecar.start();
    const result = await sidecar.request("GET", "/session");
    expect(result.status).toBe(400);
    expect(result.retries).toBe(0);
    expect(seen).toHaveLength(1);
    await sidecar.stop();
  });

  it("写请求 503 不重试（避免写操作被重复执行）", async () => {
    const seen = [];
    const { sidecar, modelCalls } = harness({
      fetchImpl: async () => okResponse(),
      modelFetch: async (url) => { seen.push(url); return new Response("busy", { status: 503 }); },
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          maxRequestAttempts: 5,
          retryBaseMs: 0,
          retryMaxMs: 0,
        },
      },
    });
    await sidecar.start();
    const result = await sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    expect(result.status).toBe(503);
    expect(result.retries).toBe(0);
    expect(seen).toHaveLength(1);
    expect(modelCalls).toHaveLength(1);
    await sidecar.stop();
  });
});

describe("探活不再重启", () => {
  it("探活连续失败只记录健康状态", async () => {
    let providerHangs = false;
    const { sidecar, children, logs } = harness({
      fetchImpl: async (url, options) => {
        if (url.endsWith("/provider") && providerHangs) return hangUntilAborted(options);
        return okResponse();
      },
      overrides: {
        config: {
          pollIntervalMs: 5,
          readyTimeoutMs: 500,
          requestTimeoutMs: 200,
          responseMaxBytes: 1024,
          retryBaseMs: 1,
          retryMaxMs: 2,
          livenessIntervalMs: 5,
          livenessTimeoutMs: 5,
          restartBaseMs: 5,
          restartMaxMs: 20,
        },
      },
    });
    await sidecar.start();
    providerHangs = true;
    await waitFor(() => sidecar.liveness.failures >= 2, "liveness failures recorded");
    expect(children).toHaveLength(1);
    expect(children[0].killed).toBe(false);
    expect(sidecar.state).toBe("running");
    expect(sidecar.snapshot().liveness.ok).toBe(false);
    expect(sidecar.snapshot().liveness.failures).toBeGreaterThanOrEqual(2);
    expect(logs.some((item) => item.event === "sidecar.restart_scheduled")).toBe(false);
    expect(logs.some((item) => item.event === "sidecar.unresponsive")).toBe(false);
    await sidecar.stop();
  });
});

describe("undici 不可用时的降级", () => {
  it("没有传输层时记降级告警，长请求退回默认 fetch 且不带 dispatcher", async () => {
    const { sidecar, plainCalls, modelCalls, logs } = harness({
      fetchImpl: async () => okResponse({ ok: true }),
      transport: null,
    });
    await sidecar.start();
    const result = await sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    expect(result.ok).toBe(true);
    expect(modelCalls).toHaveLength(0);
    expect(plainCalls).toHaveLength(1);
    expect("dispatcher" in plainCalls[0].options).toBe(false);
    const warning = logs.find((item) => item.event === "sidecar.dispatcher_unavailable");
    expect(warning).toBeTruthy();
    expect(warning.level).toBe("warn");
    await sidecar.stop();
  });
});
