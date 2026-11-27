const fs = require("fs");
const path = require("path");

const ROOTS = ["src", "scripts", "docs", ".github"];
const SKIP = new Set(["node_modules", "dist", "release", "release-tmp", ".git"]);
const PATTERNS = [
  ["private-key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["openai-key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["bearer-token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/i],
];

function files(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(full));
    else if (entry.isFile() && !/\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|exe|dll|node)$/i.test(entry.name)) out.push(full);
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
