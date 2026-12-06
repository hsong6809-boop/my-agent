/* global describe, it, expect */
const { EventEmitter } = require("events");
const { Sidecar } = require("../../src/main/sidecar");
const { SidecarPool } = require("../../src/main/sidecar-pool");

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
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

  crash() {
    this.killed = true;
    this.exitCode = 1;
    this.emit("exit", 1, null);
  }
}

function harness(fetchImpl, overrides = {}) {
  const children = [];
  const spawnCalls = [];
  const logs = [];
  const logger = {
    child() { return this; },
    debug(message, fields) { logs.push({ level: "debug", message, ...fields }); },
    info(message, fields) { logs.push({ level: "info", message, ...fields }); },
    warn(message, fields) { logs.push({ level: "warn", message, ...fields }); },
    error(message, fields) { logs.push({ level: "error", message, ...fields }); },
  };
  const sidecar = new Sidecar({
    cwd: process.cwd(),
    projectId: "prj_test",
    logger,
    spawnImpl(_exe, args, options) {
      const child = new FakeChild(1000 + children.length);
      children.push(child);
      spawnCalls.push({ args, options });
      return child;
    },
    fetchImpl,
    killImpl(child) { child.kill(); },
    // 这些用例用假的 fetchImpl 模拟引擎，长请求就不该再走真实 undici 传输层
    longRequestTransport: null,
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
  return { sidecar, children, spawnCalls, logs };
}

function okResponse(data = {}) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("reliability sidecar supervision", () => {
  it("injects Basic Auth and exposes state and generation", async () => {
    const calls = [];
    const { sidecar, children, spawnCalls } = harness(async (url, options) => {
      calls.push({ url, options });
      return okResponse();
    });
    expect(sidecar.state).toBe("stopped");
    await sidecar.start();
    expect(sidecar.state).toBe("running");
    expect(sidecar.generation).toBe(1);
    expect(spawnCalls[0].options.env.OPENCODE_SERVER_PASSWORD).toBe(sidecar.password);
    expect(spawnCalls[0].args).toContain("127.0.0.1");
    const result = await sidecar.request("GET", "/session");
    expect(result.ok).toBe(true);
    const expected = `Basic ${Buffer.from(`opencode:${sidecar.password}`).toString("base64")}`;
    expect(calls[0].options.headers.Authorization).toBe(expected);
    expect(calls[1].options.headers.Authorization).toBe(expected);
    await sidecar.stop();
    expect(sidecar.state).toBe("stopped");
    expect(sidecar.generation).toBe(2);
    expect(children[0].killed).toBe(true);
    await sidecar.start();
    expect(sidecar.state).toBe("running");
    expect(sidecar.generation).toBe(3);
    await sidecar.stop();
  });

  it("retries retriable failures and reports retry counts", async () => {
    let gets = 0;
    let posts = 0;
    const { sidecar } = harness(async (url, options) => {
      if (url.endsWith("/provider")) return okResponse();
      if (options.method === "GET") {
        gets += 1;
        return gets === 1 ? new Response("busy", { status: 503 }) : okResponse([{ id: "ses_1" }]);
      }
      posts += 1;
      return new Response("busy", { status: 503 });
    });
    await sidecar.start();
    const get = await sidecar.request("GET", "/value");
    const post = await sidecar.request("POST", "/value", {});
    expect(get.ok).toBe(true);
    expect(get.retries).toBe(1);
    expect(gets).toBe(2);
    expect(post.ok).toBe(false);
    expect(post.status).toBe(503);
    expect(posts).toBe(1);
    await sidecar.stop();
  });

  it("enforces hard timeout and streamed response limits", async () => {
    const { sidecar } = harness(async (url, options) => {
      if (url.endsWith("/provider")) return okResponse();
      if (url.endsWith("/slow")) {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("12345"));
          controller.close();
        },
      }), { status: 200 });
    }, { config: { requestTimeoutMs: 15, responseMaxBytes: 4, retryBaseMs: 1, retryMaxMs: 2, readyTimeoutMs: 500, pollIntervalMs: 5 } });
    await sidecar.start();
    const timeout = await sidecar.request("GET", "/slow");
    const capped = await sidecar.request("GET", "/large");
    expect(timeout.status).toBe(408);
    expect(timeout.error.code).toBe("REQUEST_TIMEOUT");
    expect(capped.status).toBe(413);
    expect(capped.error.code).toBe("RESPONSE_TOO_LARGE");
    await sidecar.stop();
  });

  it("forwards external cancellation to the actual HTTP request", async () => {
    let httpAborted = false;
    let markStarted;
    const httpStarted = new Promise((resolve) => { markStarted = resolve; });
    const { sidecar } = harness(async (url, options) => {
      if (url.endsWith("/provider")) return okResponse();
      markStarted();
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          httpAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    });
    await sidecar.start();
    const controller = new AbortController();
    const pending = sidecar.request("POST", "/session/ses_1/message", {}, { signal: controller.signal });
    await httpStarted;
    controller.abort();
    const result = await pending;
    expect(httpAborted).toBe(true);
    expect(result.status).toBe(499);
    expect(result.error.code).toBe("REQUEST_ABORTED");
    await sidecar.stop();
  });

  /** 就绪探针要立刻回，只有业务请求才慢；否则 sidecar 还没起来就超时了 */
  function slowFetch(delayMs) {
    return async (url, options) => {
      if (url.endsWith("/provider")) return okResponse();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
      return okResponse({ ok: true });
    };
  }

  it("waits for long tasks indefinitely when timeoutMs is 0", async () => {
    const { sidecar } = harness(slowFetch(400));
    await sidecar.start();
    // 配置里的短请求超时是 200ms，这里显式 0 必须压过它，否则长任务会被截断
    const result = await sidecar.request("POST", "/session/ses_1/message", { parts: [] }, { timeoutMs: 0 });
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    await sidecar.stop();
  });

  it("still reports 408 when a short request exceeds its timeout", async () => {
    const { sidecar } = harness(slowFetch(400));
    await sidecar.start();
    const result = await sidecar.request("GET", "/session", undefined, { timeoutMs: 100 });
    expect(result.status).toBe(408);
    expect(result.error.code).toBe("REQUEST_TIMEOUT");
    await sidecar.stop();
  });

  it("restarts a crashed process with a new generation and the pool hides it while unhealthy", async () => {
    const { sidecar, children } = harness(async () => okResponse());
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => sidecar });
    const project = { id: "prj_test", path: process.cwd() };
    const first = await pool.getOrCreate(project);
    expect(first.generation).toBe(1);
    children[0].crash();
    expect(pool.get(project.id)).toBe(null);
    await waitFor(() => sidecar.healthy && sidecar.generation === 2);
    expect(children).toHaveLength(2);
    expect(pool.get(project.id)).toBe(sidecar);
    const response = await sidecar.request("GET", "/session");
    expect(response.generation).toBe(2);
    await pool.stopAll();
  });

  it("fails fast with a terminal error once restarts are exhausted", async () => {
    const { sidecar, children } = harness(async () => okResponse(), {
      config: {
        pollIntervalMs: 5,
        readyTimeoutMs: 200,
        requestTimeoutMs: 300,
        restartBaseMs: 1,
        restartMaxMs: 2,
        maxRestartAttempts: 0,
      },
    });
    await sidecar.start();
    expect(sidecar.healthy).toBe(true);
    children[0].crash();
    await waitFor(() => sidecar.restartExhausted === true, 2000);
    const result = await sidecar.request("GET", "/session");
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("SIDECAR_RESTART_EXHAUSTED");
    await sidecar.stop();
  });
});
