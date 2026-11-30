const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { AppError } = require("./lib/errors");
const { assertNoSymlinks } = require("./tools/safe-path");

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".worktrees",
  "dist",
  "release",
  "release-build",
  "release-tmp",
  "build",
  "android",
  ".next",
  ".cache",
]);

const TEXT_LIMIT_BYTES = 512 * 1024;
const SCAN_FILE_LIMIT = 5000;
const TOKEN_TTL_MS = 30 * 60 * 1000;

const TEXT_EXT = new Set([
  ".txt", ".log", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".env",
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".css", ".scss", ".html", ".xml",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs",
  ".php", ".sh", ".ps1", ".bat", ".sql", ".vue", ".svelte", ".graphql",
]);
const MARKDOWN_EXT = new Set([".md", ".markdown", ".mdx"]);
const CSV_EXT = new Set([".csv", ".tsv"]);
const SHEET_EXT = new Set([".xlsx", ".xls", ".xlsm", ".ods"]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]);

const PREVIEWABLE_EXT = new Set([
  ...TEXT_EXT,
  ...MARKDOWN_EXT,
  ...CSV_EXT,
  ...SHEET_EXT,
  ...IMAGE_EXT,
  ".pdf",
  ".docx",
]);

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

/** token -> { file, mime, expiresAt }，进程内有效，重启即失效 */
const previewTokens = new Map();

function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function kindOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  if (CSV_EXT.has(ext)) return "csv";
  if (SHEET_EXT.has(ext)) return "sheet";
  if (ext === ".docx") return "docx";
  if (ext === ".pdf") return "pdf";
  if (IMAGE_EXT.has(ext)) return "image";
  if (TEXT_EXT.has(ext)) return "text";
  return "unsupported";
}

function toPosix(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function resolveInside(root, relativePath) {
  if (typeof relativePath !== "string" || !relativePath.trim()) {
    throw new AppError("INVALID_SCHEMA", "文件路径不能为空", { status: 400 });
  }
  if (relativePath.includes("\0")) {
    throw new AppError("INVALID_SCHEMA", "文件路径不合法", { status: 400 });
  }
  return assertNoSymlinks(root, path.join(root, relativePath));
}

async function walk(root, maxDepth) {
  const found = [];
  const queue = [{ dir: root, depth: 0 }];
  let scanned = 0;

  while (queue.length > 0 && scanned < SCAN_FILE_LIMIT) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".env") continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || depth >= maxDepth) continue;
        queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (!PREVIEWABLE_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      scanned += 1;
      found.push(full);
      if (scanned >= SCAN_FILE_LIMIT) break;
    }
  }
  return found;
}

async function listRecentFiles(root, { limit = 12, maxDepth = 4 } = {}) {
  if (!root) return [];
  const files = await walk(root, maxDepth);
  const stats = await Promise.all(
    files.map(async (file) => {
      try {
        const stat = await fsp.stat(file);
        return {
          path: toPosix(root, file),
          name: path.basename(file),
          ext: path.extname(file).slice(1).toLowerCase(),
          size: stat.size,
          mtime: stat.mtimeMs,
        };
      } catch {
        return null;
      }
    }),
  );
  return stats
    .filter((item) => item !== null)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
}

function registerPreviewToken(root, relativePath) {
  const file = resolveInside(root, relativePath);
  const token = crypto.randomUUID();
  previewTokens.set(token, {
    file,
    mime: mimeOf(file),
    expiresAt: Date.now() + TOKEN_TTL_MS,
  });
  // 顺手清理过期 token，避免长会话里无限增长
  const now = Date.now();
  for (const [key, value] of previewTokens) {
    if (value.expiresAt <= now) previewTokens.delete(key);
  }
  return { token, url: `preview://doc/${token}` };
}

function resolvePreviewToken(token) {
  const entry = previewTokens.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    previewTokens.delete(token);
    return null;
  }
  // 命中即续期：PDF 查看器会在一个长开的面板里持续发 Range 请求
  entry.expiresAt = Date.now() + TOKEN_TTL_MS;
  return entry;
}

async function readText(file, maxBytes) {
  const stat = await fsp.stat(file);
  const handle = await fsp.open(file, "r");
  try {
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    return { text: buffer.toString("utf8"), size: stat.size, truncated: stat.size > maxBytes };
  } finally {
    await handle.close();
  }
}

async function readSheet(file) {
  const XLSX = require("xlsx");
  const workbook = XLSX.readFile(file, { cellDates: false, sheetRows: 2000 });
  const sheets = workbook.SheetNames.slice(0, 8).map((name) => {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[name], {
      header: 1,
      raw: false,
      defval: "",
      blankrows: false,
    });
    return {
      name,
      rows: rows.slice(0, 500).map((row) => row.map((cell) => String(cell ?? ""))),
    };
  });
  return { sheets, truncated: workbook.SheetNames.length > 8 };
}

async function readDocx(file) {
  const mammoth = require("mammoth");
  const result = await mammoth.convertToHtml({ path: file });
  return { html: result.value };
}

/**
 * 打开一个文件供右栏预览：文本类带内容，二进制类只给 preview:// URL。
 * 所有路径都先做越界与符号链接校验，失败直接抛 AppError。
 */
async function openFile(root, relativePath, { maxTextBytes = TEXT_LIMIT_BYTES, previewBase = "" } = {}) {
  const file = resolveInside(root, relativePath);
  const stat = await fsp.stat(file);
  if (!stat.isFile()) {
    throw new AppError("FILE_NOT_PREVIEWABLE", "目标不是文件", { status: 400 });
  }

  const kind = kindOf(file);
  if (kind === "unsupported") {
    throw new AppError("FILE_NOT_PREVIEWABLE", "该文件类型暂不支持预览", { status: 415 });
  }

  const base = {
    path: toPosix(root, file),
    name: path.basename(file),
    dir: toPosix(root, path.dirname(file)) === "." ? "" : toPosix(root, path.dirname(file)),
    kind,
    mime: mimeOf(file),
    size: stat.size,
    previewUrl: previewBase ? `${previewBase}/${registerPreviewToken(root, relativePath).token}` : null,
  };

  if (kind === "text" || kind === "markdown" || kind === "csv") {
    const { text, truncated } = await readText(file, maxTextBytes);
    return { ...base, text, truncated };
  }
  if (kind === "sheet") {
    const { sheets, truncated } = await readSheet(file);
    return { ...base, sheets, truncated };
  }
  if (kind === "docx") {
    const { html } = await readDocx(file);
    return { ...base, html };
  }
  return base;
}

/** 供 preview:// 协议使用的原始流读取，支持 Range */
async function openReadStream(file, rangeHeader) {
  const stat = await fsp.stat(file);
  const size = stat.size;
  const headers = {
    "Content-Type": mimeOf(file),
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };

  if (!rangeHeader) {
    return {
      status: 200,
      headers: { ...headers, "Content-Length": String(size) },
      stream: fs.createReadStream(file),
    };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim().split(",")[0].trim());
  if (!match) {
    return { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` }, stream: null };
  }
  // bytes=-N 表示末尾 N 字节，PDF 查看器会用到这个形式
  if (!match[1] && match[2]) {
    const suffix = Number(match[2]);
    const start = Math.max(0, size - suffix);
    const end = size - 1;
    if (suffix <= 0 || start > end) {
      return { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` }, stream: null };
    }
    return {
      status: 206,
      headers: {
        ...headers,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
      },
      stream: fs.createReadStream(file, { start, end }),
    };
  }
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
    return { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` }, stream: null };
  }
  return {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(end - start + 1),
      "Content-Range": `bytes ${start}-${end}/${size}`,
    },
    stream: fs.createReadStream(file, { start, end }),
  };
}

module.exports = {
  listRecentFiles,
  openFile,
  openReadStream,
  registerPreviewToken,
  resolvePreviewToken,
  resolveInsidePath: resolveInside,
  kindOf,
  mimeOf,
  PREVIEWABLE_EXT,
};
