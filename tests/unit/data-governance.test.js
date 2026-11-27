const fs = require("fs");
const os = require("os");
const path = require("path");
const { DataGovernanceService } = require("../../src/main/data-governance");

let dir;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe("DataGovernanceService", () => {
  it("exports redacted data and deletes logs", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-governance-"));
    fs.mkdirSync(path.join(dir, "logs"));
    fs.writeFileSync(path.join(dir, "logs", "app.jsonl"), "{}\n");
    const service = new DataGovernanceService({
      userDataDir: dir,
      taskService: { list: async () => [{ id: "t1", token: "secret" }] },
      memoryService: { list: async () => [] },
      sessionService: { list: async () => [] },
    });
    const data = await service.export();
    expect(data.tasks[0].token).toBe("[redacted]");
    expect(await service.delete("logs")).toEqual({ ok: true, deleted: 1 });
  });
});
