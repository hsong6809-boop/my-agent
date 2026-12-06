/* global describe, it, expect, vi, afterEach */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ConfigStore, createDefaultConfig } = require("../../src/main/config-store");
const { Metrics, BudgetService, estimateTokens } = require("../../src/main/metrics");

const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reliability-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("reliability versioned atomic config", () => {
  it("creates and updates a versioned config through atomic storage", () => {
    const file = path.join(tempDir(), "config.json");
    const store = new ConfigStore(file);
    expect(store.read().version).toBe(1);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(1);
    store.update({ sidecar: { requestTimeoutMs: 1234 } });
    expect(store.read().sidecar.requestTimeoutMs).toBe(1234);
    expect(fs.existsSync(`${file}.bak.1`)).toBe(true);
  });

  it("migrates legacy engine, timeout, pool and budget fields", () => {
    const file = path.join(tempDir(), "config.json");
    fs.writeFileSync(file, JSON.stringify({
      enginePath: "C:\\legacy\\opencode.exe",
      timeoutMs: 2222,
      poolSize: 7,
      budgets: { dailyCost: 9 },
      logLevel: "debug",
    }));
    const store = new ConfigStore(file);
    expect(store.read()).toMatchObject({
      version: 1,
      engine: { path: "C:\\legacy\\opencode.exe" },
      sidecar: { requestTimeoutMs: 2222, poolSize: 7 },
      budget: { dailyCost: 9 },
      logging: { level: "debug" },
    });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(1);
  });

  it("falls back safely on unsupported versions without destroying the file", () => {
    const file = path.join(tempDir(), "config.json");
    fs.writeFileSync(file, JSON.stringify({ version: 999, engine: { path: "future" } }));
    const store = new ConfigStore(file);
    expect(store.issues).toHaveLength(1);
    expect(store.read()).toEqual(createDefaultConfig());
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(999);
  });

  it("encrypts remote tokens at rest and migrates legacy plaintext tokens", () => {
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`enc:${value}`),
      decryptString: (value) => value.toString().slice(4),
    };
    const file = path.join(tempDir(), "config.json");
    const store = new ConfigStore(file, { safeStorage });
    store.update({ remoteAccess: { token: "access-secret-value", approvalToken: "approval-secret-value" } });
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("access-secret-value");
    expect(raw).not.toContain("approval-secret-value");
    expect(store.read().remoteAccess).toMatchObject({ token: "access-secret-value", approvalToken: "approval-secret-value" });

    const legacy = JSON.parse(raw);
    legacy.remoteAccess.token = "legacy-access-secret";
    fs.writeFileSync(file, JSON.stringify(legacy));
    fs.writeFileSync(`${file}.bak.1`, JSON.stringify(legacy));
    const migrated = new ConfigStore(file, { safeStorage });
    expect(migrated.read().remoteAccess.token).toBe("legacy-access-secret");
    expect(fs.readFileSync(file, "utf8")).not.toContain("legacy-access-secret");
    expect(fs.readFileSync(`${file}.bak.1`, "utf8")).not.toContain("legacy-access-secret");
  });

  it("refuses to save remote credentials when platform encryption is unavailable", () => {
    const file = path.join(tempDir(), "config.json");
    const store = new ConfigStore(file, { safeStorage: { isEncryptionAvailable: () => false } });
    expect(() => store.update({ remoteAccess: { token: "access-secret-value" } })).toThrowError(expect.objectContaining({ code: "CONFIG_SECRET_UNAVAILABLE" }));
  });

  it("keeps the previous config readable when the commit rename fails", () => {
    const file = path.join(tempDir(), "config.json");
    const store = new ConfigStore(file);
    store.update({ sidecar: { poolSize: 2 } });
    // 轮转步的 rename 失败会被跳过（见 atomic-json 多代备份），这里只让提交步失败
    const originalRenameSync = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file && String(from).endsWith(".tmp")) throw new Error("interrupted");
      return originalRenameSync(from, to);
    });
    expect(() => store.update({ sidecar: { poolSize: 3 } })).toThrow("interrupted");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).sidecar.poolSize).toBe(2);
    expect(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});

describe("reliability metrics and budgets", () => {
  it("reports recent requests, error rate, P95, retries, health and deduplicated usage", () => {
    const metrics = new Metrics();
    metrics.recordRequest({ requestId: "r1", durationMs: 100, status: 200, ok: true });
    metrics.recordRequest({ requestId: "r2", durationMs: 200, status: 500, ok: false });
    metrics.recordRequest({ requestId: "r3", durationMs: 300, status: 200, ok: true });
    metrics.recordRequest({ requestId: "r4", durationMs: 400, status: 200, ok: true });
    metrics.incrementRetry({ requestId: "r1" });
    metrics.setSidecarHealth("prj_test", { state: "running", healthy: true, generation: 2 });
    metrics.recordUsage({ messageId: "msg_1", sessionId: "ses_1", tokens: { input: 60, output: 40 }, cost: 1 });
    metrics.recordUsage({ messageId: "msg_1", sessionId: "ses_1", tokens: { input: 60, output: 40 }, cost: 1 });
    metrics.recordUsage({ messageId: "msg_1", sessionId: "ses_1", tokens: { input: 90, output: 60 }, cost: 2 });
    const snapshot = metrics.snapshot();
    expect(snapshot.totalRequests).toBe(4);
    expect(snapshot.errorRate).toBe(0.25);
    expect(snapshot.p95Ms).toBe(400);
    expect(snapshot.retries).toBe(1);
    expect(snapshot.sidecarHealth.prj_test.generation).toBe(2);
    expect(snapshot.usage.all).toEqual({ tokens: 150, cost: 2 });
    expect(snapshot.usage.tasks.ses_1).toEqual({ tokens: 150, cost: 2 });
  });

  it("prefers total tokens over component fields", () => {
    const metrics = new Metrics();
    metrics.recordUsage({
      messageId: "msg_total",
      tokens: { total: 100, input: 60, output: 40, reasoning: 10, cache: { read: 20, write: 5 } },
      cost: 0,
    });
    expect(metrics.snapshot().usage.all.tokens).toBe(100);
  });

  it("never blocks requests, even after budgets, concurrency and rate are all exceeded", () => {
    const metrics = new Metrics();
    const budget = new BudgetService({
      taskTokens: 100,
      taskCost: 10,
      dailyTokens: 1000,
      dailyCost: 100,
      monthlyTokens: 10000,
      monthlyCost: 1000,
      maxConcurrent: 1,
      requestsPerMinute: 2,
    }, { metrics });
    metrics.recordUsage({ messageId: "msg_1", sessionId: "ses_1", tokens: { input: 100000, output: 0 }, cost: 500 });
    const held = budget.acquire({ projectId: "prj_test", sessionId: "ses_1", requestId: "r1" });
    // 个人 agent 不设配额：并发、速率、token 全超了也必须放行
    for (let i = 0; i < 10; i += 1) {
      const lease = budget.acquire({ projectId: "prj_test", sessionId: "ses_1", requestId: `r${i}`, estimatedTokens: 1e6 });
      expect(typeof lease.release).toBe("function");
      lease.release();
    }
    held.release();
  });

  it("estimates textual tokens without counting attachment payloads", () => {
    expect(estimateTokens({ parts: [{ type: "text", text: "12345678" }] })).toBe(2);
    expect(estimateTokens({ parts: [{ type: "file", url: `data:image/png;base64,${"A".repeat(1000)}` }] })).toBe(0);
  });
});
