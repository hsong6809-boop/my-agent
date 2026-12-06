const fs = require("fs");
const path = require("path");
const { AppError } = require("./lib/errors");

const AGENTS_FILENAME = "AGENTS.md";
const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 64 * 1024;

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

function previewProjectAgents(projectPath) {
  const root = assertProjectDir(projectPath);
  const facts = detectFacts(root);
  const target = path.join(root, AGENTS_FILENAME);
  return {
    path: target,
    filename: AGENTS_FILENAME,
    exists: facts.hasAgents,
    current: facts.hasAgents ? readText(target) : null,
    draft: buildDraft(facts),
    facts,
  };
}

function writeProjectAgents(projectPath, content, { confirm = false } = {}) {
  if (confirm !== true) {
    throw new AppError("AGENTS_WRITE_NOT_CONFIRMED", "写入 AGENTS.md 需要明确确认", { status: 409 });
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new AppError("AGENTS_CONTENT_INVALID", "AGENTS.md 内容不能为空", { status: 400 });
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WRITE_BYTES) {
    throw new AppError("AGENTS_CONTENT_TOO_LARGE", "AGENTS.md 内容过大", { status: 413, details: { limit: MAX_WRITE_BYTES } });
  }
  const root = assertProjectDir(projectPath);
  const target = path.join(root, AGENTS_FILENAME);
  if (!path.resolve(target).startsWith(`${root}${path.sep}`)) {
    throw new AppError("AGENTS_PATH_BLOCKED", "AGENTS.md 路径非法", { status: 403 });
  }
  let backup = null;
  if (fs.existsSync(target)) {
    backup = `${target}.bak`;
    try {
      fs.copyFileSync(target, backup);
    } catch {
      backup = null;
    }
  }
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, content.endsWith("\n") ? content : `${content}\n`, "utf8");
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return { path: target, written: true, bytes, backup };
}

module.exports = {
  AGENTS_FILENAME,
  previewProjectAgents,
  writeProjectAgents,
  detectFacts,
  buildDraft,
};
