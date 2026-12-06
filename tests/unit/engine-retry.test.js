/* global describe, it, expect */
const { EventEmitter } = require("events");
const {
  Sidecar,
  getEngineDispatcher,
  ENGINE_DISPATCHER_OPTIONS,
} = require("../../src/main/sidecar");
const { SIDECAR_MAX_REQUEST_ATTEMPTS } = require("../../src/shared/constants");

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.exitCode = null;
  }

  kill() {
    this.killed = true;
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  }

  crash(code = 1) {
    this.killed = true;
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

function okResponse(data = {}) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
}

async function waitFor(predicate, label = "condition", timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function harness(fetchImpl, overrides = {}) {
  const children = [];
  const logs = [];
  const lifecycle = [];
  const logger = {
    child() { return this; },
    debug(message, fields) { logs.push({ level: "debug", message, ...fields }); },
    info(message, fields) { logs.push({ level: "info", message, ...fields }); },
    warn(message, fields) { logs.push({ level: "warn", message, ...fields }); },
    error(message, fields) { logs.push({ level: "error", message, ...fields }); },
  };
  const sidecar = new Sidecar({
    cwd: process.cwd(),
    projectId: "prj_retry",
    logger,
    spawnImpl() {
      const child = new FakeChild(3000 + children.length);
      children.push(child);
      return child;
    },
    fetchImpl,
    // 退避节奏不参与断言，测试里不真等
    sleepImpl: async () => {},
    killImpl(child) { child.kill(); },
    onLifecycle: (info) => lifecycle.push(info),
    config: {
      pollIntervalMs: 5,
      readyTimeoutMs: 500,
      // 0 = 不限：本轮请求层不带任何时间门槛
      requestTimeoutMs: 0,
      responseMaxBytes: 1024 * 1024,
      restartBaseMs: 5,
      restartMaxMs: 10,
    },
    ...overrides,
  });
  return { sidecar, children, logs, lifecycle };
}

describe("引擎请求：零超时 + 判死只看进程退出 + 重试上限", () => {
  it("引擎请求走不限时的 undici dispatcher（三个超时全部 0）", async () => {
    expect(ENGINE_DISPATCHER_OPTIONS).toEqual({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 0 } });
    const seen = [];
    const { sidecar } = harness(async (url, options) => {
      if (!url.endsWith("/provider")) seen.push(options);
      return okResponse({ ok: true });
    });
    await sidecar.start();
    const dispatcher = getEngineDispatcher();
    expect(dispatcher).toBeTruthy();
    expect(sidecar.dispatcher).toBe(dispatcher);
    await sidecar.request("GET", "/session");
    expect(seen[0].dispatcher).toBe(dispatcher);
    await sidecar.stop();
  });

  it("TypeError / 502 只算本次请求失败，引擎进程一动不动", async () => {
    let mode = "typeerror";
    const { sidecar, children, lifecycle } = harness(async (url) => {
      if (url.endsWith("/provider")) return okResponse();
      if (mode === "typeerror") throw new TypeError("fetch failed");
      return new Response("bad gateway", { status: 502 });
    });
    await sidecar.start();
    expect(children).toHaveLength(1);

    const network = await sidecar.request("GET", "/session");
    expect(network.ok).toBe(false);
    expect(network.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(network.error.details.attempts).toBe(SIDECAR_MAX_REQUEST_ATTEMPTS);

    mode = "502";
    const gateway = await sidecar.request("POST", "/session/ses_1/message", { parts: [] });
    expect(gateway.ok).toBe(false);
    expect(gateway.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(gateway.status).toBe(502);

    // 判死只看进程：网络类错误不重启、不换进程
    expect(children).toHaveLength(1);
    expect(children[0].killed).toBe(false);
    expect(sidecar.generation).toBe(1);
    expect(sidecar.state).toBe("running");
    expect(sidecar.healthy).toBe(true);
    expect(lifecycle.filter((item) => item.type === "restarted")).toHaveLength(0);
    await sidecar.stop();
  });

  it("可重试失败最多尝试 30 次，之后抛 ENGINE_RETRY_EXHAUSTED 并带尝试次数与最后原因", async () => {
    let calls = 0;
    const progress = [];
    const { sidecar, logs } = harness(async (url) => {
      if (url.endsWith("/provider")) return okResponse();
      calls += 1;
      return new Response("busy", { status: 502 });
    });
    await sidecar.start();
    const result = await sidecar.request("GET", "/session", undefined, { onRetry: (info) => progress.push(info) });

    expect(calls).toBe(SIDECAR_MAX_REQUEST_ATTEMPTS);
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("ENGINE_RETRY_EXHAUSTED");
    expect(result.error.message).toContain(String(SIDECAR_MAX_REQUEST_ATTEMPTS));
    expect(result.error.message).toContain("502");

    // 每次重试都让调用方看到进度：回调 + sidecar.retry 日志都带 attempt/total
    expect(progress).toHaveLength(SIDECAR_MAX_REQUEST_ATTEMPTS - 1);
    expect(progress[0]).toMatchObject({ attempt: 1, total: SIDECAR_MAX_REQUEST_ATTEMPTS, status: 502 });
    expect(progress.at(-1)).toMatchObject({ attempt: SIDECAR_MAX_REQUEST_ATTEMPTS - 1, total: SIDECAR_MAX_REQUEST_ATTEMPTS });
    const retryLogs = logs.filter((item) => item.event === "sidecar.retry");
    expect(retryLogs).toHaveLength(SIDECAR_MAX_REQUEST_ATTEMPTS - 1);
    expect(retryLogs[0]).toMatchObject({ attempt: 1, total: SIDECAR_MAX_REQUEST_ATTEMPTS });
    await sidecar.stop();
  });

  it("4xx 业务错误与写请求的非网关 5xx 一律不重试，429 限流对写请求仍可重试", async () => {
    const seen = [];
    let postAttempts = 0;
    const { sidecar } = harness(async (url, options) => {
      if (url.endsWith("/provider")) return okResponse();
      seen.push(options.method);
      if (url.includes("/missing")) return new Response("nope", { status: 404 });
      if (options.method === "POST") {
        postAttempts += 1;
        if (postAttempts === 1) return new Response("rate limited", { status: 429 });
        return okResponse({ id: "msg_1" });
      }
      return new Response("busy", { status: 503 });
    });
    await sidecar.start();

    const notFound = await sidecar.request("GET", "/session/missing");
    expect(notFound.status).toBe(404);
    expect(notFound.retries).toBe(0);

    const writeBlocked = await sidecar.request("PUT", "/session/ses_1/todo", { items: [] });
    expect(writeBlocked.status).toBe(503);
    expect(writeBlocked.retries).toBe(0);

    const throttled = await sidecar.request("POST", "/session/ses_1/message", { parts: [] });
    expect(throttled.ok).toBe(true);
    expect(throttled.retries).toBe(1);
    expect(seen).toEqual(["GET", "PUT", "POST", "POST"]);
    await sidecar.stop();
  });

  it("只有子进程真的退出才重启", async () => {
    const { sidecar, children, lifecycle } = harness(async () => okResponse({ ok: true }));
    await sidecar.start();
    expect(children).toHaveLength(1);

    children[0].crash(1);
    expect(sidecar.exitReason?.type).toBe("exit");
    await waitFor(() => sidecar.healthy && sidecar.generation === 2, "进程退出后重启");
    expect(children).toHaveLength(2);
    const restarted = lifecycle.filter((item) => item.type === "restarted");
    expect(restarted).toHaveLength(1);
    expect(restarted[0]).toMatchObject({ generation: 2, reason: "exit" });

    const response = await sidecar.request("GET", "/session");
    expect(response.ok).toBe(true);
    expect(response.generation).toBe(2);
    await sidecar.stop();
  });
});
