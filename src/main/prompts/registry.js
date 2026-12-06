const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const LIAN_AGENT_NAME = "lian";
const PROMPT_FILES = Object.freeze(["persona.md", "behavior.md", "project-rules.md"]);
const SHIPPED_DIR = __dirname;

/** @param {string} value */
function sha16(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 16);
}

function readShippedManifest() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(SHIPPED_DIR, "manifest.json"), "utf8"));
    return { name: parsed.name ?? "lian-core", version: parsed.version ?? "0.0.0" };
  } catch {
    return { name: "lian-core", version: "0.0.0" };
  }
}

/** 把随包发布的提示词复制到 userData/prompts，已有文件不覆盖，保留用户编辑。 */
function ensurePromptDir(userDataDir) {
  if (typeof userDataDir !== "string" || !userDataDir) {
    throw new Error("loadPrompts 需要 userDataDir");
  }
  const dir = path.join(userDataDir, "prompts");
  fs.mkdirSync(dir, { recursive: true });
  for (const name of PROMPT_FILES) {
    const dest = path.join(dir, name);
    if (!fs.existsSync(dest)) fs.copyFileSync(path.join(SHIPPED_DIR, name), dest);
  }
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    const manifest = readShippedManifest();
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }
  return dir;
}

function readWithFallback(dir, name) {
  try {
    return fs.readFileSync(path.join(dir, name), "utf8");
  } catch {
    return fs.readFileSync(path.join(SHIPPED_DIR, name), "utf8");
  }
}

function readManifest(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return { name: parsed.name ?? "lian-core", version: parsed.version ?? "0.0.0" };
  } catch {
    return readShippedManifest();
  }
}

/**
 * @param {{ persona: string, behavior: string, projectRules: string }} parts
 */
function composeSystemPrompt({ persona, behavior, projectRules }) {
  return [
    String(persona ?? "").trim(),
    "",
    "---",
    "",
    String(behavior ?? "").trim(),
    "",
    "---",
    "",
    String(projectRules ?? "").trim(),
  ].join("\n").trim();
}

/**
 * 读取当前生效的提示词（userData 优先，缺文件回退到随包版本）。
 * @param {{ userDataDir: string }} options
 */
function loadPrompts({ userDataDir }) {
  const dir = ensurePromptDir(userDataDir);
  const manifest = readManifest(dir);
  const persona = readWithFallback(dir, "persona.md");
  const behavior = readWithFallback(dir, "behavior.md");
  const projectRules = readWithFallback(dir, "project-rules.md");
  const system = composeSystemPrompt({ persona, behavior, projectRules });
  return {
    name: manifest.name,
    version: manifest.version,
    dir,
    persona,
    behavior,
    projectRules,
    projectRulesPath: path.join(dir, "project-rules.md"),
    hashes: {
      persona: sha16(persona),
      behavior: sha16(behavior),
      projectRules: sha16(projectRules),
      system: sha16(system),
    },
    system,
    agentConfig: Object.freeze({
      description: "Lian（链）默认主 agent：本地优先、可控、可审计。",
      mode: "primary",
      prompt: system,
    }),
  };
}

module.exports = {
  LIAN_AGENT_NAME,
  PROMPT_FILES,
  loadPrompts,
  composeSystemPrompt,
  sha16,
};
