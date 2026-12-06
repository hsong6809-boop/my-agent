/* global describe, it, expect, vi, beforeEach, afterEach */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { TaskStore } = require("../../src/main/runtime/task-store");
const { AtomicJsonStore } = require("../../src/main/lib/atomic-json");
const { createTask } = require("../../src/main/runtime/models");

const silentLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-durability-"));
  tempDirs.push(dir);
  return dir;
}

function input(overrides = {}) {
  return createTask({
    id: "task-dur",
    projectId: "prj_dur",
    goal: "持久化分档",
    model: { providerID: "primary", modelID: "model-a" },
    steps: [{ id: "one", title: "One", instructions: "do one" }],
    ...overrides,
  });
}

function onDisk(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function statusOnDisk(filePath, id = "task-dur") {
  return onDisk(filePath)?.tasks?.find((task) => task.id === id)?.status ?? null;
}

describe("TaskStore 分档落盘", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("中间态走 200ms 防抖，终态与暂停立即落盘", () => {
    const filePath = path.join(tempDir(), "runtime", "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    store.create(input());
    expect(onDisk(filePath)).toBe(null);

    vi.advanceTimersByTime(200);
    expect(statusOnDisk(filePath)).toBe("queued");

    store.update("task-dur", (task) => ({ ...task, status: "running" }));
    expect(statusOnDisk(filePath)).toBe("queued");

    store.update("task-dur", (task) => ({ ...task, status: "succeeded" }));
    expect(statusOnDisk(filePath)).toBe("succeeded");

    store.update("task-dur", (task) => ({ ...task, status: "running" }));
    expect(statusOnDisk(filePath)).toBe("succeeded");
    store.update("task-dur", (task) => ({ ...task, status: "paused" }));
    expect(statusOnDisk(filePath)).toBe("paused");
  });

  it("防抖窗口内的多次中间态只写一次盘", () => {
    const filePath = path.join(tempDir(), "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    const write = vi.spyOn(AtomicJsonStore.prototype, "write");
    try {
      store.create(input());
      vi.advanceTimersByTime(200);
      const afterCreate = write.mock.calls.length;
      expect(afterCreate).toBe(1);

      for (const status of ["planning", "running", "waiting_permission", "running"]) {
        store.update("task-dur", (task) => ({ ...task, status }));
      }
      expect(write.mock.calls.length).toBe(afterCreate);
      vi.advanceTimersByTime(200);
      expect(write.mock.calls.length).toBe(afterCreate + 1);
    } finally {
      write.mockRestore();
      store.close();
    }
  });

  it("defer 选项强制走防抖，不因状态变化提前落盘", () => {
    const filePath = path.join(tempDir(), "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    store.create(input());
    vi.advanceTimersByTime(200);
    store.update("task-dur", (task) => ({ ...task, status: "running" }), { defer: true });
    expect(statusOnDisk(filePath)).toBe("queued");
    vi.advanceTimersByTime(200);
    expect(statusOnDisk(filePath)).toBe("running");
    store.close();
  });

  it("close() 先 flushNow，退出不丢进度", () => {
    const filePath = path.join(tempDir(), "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    store.create(input());
    store.update("task-dur", (task) => ({ ...task, status: "running", summary: "half way" }));
    expect(onDisk(filePath)).toBe(null);

    store.close();
    const document = onDisk(filePath);
    expect(document.tasks[0].status).toBe("running");
    expect(document.tasks[0].summary).toBe("half way");
    expect(new TaskStore({ filePath, logger: silentLogger }).get("task-dur").status).toBe("running");
  });

  it("flushNow() 是幂等的，没有待写内容时返回 false", () => {
    const filePath = path.join(tempDir(), "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    store.create(input());
    expect(store.flushNow()).toBe(true);
    expect(store.flushNow()).toBe(false);
    store.close();
  });
});

describe("启动兜底：记忆库坏库降级", () => {
  const { openMemoryStoreWithFallback } = require("../../src/main/app-services");

  function recorder() {
    const entries = [];
    return {
      entries,
      logger: {
        child() { return this; },
        debug() {},
        info() {},
        warn(message, fields) { entries.push({ level: "warn", message, ...fields }); },
        error(message, fields) { entries.push({ level: "error", message, ...fields }); },
      },
    };
  }

  it("坏库改名留档后用新库重建，并标记 degraded", () => {
    const dir = tempDir();
    const filePath = path.join(dir, "memory.db");
    fs.writeFileSync(filePath, "corrupt", "utf8");
    fs.writeFileSync(`${filePath}-wal`, "wal", "utf8");
    const { entries, logger } = recorder();
    let attempt = 0;
    const open = (name) => {
      attempt += 1;
      if (attempt === 1) throw new Error("file is not a database");
      return { name };
    };

    const result = openMemoryStoreWithFallback(filePath, { logger }, { open, now: () => 1_700_000_000_000 });

    expect(result.degraded).toBe(true);
    expect(result.reason).toBe("file is not a database");
    expect(result.store).toEqual({ name: filePath });
    expect(fs.existsSync(filePath)).toBe(false);
    expect(fs.existsSync(`${filePath}-wal`)).toBe(false);
    expect(fs.readdirSync(dir).some((name) => name.startsWith("memory.db.corrupt-"))).toBe(true);
    expect(entries.some((entry) => entry.level === "error" && entry.event === "memory.degraded")).toBe(true);
  });

  it("重建也失败时退到内存库，不阻断启动", () => {
    const dir = tempDir();
    const filePath = path.join(dir, "memory.db");
    const { logger } = recorder();
    const open = (name) => {
      if (name === ":memory:") return { name };
      throw new Error("unable to open database file");
    };

    const result = openMemoryStoreWithFallback(filePath, { logger }, { open });
    expect(result.degraded).toBe(true);
    expect(result.store).toEqual({ name: ":memory:" });
  });

  it("库正常时不改名也不降级", () => {
    const dir = tempDir();
    const filePath = path.join(dir, "memory.db");
    fs.writeFileSync(filePath, "", "utf8");
    const { entries, logger } = recorder();

    const result = openMemoryStoreWithFallback(filePath, { logger }, { open: () => ({ ok: true }) });
    expect(result.degraded).toBe(false);
    expect(entries).toHaveLength(0);
    expect(fs.existsSync(filePath)).toBe(true);
  });
});
