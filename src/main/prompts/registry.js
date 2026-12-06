const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const LIAN_AGENT_NAME = "lian";
const PROMPT_FILES = Object.freeze(["persona.md", "behavior.md", "project-rules.md"]);
const SHIPPED_DIR = __dirname;
/** 用户改过的文件与内置版本不一致时，内置版的旁注副本后缀前缀 */
const UPSTREAM_SUFFIX = ".upstream-";
/** 有用户编辑时生效版本的标记后缀 */
const LOCAL_VERSION_SUFFIX = "+local";

/** @param {string} value */
function sha16(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 16);
}

/** @param {string} value */
function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readShippedManifest(shippedDir = SHIPPED_DIR) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(shippedDir, "manifest.json"), "utf8"));
    return { name: parsed.name ?? "lian-core", version: parsed.version ?? "0.0.0" };
  } catch {
    return { name: "lian-core", version: "0.0.0" };
  }
}

function readShippedFile(shippedDir, name) {
  const text = fs.readFileSync(path.join(shippedDir, name), "utf8");
  return { text, sha256: sha256(text) };
}

/** 内置新版在用户编辑场景下的旁注文件名：<name>.upstream-<version> */
function upstreamFileName(name, version) {
  return `${name}${UPSTREAM_SUFFIX}${version}`;
}

/** 上一次落盘的 manifest，用于保持字段（如 seededFrom）稳定。 */
function readManifestFiles(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return parsed && typeof parsed.files === "object" && parsed.files ? parsed.files : {};
  } catch {
    return {};
  }
}

/** manifest 只在内容变化时落盘，避免每次读取都刷新 mtime。 */
function writeManifest(dir, manifest) {
  const file = path.join(dir, "manifest.json");
  const next = { ...manifest, updatedAt: new Date().toISOString() };
  const existing = readFileOrNull(file);
  if (existing) {
    try {
      const previous = JSON.parse(existing);
      if (JSON.stringify({ ...previous, updatedAt: undefined }) === JSON.stringify({ ...next, updatedAt: undefined })) {
        return previous;
      }
    } catch {}
  }
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

/**
 * 按内容哈希把随包提示词播种到 dir：
 * - 目标文件不存在 → 写入内置版，`seededFrom: "builtin"`。
 * - 存在且 sha256 与内置一致 → 不动作。
 * - 存在、哈希不同，但内容仍等于「上次播种的内置版」（用户没动过）→ 滚动更新到新内置版。
 * - 存在、哈希不同，且确实是用户编辑 → 不覆盖，内置版写到 `<name>.upstream-<version>`，manifest 记 `conflict: true`。
 *
 * 每个条目记录两个哈希：
 * - `sha256`：磁盘当前内容的哈希；
 * - `builtinSha256`：上次播种时内置版的哈希。
 * 后者用于区分「旧的未改动内置版」和「用户真编辑」，否则发版后提示词更新送不到已有用户。
 * @param {string} dir
 * @param {{ shippedDir?: string }} [options]
 */
function seedPrompts(dir, { shippedDir = SHIPPED_DIR } = {}) {
  const shipped = readShippedManifest(shippedDir);
  const previousFiles = readManifestFiles(dir);
  /** @type {Record<string, { sha256: string, builtinSha256?: string, source: "builtin" | "user", seededFrom?: "builtin" }>} */
  const files = {};
  let conflict = false;
  for (const name of PROMPT_FILES) {
    let builtin;
    try {
      builtin = readShippedFile(shippedDir, name);
    } catch {
      continue;
    }
    const dest = path.join(dir, name);
    const current = readFileOrNull(dest);
    if (current === null) {
      fs.writeFileSync(dest, builtin.text, "utf8");
      files[name] = { sha256: builtin.sha256, builtinSha256: builtin.sha256, source: "builtin", seededFrom: "builtin" };
      continue;
    }
    const currentSha = sha256(current);
    if (currentSha === builtin.sha256) {
      /** @type {{ sha256: string, builtinSha256: string, source: "builtin" | "user", seededFrom?: "builtin" }} */
      const entry = { sha256: currentSha, builtinSha256: builtin.sha256, source: "builtin" };
      // 播种标记沿用上一次的结果，避免每次读取都改写 manifest
      if (previousFiles[name]?.seededFrom === "builtin") entry.seededFrom = "builtin";
      files[name] = entry;
      continue;
    }
    const previous = previousFiles[name];
    // 磁盘内容仍等于上次播种的内置版 → 用户没动过，可以安全滚动更新。
    // 兼容没有 builtinSha256 字段的旧 manifest：上次已记为 builtin 且内容未变。
    const untouchedBuiltin = Boolean(previous)
      && (previous.builtinSha256 === currentSha || (previous.source === "builtin" && previous.sha256 === currentSha));
    if (untouchedBuiltin) {
      fs.writeFileSync(dest, builtin.text, "utf8");
      files[name] = { sha256: builtin.sha256, builtinSha256: builtin.sha256, source: "builtin", seededFrom: "builtin" };
      continue;
    }
    // 真实用户编辑优先：原文件保持不动，内置新版另存副本供对照
    files[name] = { sha256: currentSha, builtinSha256: builtin.sha256, source: "user" };
    conflict = true;
    const upstreamPath = path.join(dir, upstreamFileName(name, shipped.version));
    if (readFileOrNull(upstreamPath) !== builtin.text) fs.writeFileSync(upstreamPath, builtin.text, "utf8");
  }
  const effectiveVersion = conflict ? `${shipped.version}${LOCAL_VERSION_SUFFIX}` : shipped.version;
  return writeManifest(dir, {
    name: shipped.name,
    // version 保留为「当前生效版本」，兼容早期只读 version 的调用方
    version: effectiveVersion,
    builtinVersion: shipped.version,
    effectiveVersion,
    conflict,
    files,
  });
}

/**
 * 把随包发布的提示词播种到 userData/prompts，并返回目录与 manifest。
 * @param {string} userDataDir
 * @param {{ shippedDir?: string }} [options]
 */
function ensurePromptDir(userDataDir, options = {}) {
  if (typeof userDataDir !== "string" || !userDataDir) {
    throw new Error("loadPrompts 需要 userDataDir");
  }
  const dir = path.join(userDataDir, "prompts");
  fs.mkdirSync(dir, { recursive: true });
  return { dir, manifest: seedPrompts(dir, options) };
}

function readWithFallback(dir, name, shippedDir) {
  return readFileOrNull(path.join(dir, name)) ?? readShippedFile(shippedDir, name).text;
}

/**
 * 主 Agent 的 system prompt 只拼人格与工作方式。
 * 项目规则不在这里：它通过 opencode 的 `instructions`（projectRulesPath）注入，
 * 避免同一份 project-rules.md 既进 system 又进 instructions 的重复注入。
 * @param {{ persona: string, behavior: string }} parts
 */
function composeSystemPrompt({ persona, behavior }) {
  return [
    String(persona ?? "").trim(),
    "",
    "---",
    "",
    String(behavior ?? "").trim(),
  ].join("\n").trim();
}

/**
 * 读取当前生效的提示词（userData 优先，缺文件回退到随包版本）。
 * 每次调用都会按哈希重新播种，因此内置版本升级后无需重启即可读到新版与冲突标记。
 * @param {{ userDataDir: string, shippedDir?: string }} options
 */
function loadPrompts({ userDataDir, shippedDir = SHIPPED_DIR }) {
  const { dir, manifest } = ensurePromptDir(userDataDir, { shippedDir });
  const persona = readWithFallback(dir, "persona.md", shippedDir);
  const behavior = readWithFallback(dir, "behavior.md", shippedDir);
  const projectRules = readWithFallback(dir, "project-rules.md", shippedDir);
  const system = composeSystemPrompt({ persona, behavior });
  return {
    name: manifest.name,
    version: manifest.effectiveVersion,
    builtinVersion: manifest.builtinVersion,
    effectiveVersion: manifest.effectiveVersion,
    files: manifest.files,
    conflict: manifest.conflict === true,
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
  sha256,
};
