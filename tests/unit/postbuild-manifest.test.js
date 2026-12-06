const fs = require("fs");
const os = require("os");
const path = require("path");
const { deliverables, normalizeLatestYml, validateLatestYml, writeManifest, sha512base64 } = require("../../scripts/postbuild.js");

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "postbuild-"));
}

function writeExe(root, name, content = "installer-bytes") {
  fs.writeFileSync(path.join(root, name), content);
  return sha512base64(path.join(root, name));
}

function writeLatestYml(root, { declaredUrl, sha512, size }) {
  fs.writeFileSync(
    path.join(root, "latest.yml"),
    [
      "version: 1.3.1",
      "files:",
      `  - url: ${declaredUrl}`,
      `    sha512: ${sha512}`,
      `    size: ${size}`,
      `path: ${declaredUrl}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-12-06T02:07:29.348Z'",
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("postbuild latest.yml consistency", () => {
  it("rewrites the URL-safe name back to the real artifact and then validates", () => {
    const root = tempRoot();
    const sha512 = writeExe(root, "Lian code Setup 1.3.1.exe");
    const size = fs.statSync(path.join(root, "Lian code Setup 1.3.1.exe")).size;
    writeLatestYml(root, { declaredUrl: "Lian-code-Setup-1.3.1.exe", sha512, size });

    expect(validateLatestYml(root)).toEqual(["latest.yml 指向不存在的制品: Lian-code-Setup-1.3.1.exe"]);

    const { rewritten } = normalizeLatestYml(root);
    expect(rewritten).toEqual([
      "Lian-code-Setup-1.3.1.exe -> Lian code Setup 1.3.1.exe",
      "Lian-code-Setup-1.3.1.exe -> Lian code Setup 1.3.1.exe",
    ]);
    expect(validateLatestYml(root)).toEqual([]);
    const text = fs.readFileSync(path.join(root, "latest.yml"), "utf8");
    expect(text).toContain("url: Lian code Setup 1.3.1.exe");
    expect(text).toContain("path: Lian code Setup 1.3.1.exe");
  });

  it("reports a sha512 mismatch instead of silently accepting it", () => {
    const root = tempRoot();
    writeExe(root, "Lian code Setup 1.3.1.exe");
    writeLatestYml(root, { declaredUrl: "Lian code Setup 1.3.1.exe", sha512: "not-the-real-hash", size: 15 });
    expect(validateLatestYml(root)).toEqual(["Lian code Setup 1.3.1.exe 的 sha512 与清单不一致"]);
  });

  it("reports a size mismatch", () => {
    const root = tempRoot();
    const sha512 = writeExe(root, "Lian code Setup 1.3.1.exe");
    writeLatestYml(root, { declaredUrl: "Lian code Setup 1.3.1.exe", sha512, size: 999 });
    expect(validateLatestYml(root)).toEqual(["Lian code Setup 1.3.1.exe 的 size 与清单不一致"]);
  });

  it("keeps the manifest to top-level deliverables only", () => {
    const root = tempRoot();
    writeExe(root, "Lian code Setup 1.3.1.exe");
    fs.writeFileSync(path.join(root, "Lian code Setup 1.3.1.exe.blockmap"), "blockmap");
    fs.writeFileSync(path.join(root, "latest.yml"), "version: 1.3.1\n");
    fs.writeFileSync(path.join(root, "builder-debug.yml"), "debug");
    fs.writeFileSync(path.join(root, "Lian code Setup 1.3.1.__uninstaller.exe"), "internal");
    fs.mkdirSync(path.join(root, "win-unpacked"));
    fs.writeFileSync(path.join(root, "win-unpacked", "nested.dll"), "nested");

    expect(deliverables(root)).toEqual([
      "Lian code Setup 1.3.1.exe",
      "Lian code Setup 1.3.1.exe.blockmap",
      "latest.yml",
    ]);

    const names = writeManifest(root);
    const manifest = fs.readFileSync(path.join(root, "SHA256SUMS.txt"), "utf8").trim().split(/\r?\n/);
    expect(manifest).toHaveLength(names.length);
    expect(manifest.join("\n")).not.toContain("SHA256SUMS.txt");
    expect(manifest.join("\n")).not.toContain("win-unpacked");
    expect(manifest.join("\n")).not.toContain("builder-debug");
  });
});
