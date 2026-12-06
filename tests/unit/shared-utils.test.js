const fs = require("fs");
const os = require("os");
const path = require("path");
const { AtomicJsonStore } = require("../../src/main/lib/atomic-json");
const { Logger, redact } = require("../../src/main/lib/logger");
const { AppError, errorEnvelope } = require("../../src/main/lib/errors");
const { ProjectStore } = require("../../src/main/projects");

const dirs = [];
function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-test-"));
  dirs.push(dir);
  return path.join(dir, "state.json");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("AtomicJsonStore", () => {
  it("writes, updates and restores the latest backup", () => {
    const file = tempFile();
    const store = new AtomicJsonStore(file, { version: 1, items: [] });
    expect(store.read()).toEqual({ version: 1, items: [] });
    store.write({ version: 1, items: [] });
    store.update((state) => ({ ...state, items: ["a"] }));
    store.update((state) => ({ ...state, items: ["b"] }));
    expect(store.read().items).toEqual(["b"]);
    fs.writeFileSync(file, "{broken", "utf8");
    expect(store.read().items).toEqual(["a"]);
  });
});

describe("ProjectStore", () => {
  it("recovers the previous registry from its atomic backup", () => {
    const file = tempFile();
    const store = new ProjectStore(file);
    const project = store.upsertByPath(path.dirname(file));
    store.update(project.id, { name: "updated" });
    fs.writeFileSync(file, "{broken", "utf8");
    expect(new ProjectStore(file).get(project.id).name).toBe(path.basename(path.dirname(file)));
  });
});

describe("Logger", () => {
  it("redacts sensitive fields recursively", () => {
    expect(redact({ token: "x", nested: { apiKey: "y" }, ok: 1 })).toEqual({
      token: "[redacted]",
      nested: { apiKey: "[redacted]" },
      ok: 1,
    });
  });

  it("writes structured json lines", () => {
    const file = tempFile();
    const logger = new Logger({ filePath: file });
    logger.child({ projectId: "p1" }).info("hello", { password: "secret" });
    logger.flush();
    const record = JSON.parse(fs.readFileSync(file, "utf8").trim());
    expect(record.projectId).toBe("p1");
    expect(record.password).toBe("[redacted]");
  });
});

describe("errors", () => {
  it("returns a stable envelope for application errors", () => {
    const result = errorEnvelope(new AppError("BAD", "bad", { status: 422 }), "r1");
    expect(result).toMatchObject({ ok: false, error: { code: "BAD", status: 422, requestId: "r1" } });
  });
});
