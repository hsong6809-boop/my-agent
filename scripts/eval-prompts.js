const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadPrompts } = require("../src/main/prompts/registry");
const {
  extractTextParts,
  formatMemories,
  mergeSystem,
  MAX_SYSTEM_CHARS,
} = require("../src/main/runtime/context-injection");
const { ProfileStore } = require("../src/main/profile/store");
const { previewProjectAgents, writeProjectAgents } = require("../src/main/project-agents");

const checks = [];
const tempDirs = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error: String(error?.message ?? error) });
  }
}

function makeProjectFixture() {
  const dir = tempDir("lian-eval-project-");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "demo-app",
      scripts: { dev: "vite", build: "vite build", test: "vitest", lint: "eslint .", typecheck: "tsc" },
      dependencies: { react: "^19.0.0" },
      devDependencies: { typescript: "^5.0.0" },
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}\n", "utf8");
  fs.mkdirSync(path.join(dir, "src"));
  return dir;
}

function run() {
  const userData = tempDir("lian-eval-prompts-");

  check("prompts load with version and identity", () => {
    const bundle = loadPrompts({ userDataDir: userData });
    assert(bundle.name === "lian-core", "name 应为 lian-core");
    assert(bundle.version, "缺少版本号");
    assert(bundle.system.includes("你是 Lian"), "system 缺少 Lian 身份");
    assert(!bundle.system.includes("You are opencode"), "system 仍包含 opencode 身份");
    assert(bundle.agentConfig.mode === "primary", "agent mode 应为 primary");
    assert(bundle.agentConfig.prompt === bundle.system, "agent prompt 应等于 system");
  });

  check("behavior and project rules sections exist", () => {
    const bundle = loadPrompts({ userDataDir: userData });
    for (const marker of ["先理解，再动手", "记忆", "委派与编排", "自主任务", "不确定和失败"]) {
      assert(bundle.behavior.includes(marker), `behavior 缺少段落：${marker}`);
    }
    assert(bundle.projectRules.includes("不要提交密钥"), "project rules 缺少安全约定");
    assert(fs.existsSync(bundle.projectRulesPath), "project rules 文件不存在");
  });

  check("prompt hashes are stable and user edits are preserved", () => {
    const first = loadPrompts({ userDataDir: userData });
    const second = loadPrompts({ userDataDir: userData });
    assert(second.hashes.system === first.hashes.system, "system hash 不稳定");
    const personaPath = path.join(userData, "prompts", "persona.md");
    fs.writeFileSync(personaPath, "你是自定义链。\n", "utf8");
    const edited = loadPrompts({ userDataDir: userData });
    assert(edited.system.includes("你是自定义链。"), "用户编辑未被加载");
    assert(edited.hashes.persona !== first.hashes.persona, "用户编辑后 hash 未变化");
  });

  check("memory injection formats and bounds output", () => {
    const parts = extractTextParts([
      { type: "text", text: "你好" },
      { type: "file", url: "x" },
      { type: "text", text: "世界" },
    ]);
    assert(parts === "你好\n世界", "文本抽取不正确");
    const results = Array.from({ length: 7 }, (_, index) => ({
      memory: { scope: "project", type: "fact", content: `记忆${index}` },
    }));
    const block = formatMemories(results, { limit: 5 });
    assert(block.includes("相关长期记忆"), "缺少记忆标题");
    assert((block.match(/记忆\d/g) ?? []).length === 5, "topK 限制未生效");
    const merged = mergeSystem("base", block);
    assert(merged.startsWith("base\n\n"), "system 合并顺序错误");
    const bounded = mergeSystem("x".repeat(MAX_SYSTEM_CHARS - 10), "y".repeat(100));
    assert(bounded.length <= MAX_SYSTEM_CHARS, "system 未被限制在 10000 字符内");
  });

  check("profile seeds environment and accumulates updates", () => {
    const profile = new ProfileStore(path.join(userData, "profile.json"));
    const seeded = profile.read();
    assert(seeded.language, "语言未自动填充");
    assert(seeded.tone, "语气未自动填充");
    assert(profile.summary().includes("用户画像"), "摘要缺少标题");
    profile.update({ preferredName: "阿链", conventions: ["用中文回答"] });
    const summary = profile.summary();
    assert(summary.includes("阿链"), "画像更新未生效");
    assert(summary.includes("用中文回答"), "约定未进摘要");
    assert(!summary.includes(os.homedir()), "摘要不应包含本机路径");
  });

  check("project AGENTS.md preview and confirmed write", () => {
    const project = makeProjectFixture();
    const preview = previewProjectAgents(project);
    assert(preview.draft.includes("demo-app"), "草稿缺少项目名");
    assert(preview.draft.includes("npm run dev"), "草稿缺少常用命令");
    assert(preview.draft.includes("React"), "草稿缺少框架识别");
    assert(preview.exists === false, "初始不应存在 AGENTS.md");
    let rejected = false;
    try {
      writeProjectAgents(project, preview.draft, { confirm: false });
    } catch {
      rejected = true;
    }
    assert(rejected, "未确认时不应写入");
    const written = writeProjectAgents(project, preview.draft, { confirm: true });
    assert(written.written && fs.existsSync(path.join(project, "AGENTS.md")), "确认后未写入");
    const second = writeProjectAgents(project, `${preview.draft}\n<!-- update -->\n`, { confirm: true });
    assert(second.backup && fs.existsSync(second.backup), "覆盖时未生成备份");
  });
}

run();
for (const dir of tempDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

const failed = checks.filter((item) => !item.ok);
const report = {
  ok: failed.length === 0,
  total: checks.length,
  failed: failed.length,
  checks,
};
console.log(JSON.stringify(report, null, 2));
process.exit(failed.length ? 1 : 0);
