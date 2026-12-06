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
  }

  kill() {
    this.killed = true;
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  }
}

function okResponse(data = {}) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
}

/** 挂住直到被 abort，模拟引擎活着但不回包 */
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
    projectId: "prj_live",
    logger,
    spawnImpl() {
      const child = new FakeChild(2000 + children.length);
      children.push(child);
      return child;
    },
    fetchImpl,
    killImpl(child) { child.kill(); },
    // 这些用例用假的 fetchImpl 模拟引擎，长请求不该再走真实 undici 传输层
    longRequestTransport: null,
    onLifecycle: (info) => lifecycle.push(info),
    config: {
      pollIntervalMs: 5,
      readyTimeoutMs: 500,
      requestTimeoutMs: 200,
      responseMaxBytes: 1024,
      retryBaseMs: 1,
      retryMaxMs: 2,
      restartBaseMs: 5,
      restartMaxMs: 20,
      livenessIntervalMs: 15,
      livenessTimeoutMs: 15,
    },
    ...overrides,
  });
  return { sidecar, children, logs, lifecycle };
}

describe("sidecar 输出消费与探活", () => {
  it("按行消费 stdout 进环形缓冲，并以 debug 级别记录", async () => {
    const { sidecar, children, logs } = harness(async () => okResponse());
    await sidecar.start();
    const child = children[0];
    child.stdout.emit("data", Buffer.from('{"level":"info","msg":"boot"}\n{"level":"info","ms', "utf8"));
    child.stdout.emit("data", Buffer.from('g":"ready"}\n\n', "utf8"));

    expect(sidecar.recentStdout()).toEqual([
      '{"level":"info","msg":"boot"}',
      '{"level":"info","msg":"ready"}',
    ]);
    const stdoutLogs = logs.filter((item) => item.event === "sidecar.stdout");
    expect(stdoutLogs.length).toBe(2);
    expect(stdoutLogs.every((item) => item.level === "debug")).toBe(true);

    // 环形缓冲上限 200 行
    child.stdout.emit("data", Buffer.from(`${Array.from({ length: 260 }, (_, i) => `line-${i}`).join("\n")}\n`, "utf8"));
    expect(sidecar.recentStdout()).toHaveLength(200);
    expect(sidecar.recentStdout().at(-1)).toBe("line-259");
    await sidecar.stop();
  });

  it("探活连续失败只记录健康状态，不 kill 也不重启", async () => {
    let providerCalls = 0;
    let hangProbe = false;
    const { sidecar, children, logs, lifecycle } = harness(async (url, options) => {
      if (url.endsWith("/provider")) {
        providerCalls += 1;
        if (hangProbe) return hangUntilAborted(options);
        return okResponse();
      }
      return okResponse({ ok: true });
    });

    await sidecar.start();
    expect(sidecar.healthy).toBe(true);
    hangProbe = true;

    await waitFor(() => sidecar.liveness.failures >= 2, "liveness failures");
    expect(sidecar.liveness.ok).toBe(false);
    expect(sidecar.liveness.reason).toBeTruthy();
    // 进程还在：不重启、不换 generation、不丢 lifecycle
    expect(children).toHaveLength(1);
    expect(children[0].killed).toBe(false);
    expect(sidecar.state).toBe("running");
    expect(sidecar.generation).toBe(1);
    expect(lifecycle.filter((info) => info.type === "restarted")).toHaveLength(0);
    expect(logs.some((item) => item.event === "sidecar.unresponsive")).toBe(false);
    expect(logs.some((item) => item.event === "sidecar.restart_scheduled")).toBe(false);

    // 恢复健康后探活计数归零，请求照常可用
    hangProbe = false;
    await waitFor(() => sidecar.liveness.failures === 0, "liveness recovered");
    expect(sidecar.liveness.ok).toBe(true);
    const response = await sidecar.request("GET", "/session");
    expect(response.ok).toBe(true);
    expect(response.generation).toBe(1);
    expect(providerCalls).toBeGreaterThan(2);
    await sidecar.stop();
  });

  it("探活在退出中暂停，stop() 之后不再打 /provider", async () => {
    let providerCalls = 0;
    const { sidecar } = harness(async (url, options) => {
      if (url.endsWith("/provider")) {
        providerCalls += 1;
        return okResponse();
      }
      return options?.signal ? okResponse() : okResponse();
    });
    await sidecar.start();
    const afterReady = providerCalls;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(providerCalls).toBeGreaterThan(afterReady);

    await sidecar.stop();
    const afterStop = providerCalls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(providerCalls).toBe(afterStop);
    expect(sidecar.state).toBe("stopped");
  });

  it("探活成功不改变状态，正在进行的请求不受影响", async () => {
    let resolvePost;
    const posted = new Promise((resolve) => { resolvePost = resolve; });
    const { sidecar } = harness(async (url, options) => {
      if (url.endsWith("/provider")) return okResponse();
      return new Promise((resolve) => {
        resolvePost();
        options.signal?.addEventListener("abort", () => resolve(okResponse({ aborted: true })), { once: true });
        setTimeout(() => resolve(okResponse({ ok: true })), 120);
      });
    });
    await sidecar.start();
    const pending = sidecar.request("POST", "/session/ses_1/message", {}, { timeoutMs: 0 });
    await posted;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const result = await pending;
    expect(sidecar.healthy).toBe(true);
    expect(sidecar.state).toBe("running");
    expect(result.status).toBe(200);
    expect(result.data).toEqual({ ok: true });
    await sidecar.stop();
  });
});
