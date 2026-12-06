const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  previewProjectAgents,
  writeProjectAgents,
  mergeProjectAgents,
  buildProjectAgentsDiff,
  resolveProjectAgentsTarget,
  AUTO_BLOCK_START,
  AUTO_BLOCK_END,
} = require("../../src/main/project-agents");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-agents-"));
  tempDirs.push(dir);
  return dir;
}

function makeProject() {
  const dir = tempDir();
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "demo-app",
      scripts: { dev: "vite", test: "vitest" },
      dependencies: { react: "^19.0.0" },
      devDependencies: { typescript: "^5.0.0" },
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}\n", "utf8");
  fs.mkdirSync(path.join(dir, "src"));
  return dir;
}

function expectErrorCode(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `应当抛出 ${code}`).toBeTruthy();
  expect(caught.code).toBe(code);
  return caught;
}

function agentsMd(dir) {
  return path.join(dir, "AGENTS.md");
}

function backupsOf(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith("AGENTS.md.bak-")).sort();
}

// Windows 上普通文件符号链接需要开发者模式，退化为 junction（同样被 lstat 判为链接）
function linkOutside(target, linkPath) {
  const types = process.platform === "win32" ? ["junction", "dir", "file"] : [undefined];
  for (const type of types) {
    try {
      fs.symlinkSync(target, linkPath, type);
      return true;
    } catch {
      // 换下一种链接类型
    }
  }
  return false;
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("project AGENTS.md generation", () => {
  it("builds a draft from project facts without writing", () => {
    const dir = makeProject();
    const preview = previewProjectAgents(dir);
    expect(preview.exists).toBe(false);
    expect(preview.current).toBeNull();
    expect(preview.draft).toContain("demo-app");
    expect(preview.draft).toContain("npm run dev");
    expect(preview.draft).toContain("React");
    expect(preview.draft).toContain("TypeScript");
    expect(typeof preview.diff).toBe("string");
    expect(preview.merged).toBe(preview.draft);
    expect(fs.existsSync(agentsMd(dir))).toBe(false);
  });

  it("requires explicit confirmation before writing", () => {
    const dir = makeProject();
    const preview = previewProjectAgents(dir);
    expect(() => writeProjectAgents(dir, preview.draft, { confirm: false })).toThrow(/确认/);
    expectErrorCode(() => writeProjectAgents(dir, preview.draft, { confirm: false }), "AGENTS_WRITE_NOT_CONFIRMED");
    expect(fs.existsSync(agentsMd(dir))).toBe(false);
  });

  it("writes a new file without a backup", () => {
    const dir = makeProject();
    const preview = previewProjectAgents(dir);
    const first = writeProjectAgents(dir, preview.draft, { confirm: true });
    expect(first.written).toBe(true);
    expect(first.created).toBe(true);
    expect(first.mode).toBe("merge");
    expect(first.backup).toBeNull();
    expect(fs.existsSync(agentsMd(dir))).toBe(true);
  });

  it("rejects a missing project directory", () => {
    expect(() => previewProjectAgents(path.join(tempDir(), "missing"))).toThrow(/不存在/);
  });
});

describe("merge into the auto block", () => {
  const draftA = "# AGENTS.md\n\n## 项目概览\n\n- 名称：demo-app\n";
  const draftB = "# AGENTS.md\n\n## 项目概览\n\n- 名称：demo-app-renamed\n";

  it("appends the draft as a new block and keeps handwritten text verbatim", () => {
    const current = "# 我的笔记\n\n- 手写约定：先写测试\n";
    const merged = mergeProjectAgents(current, draftA);
    expect(merged.startsWith(current)).toBe(true);
    expect(merged).toContain(AUTO_BLOCK_START);
    expect(merged).toContain(AUTO_BLOCK_END);
    expect(merged).toContain("- 手写约定：先写测试");
    expect(merged.indexOf(AUTO_BLOCK_START)).toBeGreaterThan(current.indexOf("手写约定"));
  });

  it("keeps handwritten text across two generations and only one block", () => {
    const dir = makeProject();
    fs.writeFileSync(agentsMd(dir), "# 我的笔记\n\n- 手写约定：先写测试\n", "utf8");

    writeProjectAgents(dir, { content: draftA, mode: "merge" }, { confirm: true });
    const afterFirst = fs.readFileSync(agentsMd(dir), "utf8");
    expect(afterFirst).toContain("- 手写约定：先写测试");
    expect(afterFirst).toContain("名称：demo-app\n");

    writeProjectAgents(dir, { content: draftB, mode: "merge" }, { confirm: true });
    const afterSecond = fs.readFileSync(agentsMd(dir), "utf8");
    expect(afterSecond).toContain("- 手写约定：先写测试");
    expect(afterSecond.startsWith("# 我的笔记\n")).toBe(true);
    expect(afterSecond).toContain("名称：demo-app-renamed");
    expect(afterSecond.split(AUTO_BLOCK_START).length - 1).toBe(1);
    expect(afterSecond.split(AUTO_BLOCK_END).length - 1).toBe(1);
  });

  it("replaces only the text inside the block", () => {
    const current = [
      "# 顶部手写",
      "",
      "保留我",
      AUTO_BLOCK_START,
      "旧生成内容",
      AUTO_BLOCK_END,
      "",
      "底部手写",
      "",
    ].join("\n");
    const merged = mergeProjectAgents(current, draftB);
    expect(merged).toContain("# 顶部手写\n\n保留我\n");
    expect(merged).toContain("\n\n底部手写\n");
    expect(merged).not.toContain("旧生成内容");
    expect(merged).toContain("名称：demo-app-renamed");
    const before = merged.slice(0, merged.indexOf(AUTO_BLOCK_START));
    const after = merged.slice(merged.indexOf(AUTO_BLOCK_END) + AUTO_BLOCK_END.length);
    expect(before).toBe("# 顶部手写\n\n保留我\n");
    expect(after).toBe("\n\n底部手写\n");
  });

  it("returns the draft when current is empty or missing", () => {
    expect(mergeProjectAgents(null, draftA)).toBe(draftA);
    expect(mergeProjectAgents(undefined, draftA)).toBe(draftA);
    expect(mergeProjectAgents("   \n\n", draftA)).toBe(draftA);
    expect(mergeProjectAgents("", draftA)).toBe(draftA);
  });

  it("appends a new block when the existing block is not closed", () => {
    const current = `# 手写\n\n${AUTO_BLOCK_START}\n半截区块\n`;
    const merged = mergeProjectAgents(current, draftA);
    expect(merged.startsWith(current)).toBe(true);
    expect(merged.split(AUTO_BLOCK_START).length - 1).toBe(2);
    expect(merged).toContain(AUTO_BLOCK_END);
  });

  it("previews the merged result and its diff", () => {
    const dir = makeProject();
    fs.writeFileSync(agentsMd(dir), "# 手写\n\n我的约定\n", "utf8");
    const preview = previewProjectAgents(dir);
    expect(preview.exists).toBe(true);
    expect(preview.current).toContain("我的约定");
    expect(preview.merged).toContain("我的约定");
    expect(preview.merged).toContain(AUTO_BLOCK_START);
    expect(preview.diff.split("\n").every((line) => line === "" || "+- …".includes(line[0]))).toBe(true);
  });
});

describe("replace mode", () => {
  it("overwrites handwritten content only when explicitly requested", () => {
    const dir = makeProject();
    fs.writeFileSync(agentsMd(dir), "# 手写\n\n- 手写约定\n", "utf8");
    const result = writeProjectAgents(dir, { content: "# 新内容\n", mode: "replace" }, { confirm: true });
    expect(result.mode).toBe("replace");
    expect(result.created).toBe(false);
    const written = fs.readFileSync(agentsMd(dir), "utf8");
    expect(written).toBe("# 新内容\n");
    expect(written).not.toContain("手写约定");
    expect(written).not.toContain(AUTO_BLOCK_START);
  });

  it("rejects an unknown write mode", () => {
    const dir = makeProject();
    expectErrorCode(
      () => writeProjectAgents(dir, { content: "# x\n", mode: "append" }, { confirm: true }),
      "AGENTS_MODE_INVALID",
    );
    expect(fs.existsSync(agentsMd(dir))).toBe(false);
  });
});

describe("path safety", () => {
  it("rejects a target outside the project root", () => {
    const dir = makeProject();
    expectErrorCode(
      () => resolveProjectAgentsTarget(dir, path.join("..", "escape", "AGENTS.md")),
      "AGENTS_PATH_BLOCKED",
    );
    expectErrorCode(
      () => resolveProjectAgentsTarget(dir, path.resolve(path.dirname(dir), "AGENTS.md")),
      "AGENTS_PATH_BLOCKED",
    );
    expect(resolveProjectAgentsTarget(dir)).toBe(agentsMd(dir));
  });

  it("rejects a symlinked AGENTS.md for both preview and write", (ctx) => {
    const dir = makeProject();
    const outside = tempDir();
    const outsideFile = path.join(outside, "AGENTS.md");
    fs.writeFileSync(outsideFile, "# 外部文件\n", "utf8");
    const linkPath = agentsMd(dir);
    if (!linkOutside(outside, linkPath)) {
      // 无建链接权限的环境跳到下一条用例（junction 在 Windows 上通常可用）
      if (typeof ctx.skip === "function") ctx.skip();
      return;
    }
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expectErrorCode(() => previewProjectAgents(dir), "PROJECT_AGENTS_SYMLINK");
    expectErrorCode(
      () => writeProjectAgents(dir, { content: "# 覆盖\n", mode: "replace" }, { confirm: true }),
      "PROJECT_AGENTS_SYMLINK",
    );
    expectErrorCode(
      () => writeProjectAgents(dir, { content: "# 合并\n", mode: "merge" }, { confirm: true }),
      "PROJECT_AGENTS_SYMLINK",
    );
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("# 外部文件\n");
  });

  it("refuses to merge when the existing file cannot be read", () => {
    const dir = makeProject();
    const huge = `# big\n${"x".repeat(300 * 1024)}`;
    fs.writeFileSync(agentsMd(dir), huge, "utf8");
    expectErrorCode(
      () => writeProjectAgents(dir, { content: "# draft\n", mode: "merge" }, { confirm: true }),
      "AGENTS_READ_FAILED",
    );
    expect(fs.statSync(agentsMd(dir)).size).toBe(huge.length);
  });
});

describe("backups", () => {
  it("names backups with a timestamp and keeps the newest five", () => {
    const dir = makeProject();
    const created = [];
    writeProjectAgents(dir, "# 第 1 版\n", { confirm: true });
    for (let i = 2; i <= 8; i += 1) {
      const result = writeProjectAgents(dir, `# 第 ${i} 版\n`, { confirm: true });
      expect(result.backup).toBeTruthy();
      created.push(result.backup);
    }
    // 每次备份都是新文件，不会互相覆盖
    expect(new Set(created).size).toBe(7);
    for (const backup of created) {
      expect(path.basename(backup)).toMatch(/^AGENTS\.md\.bak-\d{8}-\d{6}(-\d+)?$/);
    }

    const kept = backupsOf(dir);
    expect(kept.length).toBe(5);
    // 最近 5 份留下，最旧两份被清理
    expect(fs.existsSync(created[6])).toBe(true);
    expect(fs.existsSync(created[5])).toBe(true);
    expect(fs.existsSync(created[0])).toBe(false);
    expect(fs.existsSync(created[1])).toBe(false);
    // 被保留的备份都是真实历史版本
    expect(fs.readFileSync(created[6], "utf8")).toContain("第 7 版");
  });
});

describe("unified diff", () => {
  it("prefixes every line with +, - or space", () => {
    const diff = buildProjectAgentsDiff("# A\nalpha\n", "# A\nbeta\n");
    expect(diff).toBe(" # A\n-alpha\n+beta");
  });

  it("marks additions for a brand new file", () => {
    const diff = buildProjectAgentsDiff(null, "# A\nbeta\n");
    expect(diff.split("\n")).toEqual(["+# A", "+beta"]);
  });

  it("truncates to 400 lines and says so", () => {
    const current = Array.from({ length: 300 }, (_, i) => `old-${i}`).join("\n");
    const draft = Array.from({ length: 300 }, (_, i) => `new-${i}`).join("\n");
    const lines = buildProjectAgentsDiff(current, draft).split("\n");
    expect(lines.length).toBe(400);
    expect(lines[399]).toContain("已截断");
    expect(lines[399]).toContain("共 600 行");
    expect(lines[0]).toBe("-old-0");
    expect(lines.slice(0, 399).filter((line) => line.startsWith("+")).length).toBeGreaterThan(0);
  });
});
