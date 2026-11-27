const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AppError } = require("../lib/errors");

function containedPath(root, target) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    return resolved;
  }
  throw new AppError("PATH_OUTSIDE_ROOT", "路径越界", { status: 403 });
}

function assertNoSymlinks(root, target) {
  const base = path.resolve(root);
  const resolved = containedPath(base, target);
  const relative = path.relative(base, resolved);
  let current = base;
  const stat = fs.lstatSync(current);
  if (stat.isSymbolicLink()) {
    throw new AppError("PATH_SYMLINK_REJECTED", "不允许符号链接", { status: 403 });
  }
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new AppError("PATH_SYMLINK_REJECTED", "不允许符号链接", { status: 403 });
      }
    } catch (err) {
      if (err instanceof AppError || err.code !== "ENOENT") throw err;
      break;
    }
  }
  return resolved;
}

function prepareRoot(root) {
  const resolved = path.resolve(root);
  if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
    throw new AppError("PATH_SYMLINK_REJECTED", "根目录不允许是符号链接", { status: 403 });
  }
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

function writeTextAtomic(root, target, content) {
  const resolved = assertNoSymlinks(root, target);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  assertNoSymlinks(root, resolved);
  const temp = path.join(path.dirname(resolved), `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, content, { encoding: "utf8", flag: "wx" });
    fs.renameSync(temp, resolved);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return resolved;
}

module.exports = { containedPath, assertNoSymlinks, prepareRoot, writeTextAtomic };
