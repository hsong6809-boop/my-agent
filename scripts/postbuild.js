const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MANIFEST = "SHA256SUMS.txt";
const INTERNAL = /__uninstaller/i;
const NOT_DELIVERABLE = new Set(["builder-debug.yml"]);
const DELIVERABLE_EXTENSIONS = new Set([".exe", ".blockmap", ".yml"]);

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sha512base64 = (file) => crypto.createHash("sha512").update(fs.readFileSync(file)).digest("base64");

/** 顶层交付物白名单：不递归、不含内部件与调试清单 */
function deliverables(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name !== MANIFEST && !NOT_DELIVERABLE.has(name) && !INTERNAL.test(name))
    .filter((name) => DELIVERABLE_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort();
}

/**
 * latest.yml 的 url/path 在 sha512 之前出现，必须按「列表项」聚合解析，
 * 不能靠相邻的 sha512 行推断归属。
 */
function parseLatestYml(text) {
  const lines = text.split(/\r?\n/);
  const records = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const listUrl = /^(\s*-\s*url:\s*)(.+?)\s*$/.exec(line);
    const topPath = listUrl ? null : /^(\s*path:\s*)(.+?)\s*$/.exec(line);
    if (listUrl || topPath) {
      const match = listUrl ?? topPath;
      current = { name: match[2], lineIndex: i, prefix: match[1], sha512: null, size: null };
      records.push(current);
      continue;
    }
    if (!current) continue;
    const sha = /^\s*sha512:\s*(.+?)\s*$/.exec(line);
    if (sha) {
      current.sha512 = sha[1];
      continue;
    }
    const size = /^\s*size:\s*(\d+)\s*$/.exec(line);
    if (size) current.size = Number(size[1]);
  }
  return { lines, records };
}

/**
 * electron-builder 把带空格的制品名转成 URL 安全的连字符形式写进 latest.yml，
 * 磁盘上的制品却保留空格，更新源因此 404。这里按 sha512 找回真实文件名并改回。
 */
function normalizeLatestYml(root) {
  const file = path.join(root, "latest.yml");
  if (!fs.existsSync(file)) return { rewritten: [] };

  const candidates = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".exe" && !INTERNAL.test(entry.name))
    .map((entry) => entry.name);
  const bySha = new Map(candidates.map((name) => [sha512base64(path.join(root, name)), name]));

  const { lines, records } = parseLatestYml(fs.readFileSync(file, "utf8"));
  const rewritten = [];
  for (const record of records) {
    if (fs.existsSync(path.join(root, record.name))) continue;
    const real = record.sha512 ? bySha.get(record.sha512) : null;
    if (!real) continue;
    lines[record.lineIndex] = `${record.prefix}${real}`;
    rewritten.push(`${record.name} -> ${real}`);
  }
  if (rewritten.length) fs.writeFileSync(file, lines.join("\n"), "utf8");
  return { rewritten };
}

/** 严格校验 latest.yml 与磁盘制品自洽；返回错误列表，空数组即通过 */
function validateLatestYml(root) {
  const file = path.join(root, "latest.yml");
  if (!fs.existsSync(file)) return [];
  const { records } = parseLatestYml(fs.readFileSync(file, "utf8"));
  const errors = [];
  for (const record of records) {
    const target = path.join(root, record.name);
    if (!fs.existsSync(target)) {
      errors.push(`latest.yml 指向不存在的制品: ${record.name}`);
      continue;
    }
    if (record.sha512 && sha512base64(target) !== record.sha512) {
      errors.push(`${record.name} 的 sha512 与清单不一致`);
    }
    if (record.size != null && fs.statSync(target).size !== record.size) {
      errors.push(`${record.name} 的 size 与清单不一致`);
    }
  }
  // url 与 path 指向同一制品时，同一问题只报一次
  return [...new Set(errors)];
}

function writeManifest(root) {
  const names = deliverables(root);
  const lines = names.map((name) => `${sha256(path.join(root, name))}  ${name}`);
  fs.writeFileSync(path.join(root, MANIFEST), `${lines.join("\n")}\n`, "utf8");
  return names;
}

function main(argv = process.argv.slice(2), cwd = path.resolve(__dirname, "..")) {
  const version = require(path.join(cwd, "package.json")).version;
  const outName = argv[0] || path.join("release", version);
  const root = path.resolve(cwd, outName);
  if (!fs.existsSync(root)) {
    console.error(`output directory not found: ${outName}`);
    return 1;
  }

  const { rewritten } = normalizeLatestYml(root);
  if (rewritten.length) {
    console.log(`latest.yml 已按真实制品名修正 ${rewritten.length} 处`);
    for (const line of rewritten) console.log(`  ${line}`);
  }

  const errors = validateLatestYml(root);
  if (errors.length) {
    console.error("latest.yml 一致性校验失败：");
    for (const line of errors) console.error(`  - ${line}`);
    return 1;
  }

  const names = writeManifest(root);
  if (!names.some((name) => name.endsWith(".exe"))) {
    console.error(`no installer found in ${outName}`);
    return 1;
  }
  console.log(`wrote ${MANIFEST} for ${names.length} deliverable(s) in ${outName}`);
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { deliverables, parseLatestYml, normalizeLatestYml, validateLatestYml, writeManifest, main, sha256, sha512base64, MANIFEST };
