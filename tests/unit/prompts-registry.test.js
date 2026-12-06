const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const {
  LIAN_AGENT_NAME,
  PROMPT_FILES,
  loadPrompts,
  composeSystemPrompt,
  sha256,
} = require("../../src/main/prompts/registry");
const { AppServices } = require("../../src/main/app-services");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-prompts-"));
  tempDirs.push(dir);
  return dir;
}

function digest(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function promptDir(userData) {
  return path.join(userData, "prompts");
}

function readManifest(userData) {
  return JSON.parse(fs.readFileSync(path.join(promptDir(userData), "manifest.json"), "utf8"));
}

/** 造一个「内置新版」目录，用来模拟随包提示词升级 */
function shippedDir(version, overrides = {}) {
  const dir = tempDir();
  const shipped = path.join(__dirname, "../../src/main/prompts");
  for (const name of PROMPT_FILES) {
    const text = overrides[name] ?? fs.readFileSync(path.join(shipped, name), "utf8");
    fs.writeFileSync(path.join(dir, name), text, "utf8");
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ name: "lian-core", version }, null, 2), "utf8");
  return dir;
}

/** promptInfo 只依赖 userData 与缓存字段，直接用原型调，避免拉起整个 AppServices */
function promptInfoFor(userData) {
  const service = Object.create(AppServices.prototype);
  service.userData = userData;
  service._promptBundle = null;
  return service.promptInfo();
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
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
    expect(bundle.builtinVersion).toBe("1.0.0");
    expect(bundle.effectiveVersion).toBe("1.0.0");
    expect(bundle.conflict).toBe(false);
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

  it("never overwrites a user-edited file and keeps the builtin copy as upstream", () => {
    const userData = tempDir();
    loadPrompts({ userDataDir: userData });
    const personaPath = path.join(promptDir(userData), "persona.md");
    const builtinPersona = fs.readFileSync(personaPath, "utf8");
    const edited = "你是自定义的 Lian。\n";
    fs.writeFileSync(personaPath, edited, "utf8");

    const bundle = loadPrompts({ userDataDir: userData });
    expect(fs.readFileSync(personaPath, "utf8")).toBe(edited);
    const upstream = path.join(promptDir(userData), "persona.md.upstream-1.0.0");
    expect(fs.existsSync(upstream)).toBe(true);
    expect(fs.readFileSync(upstream, "utf8")).toBe(builtinPersona);
    expect(bundle.conflict).toBe(true);
    expect(bundle.files["persona.md"]).toMatchObject({ sha256: digest(edited), source: "user" });
    expect(bundle.files["behavior.md"].source).toBe("builtin");
    expect(bundle.effectiveVersion).toBe("1.0.0+local");
    expect(bundle.builtinVersion).toBe("1.0.0");
  });

  it("writes builtinVersion / effectiveVersion / files into the userData manifest", () => {
    const userData = tempDir();
    const bundle = loadPrompts({ userDataDir: userData });
    const manifest = readManifest(userData);
    expect(manifest.builtinVersion).toBe("1.0.0");
    expect(manifest.effectiveVersion).toBe("1.0.0");
    expect(manifest.conflict).toBe(false);
    expect(Object.keys(manifest.files).sort()).toEqual([...PROMPT_FILES].sort());
    for (const name of PROMPT_FILES) {
      const text = fs.readFileSync(path.join(promptDir(userData), name), "utf8");
      expect(manifest.files[name]).toMatchObject({ sha256: digest(text), source: "builtin" });
      expect(manifest.files[name].sha256).toBe(sha256(text));
      expect(bundle.files[name].sha256).toBe(digest(text));
    }
    expect(manifest.files["persona.md"].seededFrom).toBe("builtin");
  });

  it("is idempotent: reseeding an unchanged dir does not touch files or create upstream copies", () => {
    const userData = tempDir();
    loadPrompts({ userDataDir: userData });
    const personaPath = path.join(promptDir(userData), "persona.md");
    const before = fs.statSync(personaPath).mtimeMs;
    const manifestBefore = fs.readFileSync(path.join(promptDir(userData), "manifest.json"), "utf8");

    const second = loadPrompts({ userDataDir: userData });
    expect(second.conflict).toBe(false);
    expect(fs.statSync(personaPath).mtimeMs).toBe(before);
    expect(fs.readFileSync(path.join(promptDir(userData), "manifest.json"), "utf8")).toBe(manifestBefore);
    expect(fs.readdirSync(promptDir(userData)).filter((name) => name.includes(".upstream-"))).toEqual([]);
  });

  it("hands upgraded builtin content to an old userData via <name>.upstream-<version>", () => {
    const userData = tempDir();
    loadPrompts({ userDataDir: userData });
    const personaPath = path.join(promptDir(userData), "persona.md");
    fs.writeFileSync(personaPath, "用户自己改过的人格。\n", "utf8");

    const upgraded = shippedDir("1.1.0", { "persona.md": "新版内置人格。\n" });
    const bundle = loadPrompts({ userDataDir: userData, shippedDir: upgraded });

    expect(bundle.builtinVersion).toBe("1.1.0");
    expect(bundle.effectiveVersion).toBe("1.1.0+local");
    expect(bundle.conflict).toBe(true);
    // 用户编辑仍然是生效内容，新版只落在旁注副本里
    expect(bundle.persona).toBe("用户自己改过的人格。\n");
    expect(fs.readFileSync(path.join(promptDir(userData), "persona.md.upstream-1.1.0"), "utf8")).toBe("新版内置人格。\n");
    expect(bundle.files["persona.md"].source).toBe("user");
    expect(bundle.files["behavior.md"].source).toBe("builtin");
  });
});

describe("promptInfo", () => {
  it("returns versions, per-file sources and the conflict flag", () => {
    const userData = tempDir();
    loadPrompts({ userDataDir: userData });
    const clean = promptInfoFor(userData);
    expect(clean.conflict).toBe(false);
    expect(clean.builtinVersion).toBe("1.0.0");
    expect(clean.effectiveVersion).toBe("1.0.0");
    expect(Object.keys(clean.files).sort()).toEqual([...PROMPT_FILES].sort());

    fs.writeFileSync(path.join(promptDir(userData), "behavior.md"), "用户改过的行为约束。\n", "utf8");
    const conflicted = promptInfoFor(userData);
    expect(conflicted.conflict).toBe(true);
    expect(conflicted.files["behavior.md"].source).toBe("user");
    expect(conflicted.effectiveVersion).toBe("1.0.0+local");
    expect(conflicted.builtinVersion).toBe("1.0.0");
    expect(fs.existsSync(path.join(promptDir(userData), "behavior.md.upstream-1.0.0"))).toBe(true);
  });
  it("primePrompts warns about a conflict instead of failing startup", () => {
    const userData = tempDir();
    loadPrompts({ userDataDir: userData });
    fs.writeFileSync(path.join(promptDir(userData), "project-rules.md"), "用户自己的项目规则。\n", "utf8");
    const warnings = [];
    const service = Object.create(AppServices.prototype);
    service.userData = userData;
    service._promptBundle = null;
    service.logger = { warn: (message, payload) => warnings.push({ message, payload }), info: () => {} };

    const bundle = service.primePrompts();
    expect(bundle.conflict).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].payload).toMatchObject({ event: "prompts.conflict", builtinVersion: "1.0.0" });
    expect(warnings[0].payload.files).toEqual(["project-rules.md"]);
  });

  it("primePrompts never throws when seeding fails", () => {
    const service = Object.create(AppServices.prototype);
    service.userData = "";
    service._promptBundle = null;
    const warnings = [];
    service.logger = { warn: (message, payload) => warnings.push({ message, payload }), info: () => {} };

    expect(service.primePrompts()).toBeNull();
    expect(warnings[0].payload).toMatchObject({ event: "prompts.seed_failed" });
  });
});

describe("prompt hot reload", () => {
  function serviceFor(userData) {
    const service = Object.create(AppServices.prototype);
    service.userData = userData;
    service._promptBundle = null;
    service.logger = { warn: () => {}, info: () => {} };
    service.restartActiveSidecar = vi.fn(async () => {});
    return service;
  }

  it("reloadPrompts re-reads the bundle and restarts the active sidecar", async () => {
    const userData = tempDir();
    const service = serviceFor(userData);

    const first = await service.reloadPrompts();
    expect(service.restartActiveSidecar).toHaveBeenCalledTimes(1);
    expect(first.effectiveVersion).toBe("1.0.0");
    expect(first.conflict).toBe(false);

    // 用户改文件后不重启应用，靠 reload 让新内容生效并暴露冲突
    fs.writeFileSync(path.join(promptDir(userData), "persona.md"), "热更新后的人格。\n", "utf8");
    const second = await service.reloadPrompts();
    expect(service.restartActiveSidecar).toHaveBeenCalledTimes(2);
    expect(second.conflict).toBe(true);
    expect(second.files["persona.md"].source).toBe("user");
    expect(second.effectiveVersion).toBe("1.0.0+local");
  });
});
