const fs = require("fs");
const path = require("path");
const { AppError } = require("./lib/errors");

const AGENTS_FILENAME = "AGENTS.md";
const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 64 * 1024;

// 自动区块：只有这段里的内容会被重新生成，区块外是用户手写内容
const AUTO_BLOCK_START = "<!-- lian:auto -->";
const AUTO_BLOCK_END = "<!-- /lian:auto -->";

const DIFF_MAX_LINES = 400;
const DIFF_MAX_CELLS = 1_500_000;
const BACKUP_KEEP = 5;
const WRITE_MODES = ["merge", "replace"];

const PACKAGE_MANAGERS = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

const FRAMEWORK_NAMES = {
  react: "React",
  vue: "Vue",
  svelte: "Svelte",
  next: "Next.js",
  nuxt: "Nuxt",
  electron: "Electron",
  express: "Express",
  fastify: "Fastify",
  koa: "Koa",
  vite: "Vite",
  vitest: "Vitest",
  jest: "Jest",
  typescript: "TypeScript",
  tailwindcss: "Tailwind CSS",
};

function readText(file, limit = MAX_READ_BYTES) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > limit) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function assertProjectDir(projectPath) {
  if (typeof projectPath !== "string" || !projectPath) {
    throw new AppError("PROJECT_PATH_REQUIRED", "缺少项目路径", { status: 400 });
  }
  const resolved = path.resolve(projectPath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new AppError("PROJECT_PATH_MISSING", `项目目录不存在：${resolved}`, { status: 404 });
  }
  if (!stat.isDirectory()) throw new AppError("PROJECT_PATH_INVALID", "项目路径不是目录", { status: 400 });
  return resolved;
}

// ---------------------------------------------------------------- 路径安全

function isInsideProjectRoot(root, target) {
  const rel = path.relative(root, target);
  if (!rel) return false;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

function assertInsideProjectRoot(root, target) {
  if (!isInsideProjectRoot(root, target)) {
    throw new AppError("AGENTS_PATH_BLOCKED", "AGENTS.md 路径越出项目根目录", {
      status: 403,
      details: { root, target },
    });
  }
}

function assertNoSymlinkTarget(target) {
  let stat = null;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new AppError("PROJECT_AGENTS_SYMLINK", `拒绝通过符号链接读写 ${AGENTS_FILENAME}`, {
      status: 403,
      details: { target },
    });
  }
}

/**
 * 解析并校验 AGENTS.md 目标路径：必须留在项目根内，且本身不是符号链接。
 * @param {string} root 已解析的项目根目录
 * @param {string} [filename] 默认 AGENTS.md，测试可传越界路径
 */
function resolveProjectAgentsTarget(root, filename = AGENTS_FILENAME) {
  const target = path.resolve(root, filename);
  assertInsideProjectRoot(root, target);
  assertNoSymlinkTarget(target);
  // 目标已存在时再用真实路径复核一次：父目录被换成链接也能挡住
  let real = null;
  try {
    real = fs.realpathSync(target);
  } catch {
    real = null;
  }
  if (real) assertInsideProjectRoot(fs.realpathSync(root), real);
  return target;
}

// ---------------------------------------------------------------- 合并

function buildAutoBlock(content) {
  const body = String(content ?? "").replace(/\r\n/g, "\n").trim();
  return `${AUTO_BLOCK_START}\n${body}\n${AUTO_BLOCK_END}`;
}

/**
 * 把 draft 合进 current：自动区块内替换，区块外（用户手写）原样保留。
 * current 为空 → 直接返回 draft；current 无自动区块 → 追加新区块。
 */
function mergeProjectAgents(current, draft) {
  const draftText = typeof draft === "string" ? draft : "";
  if (typeof current !== "string" || !current.trim()) return draftText;

  const block = buildAutoBlock(draftText);
  const start = current.indexOf(AUTO_BLOCK_START);
  const end = start < 0 ? -1 : current.indexOf(AUTO_BLOCK_END, start + AUTO_BLOCK_START.length);

  if (start < 0 || end < 0) {
    // 没有完整区块（或区块残缺）→ 原文一字不动，新区块追加到末尾
    const separator = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    return `${current}${separator}${block}\n`;
  }

  const before = current.slice(0, start);
  const after = current.slice(end + AUTO_BLOCK_END.length);
  return `${before}${block}${after}`;
}

// ---------------------------------------------------------------- 差异

function splitLines(text) {
  if (typeof text !== "string" || !text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lcsOperations(a, b) {
  const ops = [];
  if (!a.length) return b.map((line) => `+${line}`);
  if (!b.length) return a.map((line) => `-${line}`);
  if (a.length * b.length > DIFF_MAX_CELLS) {
    // 超长文件退化为整段替换，避免 O(n*m) 内存爆掉
    return [...a.map((line) => `-${line}`), ...b.map((line) => `+${line}`)];
  }

  const width = b.length + 1;
  const table = new Int32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push(` ${a[i]}`);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push(`-${a[i]}`);
      i += 1;
    } else {
      ops.push(`+${b[j]}`);
      j += 1;
    }
  }
  while (i < a.length) ops.push(`-${a[i++]}`);
  while (j < b.length) ops.push(`+${b[j++]}`);
  return ops;
}

/** unified 文本：逐行 + / - / 空格 前缀，最多 400 行，超出追加截断提示行。 */
function buildProjectAgentsDiff(current, draft) {
  const a = splitLines(current);
  const b = splitLines(draft);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let tail = 0;
  while (
    tail < a.length - prefix
    && tail < b.length - prefix
    && a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }

  const ops = [
    ...a.slice(0, prefix).map((line) => ` ${line}`),
    ...lcsOperations(a.slice(prefix, a.length - tail), b.slice(prefix, b.length - tail)),
    ...a.slice(a.length - tail).map((line) => ` ${line}`),
  ];

  if (ops.length <= DIFF_MAX_LINES) return ops.join("\n");
  const kept = ops.slice(0, DIFF_MAX_LINES - 1);
  kept.push(`… 差异过长，已截断（共 ${ops.length} 行，仅显示前 ${kept.length} 行）`);
  return kept.join("\n");
}

// ---------------------------------------------------------------- 备份

function backupStamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseBackupName(name, prefix) {
  const match = /^(\d{8}-\d{6})(?:-(\d+))?$/.exec(name.slice(prefix.length));
  if (!match) return null;
  return { stamp: match[1], seq: match[2] ? Number(match[2]) : 1 };
}

// 同一秒内多次写入要靠序号区分；裁掉旧备份后序号不能回退，否则会复用旧文件名覆盖别人
const backupSequenceByStamp = new Map();

function nextBackupPath(target, date = new Date()) {
  const stamp = backupStamp(date);
  const key = `${target}|${stamp}`;
  const base = `${target}.bak-${stamp}`;
  let seq = (backupSequenceByStamp.get(key) ?? 0) + 1;
  let candidate = seq === 1 ? base : `${base}-${seq}`;
  while (fs.existsSync(candidate)) {
    seq += 1;
    candidate = `${base}-${seq}`;
  }
  backupSequenceByStamp.set(key, seq);
  return candidate;
}

function pruneAgentsBackups(target, keep = BACKUP_KEEP) {
  const dir = path.dirname(target);
  const prefix = `${path.basename(target)}.bak-`;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const backups = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => ({ name, key: parseBackupName(name, prefix) }))
    .filter((entry) => entry.key)
    .sort((left, right) => (
      right.key.stamp.localeCompare(left.key.stamp) || right.key.seq - left.key.seq
    ));
  const removed = [];
  for (const entry of backups.slice(keep)) {
    try {
      fs.unlinkSync(path.join(dir, entry.name));
      removed.push(entry.name);
    } catch {
      // 删不掉就留着，不影响本次写入
    }
  }
  return removed;
}

// ---------------------------------------------------------------- 项目事实与草稿

function detectPackageManager(projectPath) {
  for (const [file, manager] of PACKAGE_MANAGERS) {
    if (fs.existsSync(path.join(projectPath, file))) return manager;
  }
  return "npm";
}

function readPackage(projectPath) {
  const raw = readText(path.join(projectPath, "package.json"));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function listTopDirs(projectPath) {
  try {
    return fs.readdirSync(projectPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
      .slice(0, 12)
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function hasFile(projectPath, names) {
  return names.some((name) => fs.existsSync(path.join(projectPath, name)));
}

function detectFacts(projectPath) {
  const pkg = readPackage(projectPath);
  const dependencies = pkg ? { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) } : {};
  const frameworks = [...new Set(
    Object.keys(dependencies).map((name) => FRAMEWORK_NAMES[name]).filter(Boolean),
  )];
  const languages = [];
  if (hasFile(projectPath, ["tsconfig.json"]) || dependencies.typescript) languages.push("TypeScript");
  else if (pkg) languages.push("JavaScript");
  if (hasFile(projectPath, ["Cargo.toml"])) languages.push("Rust");
  if (hasFile(projectPath, ["go.mod"])) languages.push("Go");
  if (hasFile(projectPath, ["pyproject.toml", "requirements.txt"])) languages.push("Python");
  return {
    name: pkg?.name || path.basename(projectPath),
    packageManager: detectPackageManager(projectPath),
    scripts: pkg?.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts).slice(0, 16) : [],
    languages: [...new Set(languages)],
    frameworks,
    topDirs: listTopDirs(projectPath),
    hasAgents: fs.existsSync(path.join(projectPath, AGENTS_FILENAME)),
    hasReadme: hasFile(projectPath, ["README.md", "README.MD", "readme.md"]),
  };
}

function runPrefix(manager) {
  if (manager === "pnpm") return "pnpm";
  if (manager === "yarn") return "yarn";
  if (manager === "bun") return "bun run";
  return "npm run";
}

function buildDraft(facts) {
  const lines = [
    "# AGENTS.md",
    "",
    "> 本文件由 Lian code 生成，用来告诉 agent 本项目的约定。可以直接修改。",
    "",
    "## 项目概览",
    "",
    `- 名称：${facts.name}`,
  ];
  if (facts.languages.length) lines.push(`- 技术栈：${facts.languages.join("、")}`);
  if (facts.frameworks.length) lines.push(`- 框架/工具：${facts.frameworks.join("、")}`);
  if (facts.topDirs.length) lines.push(`- 主要目录：${facts.topDirs.join("、")}`);
  lines.push("");

  if (facts.scripts.length) {
    lines.push("## 常用命令", "");
    const run = runPrefix(facts.packageManager);
    for (const script of facts.scripts) lines.push(`- \`${run} ${script}\``);
    lines.push("");
  }

  lines.push(
    "## 约定",
    "",
    "- 改代码前先读相关文件和现有实现，跟随项目已有的风格、库和模式。",
    "- 不要擅自引入新的依赖或框架；需要时先说明理由。",
    "- 不要提交密钥、凭证或 `.env` 内容。",
    "- 不要主动执行 `git commit` / `git push`，除非明确要求。",
  );
  if (facts.scripts.includes("lint")) lines.push("- 提交前运行 lint。");
  if (facts.scripts.includes("typecheck")) lines.push("- 改动后运行类型检查。");
  if (facts.scripts.includes("test")) lines.push("- 改动后运行测试。");
  lines.push("", "## 测试与验证", "", "- 优先使用项目已有的测试命令；不确定时先问。", "");
  return lines.join("\n");
}

// ---------------------------------------------------------------- 对外接口

function previewProjectAgents(projectPath) {
  const root = assertProjectDir(projectPath);
  const facts = detectFacts(root);
  const target = resolveProjectAgentsTarget(root);
  const exists = facts.hasAgents;
  const current = exists ? readText(target) : null;
  const draft = buildDraft(facts);
  // diff 展示的是「默认合并动作真正会写下的内容」和当前文件的差异
  const merged = mergeProjectAgents(current, draft);
  return {
    path: target,
    filename: AGENTS_FILENAME,
    exists,
    current,
    draft,
    merged,
    diff: buildProjectAgentsDiff(current, merged),
    facts,
  };
}

/**
 * @param {string | { content?: string, mode?: string }} input
 * @param {{ confirm?: boolean, mode?: string }} [options]
 */
function resolveWriteInput(input, options = {}) {
  const settings = options && typeof options === "object" ? options : {};
  let content = input;
  let mode = settings.mode;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    content = input.content;
    if (input.mode !== undefined) mode = input.mode;
  }
  return { content, mode: mode === undefined ? "merge" : mode, confirm: settings.confirm };
}

/**
 * @param {string} projectPath
 * @param {string | { content?: string, mode?: string }} input
 * @param {{ confirm?: boolean, mode?: string }} [options]
 */
function writeProjectAgents(projectPath, input, options = {}) {
  const { content, mode, confirm } = resolveWriteInput(input, options);
  if (confirm !== true) {
    throw new AppError("AGENTS_WRITE_NOT_CONFIRMED", "写入 AGENTS.md 需要明确确认", { status: 409 });
  }
  if (!WRITE_MODES.includes(mode)) {
    throw new AppError("AGENTS_MODE_INVALID", "写入模式只能是 merge 或 replace", {
      status: 400,
      details: { allowed: WRITE_MODES },
    });
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new AppError("AGENTS_CONTENT_INVALID", "AGENTS.md 内容不能为空", { status: 400 });
  }
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
    throw new AppError("AGENTS_CONTENT_TOO_LARGE", "AGENTS.md 内容过大", {
      status: 413,
      details: { limit: MAX_WRITE_BYTES },
    });
  }

  const root = assertProjectDir(projectPath);
  const target = resolveProjectAgentsTarget(root);
  const existed = fs.existsSync(target);
  const current = existed ? readText(target) : null;
  if (mode === "merge" && existed && current === null) {
    // 读不出原文就不敢合并，否则会把用户手写内容整段丢掉
    throw new AppError("AGENTS_READ_FAILED", "现有 AGENTS.md 无法读取（不是普通文件或超过大小上限），请改用覆盖写入", {
      status: 409,
      details: { path: target, limit: MAX_READ_BYTES },
    });
  }

  const payload = mode === "merge" ? mergeProjectAgents(current, content) : content;
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > MAX_WRITE_BYTES) {
    throw new AppError("AGENTS_CONTENT_TOO_LARGE", "AGENTS.md 内容过大", {
      status: 413,
      details: { limit: MAX_WRITE_BYTES, actual: bytes },
    });
  }

  let backup = null;
  if (existed) {
    backup = nextBackupPath(target);
    try {
      fs.copyFileSync(target, backup);
      pruneAgentsBackups(target);
    } catch {
      backup = null;
    }
  }

  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, payload.endsWith("\n") ? payload : `${payload}\n`, "utf8");
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return { path: target, written: true, bytes, backup, mode, created: !existed };
}

module.exports = {
  AGENTS_FILENAME,
  AUTO_BLOCK_START,
  AUTO_BLOCK_END,
  BACKUP_KEEP,
  DIFF_MAX_LINES,
  previewProjectAgents,
  writeProjectAgents,
  mergeProjectAgents,
  buildProjectAgentsDiff,
  resolveProjectAgentsTarget,
  isInsideProjectRoot,
  pruneAgentsBackups,
  detectFacts,
  buildDraft,
};
