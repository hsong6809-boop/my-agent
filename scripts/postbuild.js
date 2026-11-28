const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const outName = process.argv[2] || "release";
const root = path.resolve(__dirname, "..", outName);
if (!fs.existsSync(root)) {
  console.error(`output directory not found: ${outName}`);
  process.exit(1);
}

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });
}

const lines = files(root)
  .filter((file) => !file.endsWith("SHA256SUMS.txt"))
  .sort()
  .map((file) => {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    return `${hash}  ${path.relative(root, file).replace(/\\/g, "/")}`;
  });
fs.writeFileSync(path.join(root, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");
console.log(`wrote SHA256SUMS.txt for ${lines.length} files`);
