const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  previewProjectAgents,
  writeProjectAgents,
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

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("project AGENTS.md generation", () => {
  it("builds a draft from project facts without writing", () => {
    const dir = makeProject();
    const preview = previewProjectAgents(dir);
    expect(preview.exists).toBe(false);
    expect(preview.draft).toContain("demo-app");
    expect(preview.draft).toContain("npm run dev");
    expect(preview.draft).toContain("React");
    expect(preview.draft).toContain("TypeScript");
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
  });

  it("requires explicit confirmation before writing", () => {
    const dir = makeProject();
    const preview = previewProjectAgents(dir);
    expect(() => writeProjectAgents(dir, preview.draft, { confirm: false })).toThrow(/确认/);
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
  });

  it("writes and backs up an existing file", () => {
    const dir = makeProject();
    const preview = previewProjectAgents(dir);
    const first = writeProjectAgents(dir, preview.draft, { confirm: true });
    expect(first.written).toBe(true);
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(true);

    const second = writeProjectAgents(dir, `${preview.draft}\n<!-- update -->\n`, { confirm: true });
    expect(second.backup).toBeTruthy();
    expect(fs.existsSync(second.backup)).toBe(true);
    expect(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toContain("<!-- update -->");
  });

  it("rejects a missing project directory", () => {
    expect(() => previewProjectAgents(path.join(tempDir(), "missing"))).toThrow(/不存在/);
  });
});
