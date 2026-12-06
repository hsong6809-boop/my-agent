const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  extractTextParts,
  formatMemories,
  mergeSystem,
  MAX_SYSTEM_CHARS,
} = require("../../src/main/runtime/context-injection");
const { ProfileStore } = require("../../src/main/profile/store");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-context-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("context injection formatting", () => {
  it("extracts only text parts", () => {
    expect(extractTextParts([
      { type: "text", text: "a" },
      { type: "file", url: "x" },
      { type: "text", text: "b" },
    ])).toBe("a\nb");
    expect(extractTextParts(undefined)).toBe("");
  });

  it("respects the memory limit and includes a header", () => {
    const results = Array.from({ length: 8 }, (_, index) => ({
      memory: { scope: "user", type: "fact", content: `m${index}` },
    }));
    const block = formatMemories(results, { limit: 5 });
    expect(block).toContain("相关长期记忆");
    expect((block.match(/m\d/g) ?? [])).toHaveLength(5);
  });

  it("merges system text and clamps to the engine limit", () => {
    expect(mergeSystem("base", "extra")).toBe("base\n\nextra");
    expect(mergeSystem(undefined, "extra")).toBe("extra");
    const bounded = mergeSystem("x".repeat(MAX_SYSTEM_CHARS - 5), "y".repeat(200));
    expect(bounded.length).toBeLessThanOrEqual(MAX_SYSTEM_CHARS);
    expect(bounded.endsWith("…")).toBe(true);
  });
});

describe("user profile store", () => {
  it("seeds environment facts and accumulates updates", () => {
    const profile = new ProfileStore(path.join(tempDir(), "profile.json"));
    const seeded = profile.read();
    expect(seeded.language).toBeTruthy();
    expect(seeded.tone).toBeTruthy();
    expect(seeded.os).toBeTruthy();

    profile.update({ preferredName: "阿链", conventions: ["中文回答", "中文回答"] });
    const updated = profile.read();
    expect(updated.preferredName).toBe("阿链");
    expect(updated.conventions).toEqual(["中文回答"]);
    expect(updated.updatedAt).toBeTruthy();

    const summary = profile.summary();
    expect(summary).toContain("阿链");
    expect(summary).toContain("中文回答");
    expect(summary).not.toContain(os.homedir());
  });

  it("rejects invalid updates", () => {
    const profile = new ProfileStore(path.join(tempDir(), "profile.json"));
    expect(() => profile.update({ conventions: "not-array" })).toThrow(/数组/);
    expect(() => profile.update(null)).toThrow(/对象/);
  });

  it("persists across instances", () => {
    const file = path.join(tempDir(), "profile.json");
    new ProfileStore(file).update({ name: "Lian 用户" });
    const reloaded = new ProfileStore(file).read();
    expect(reloaded.name).toBe("Lian 用户");
  });
});
