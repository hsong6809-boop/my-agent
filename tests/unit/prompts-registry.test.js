const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  LIAN_AGENT_NAME,
  PROMPT_FILES,
  loadPrompts,
  composeSystemPrompt,
} = require("../../src/main/prompts/registry");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-prompts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("prompt registry", () => {
  it("seeds shipped prompts into userData and composes the lian system prompt", () => {
    const userData = tempDir();
    const bundle = loadPrompts({ userDataDir: userData });

    expect(bundle.name).toBe("lian-core");
    expect(bundle.version).toBe("1.0.0");
    expect(LIAN_AGENT_NAME).toBe("lian");
    for (const name of PROMPT_FILES) {
      expect(fs.existsSync(path.join(userData, "prompts", name))).toBe(true);
    }
    expect(fs.existsSync(bundle.projectRulesPath)).toBe(true);
    expect(bundle.system).toContain("你是 Lian（链）");
    expect(bundle.system).toContain("先理解，再动手");
    expect(bundle.agentConfig.mode).toBe("primary");
    expect(bundle.agentConfig.prompt).toBe(bundle.system);
    for (const key of ["persona", "behavior", "projectRules", "system"]) {
      expect(bundle.hashes[key]).toMatch(/^[a-f0-9]{16}$/);
    }
  });

  it("preserves user edits and reports a changed hash on reload", () => {
    const userData = tempDir();
    const first = loadPrompts({ userDataDir: userData });
    const personaPath = path.join(userData, "prompts", "persona.md");
    fs.writeFileSync(personaPath, "你是自定义的 Lian。\n", "utf8");

    const second = loadPrompts({ userDataDir: userData });
    expect(second.system).toContain("你是自定义的 Lian。");
    expect(second.hashes.persona).not.toBe(first.hashes.persona);
  });

  it("falls back to shipped content when a prompt file is missing", () => {
    const userData = tempDir();
    loadPrompts({ userDataDir: userData });
    fs.rmSync(path.join(userData, "prompts", "behavior.md"));

    const bundle = loadPrompts({ userDataDir: userData });
    expect(bundle.behavior.trim().length).toBeGreaterThan(0);
    expect(bundle.system).toContain("先理解，再动手");
  });

  it("composes sections in a stable order", () => {
    const system = composeSystemPrompt({ persona: "P", behavior: "B", projectRules: "R" });
    expect(system).toBe("P\n\n---\n\nB\n\n---\n\nR");
  });
});
