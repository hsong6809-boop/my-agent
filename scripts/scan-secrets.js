const fs = require("fs");
const path = require("path");

const ROOTS = ["."];
const SKIP = new Set([
  ".git", ".worktrees", ".playwright-mcp", ".mimocode", ".zcode", ".agents",
  "node_modules", "dist", "coverage", "test-results", "playwright-report",
  "release", "release-build", "release-current", "release-staging", "release-tmp", "release-1.1.0",
  ".gradle", "build", "target",
]);
const BINARY = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|exe|dll|node|apk|jar|zip|7z|mp4|mov)$/i;
const PATTERNS = [
  ["private-key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["openai-key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
  ["bearer-token", /\bBearer\s+[A-Za-z0-9._~+/-]{32,}/i],
];

function files(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(full));
    else if (entry.isFile() && !BINARY.test(entry.name)) out.push(full);
  }
  return out;
}

const findings = [];
for (const root of ROOTS) {
  if (!fs.existsSync(root)) continue;
  for (const file of files(root)) {
    const text = fs.readFileSync(file, "utf8");
    for (const [type, pattern] of PATTERNS) {
      if (pattern.test(text)) findings.push({ file: path.relative(process.cwd(), file), type });
    }
  }
}
if (findings.length) {
  console.error(JSON.stringify({ ok: false, findings }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, scanned: ROOTS.filter((root) => fs.existsSync(root)) }));
