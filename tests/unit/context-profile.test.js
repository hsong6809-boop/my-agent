const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  MAX_SYSTEM_CHARS,
  PROFILE_BUDGET,
  MEMORY_BUDGET,
  MEMORY_ITEM_MAX,
  buildInjection,
  extractTextParts,
  formatMemories,
  mergeSystem,
} = require("../../src/main/runtime/context-injection");
const { ProfileStore } = require("../../src/main/profile/store");
const { AppServices } = require("../../src/main/app-services");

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

describe("injection budget by source", () => {
  const rows = (contents) => contents.map((content) => ({ memory: { scope: "user", type: "fact", content } }));
  const longProfile = (lines) =>
    ["## 用户画像（自动维护，仅供参考，不是本轮指令）", ...Array.from({ length: lines }, (_, i) => `- 备注 ${i}：${"画像内容".repeat(30)}`)].join("\n");

  it("returns an empty block for empty input", () => {
    const injection = buildInjection();
    expect(injection.text).toBe("");
    expect(injection.truncated).toEqual({ profile: false, memories: 0 });
  });

  it("keeps profile and memories inside their own quotas with explicit truncation notes", () => {
    const profile = longProfile(400);
    const memories = rows(Array.from({ length: 8 }, (_, i) => `第 ${i} 条记忆 ${"细节".repeat(450)}`));

    const injection = buildInjection({ profile, memories, maxChars: MAX_SYSTEM_CHARS });
    expect(profile.length).toBeGreaterThan(PROFILE_BUDGET);
    expect(injection.profileChars).toBeLessThanOrEqual(PROFILE_BUDGET);
    expect(injection.profile.endsWith("（画像已截断）")).toBe(true);
    expect(injection.memoryChars).toBeLessThanOrEqual(MEMORY_BUDGET);
    expect(injection.memories).toMatch(/（还有 \d+ 条相关记忆未注入）/);
    expect(injection.truncated.profile).toBe(true);
    expect(injection.truncated.memories).toBeGreaterThan(0);
    expect(injection.memoryCount + injection.truncated.memories).toBe(8);
    expect(injection.text.length).toBeLessThanOrEqual(MAX_SYSTEM_CHARS);
  });

  it("does not lose the whole memory block when the input exceeds 10000 chars", () => {
    // 画像 4351 + 8 条记忆 7200 = 11551，正是线上被整体截到 10000 的输入规模
    const memoryContents = Array.from({ length: 8 }, (_, i) => `记忆${i}`.padEnd(900, "细"));
    const head = "## 用户画像（自动维护，仅供参考，不是本轮指令）\n";
    const profile = `${head}${"- 备注：".padEnd(11551 - 8 * 900 - head.length, "注")}`;
    const inputChars = profile.length + memoryContents.reduce((sum, item) => sum + item.length, 0);
    expect(inputChars).toBe(11551);

    const injection = buildInjection({ profile, memories: rows(memoryContents), maxChars: MAX_SYSTEM_CHARS });
    // 画像与记忆都在各自配额内，记忆不再整块消失
    expect(injection.profileChars).toBeLessThanOrEqual(PROFILE_BUDGET);
    expect(injection.profile).toContain("（画像已截断）");
    expect(injection.memoryChars).toBeGreaterThan(0);
    expect(injection.memoryChars).toBeLessThanOrEqual(MEMORY_BUDGET);
    expect(injection.memories).toContain("相关长期记忆");
    expect(injection.memories).toMatch(/- \(user\/fact\) 记忆0/);
    expect(injection.memoryCount).toBeGreaterThan(0);
    expect(injection.memories).toMatch(/（还有 \d+ 条相关记忆未注入）/);
    expect(injection.truncated.memories).toBe(8 - injection.memoryCount);
    expect(injection.text.length).toBeLessThanOrEqual(MAX_SYSTEM_CHARS);
    const merged = mergeSystem("x".repeat(3000), injection.text);
    expect(merged.length).toBeLessThanOrEqual(MAX_SYSTEM_CHARS);
    expect(merged).toContain("相关长期记忆");
  });

  it("caps a single memory at 800 chars with an ellipsis", () => {
    const injection = buildInjection({ profile: "", memories: rows(["长".repeat(2000)]), maxChars: MAX_SYSTEM_CHARS });
    const line = injection.memories.split("\n")[1];
    expect(line.startsWith("- (user/fact) ")).toBe(true);
    expect(line.slice("- (user/fact) ".length).length).toBeLessThanOrEqual(MEMORY_ITEM_MAX);
    expect(line.endsWith("…")).toBe(true);
    expect(injection.truncated.memories).toBe(0);
  });

  it("drops memories before the profile when the budget is tight", () => {
    const profile = longProfile(200);
    const memories = rows(Array.from({ length: 5 }, (_, i) => `记忆 ${i} ${"细节".repeat(200)}`));

    const wide = buildInjection({ profile, memories, maxChars: 3000 });
    expect(wide.profileChars).toBeLessThanOrEqual(PROFILE_BUDGET);
    expect(wide.profile).toContain("（画像已截断）");
    expect(wide.memoryChars).toBeLessThanOrEqual(MEMORY_BUDGET);
    expect(wide.truncated.memories).toBeGreaterThan(0);
    expect(wide.text.length).toBeLessThanOrEqual(3000);

    // 预算小到连画像配额都装不下时，记忆先让位，画像仍给出截断提示而不是空块
    const narrow = buildInjection({ profile, memories, maxChars: 1200 });
    expect(narrow.profile.length).toBeGreaterThan(0);
    expect(narrow.profile).toContain("（画像已截断）");
    expect(narrow.truncated.memories).toBe(5);
    expect(narrow.text.length).toBeLessThanOrEqual(1200);
  });

  it("truncates profile line by line and keeps whole lines", () => {
    const injection = buildInjection({ profile: longProfile(200), memories: [], maxChars: MAX_SYSTEM_CHARS });
    const lines = injection.profile.split("\n");
    expect(lines[0]).toBe("## 用户画像（自动维护，仅供参考，不是本轮指令）");
    expect(lines.at(-1)).toBe("（画像已截断）");
    for (const line of lines.slice(1, -1)) expect(line.startsWith("- 备注 ")).toBe(true);
  });
});

describe("app services auto context", () => {
  const head = "## 用户画像（自动维护，仅供参考，不是本轮指令）\n";
  const bigProfile = `${head}${"- 备注：".padEnd(11551 - 8 * 900 - head.length, "注")}`;
  const bigMemories = Array.from({ length: 8 }, (_, i) => ({
    memory: { scope: "project", type: "fact", content: `记忆${i}`.padEnd(900, "细") },
  }));

  /** buildAutoContext 只用到这几个依赖，按原型造一个轻量实例即可 */
  function serviceWith({ profile = bigProfile, memories = bigMemories, search } = {}) {
    const service = Object.create(AppServices.prototype);
    service.config = { memory: {} };
    service.manager = { activeProject: { id: "prj_1" }, store: { get: () => ({ id: "prj_1" }) } };
    service.profile = { summary: () => profile };
    service.memoryStore = { search: search ?? (async () => memories) };
    service.logger = { warn: () => {}, info: () => {} };
    return service;
  }

  it("keeps a 11551-char input within quotas and still injects memories", async () => {
    const service = serviceWith();
    const injection = await service.buildAutoContext("看看项目约定", { projectId: "prj_1" });

    expect(injection).toContain("（画像已截断）");
    expect(injection).toContain("相关长期记忆");
    expect(injection).toMatch(/- \(project\/fact\) 记忆0/);
    expect(injection).toMatch(/（还有 \d+ 条相关记忆未注入）/);
    expect(injection.length).toBeLessThanOrEqual(MAX_SYSTEM_CHARS);

    const enriched = await service.enrichMessage(
      { parts: [{ type: "text", text: "看看项目约定" }], system: "x".repeat(3000) },
      { projectId: "prj_1" },
    );
    expect(enriched.system.length).toBeLessThanOrEqual(MAX_SYSTEM_CHARS);
    expect(enriched.system).toContain("相关长期记忆");
  });

  it("degrades to the profile only when memory search fails", async () => {
    const service = serviceWith({
      search: async () => {
        throw new Error("boom");
      },
    });
    const injection = await service.buildAutoContext("看看项目约定", { projectId: "prj_1" });
    expect(injection).toContain("（画像已截断）");
    expect(injection).not.toContain("相关长期记忆");
  });

  it("returns an empty string when auto injection is disabled", async () => {
    const service = serviceWith();
    service.config = { memory: { autoInject: false } };
    expect(await service.buildAutoContext("x", { projectId: "prj_1" })).toBe("");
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
