const path = require("path");

function resolveAppAssetPath(distDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const root = path.resolve(distDir);
  const relative = decoded.replace(/^[/\\]+/, "").replace(/[\\/]+/g, path.sep);
  const target = path.resolve(root, relative || "index.html");
  const fromRoot = path.relative(root, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) return null;
  return target;
}

module.exports = { resolveAppAssetPath };
