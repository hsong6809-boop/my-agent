/* global describe, it, expect, beforeAll, afterAll */
const fs = require("fs");
const os = require("os");
const path = require("path");

const files = require("../../src/main/files");

let root;
let outside;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lian-preview-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "lian-preview-outside-"));

  fs.mkdirSync(path.join(root, "docs"));
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "guide.md"), "# 标题\n\n正文\n");
  fs.writeFileSync(path.join(root, "docs", "data.csv"), "a,b\n1,2\n");
  fs.writeFileSync(path.join(root, "note.txt"), "hello");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "readme.md"), "skip me");
  fs.writeFileSync(path.join(root, "secret.exe"), "binary");
  fs.writeFileSync(path.join(outside, "escape.md"), "outside");
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("files.listRecentFiles", () => {
  it("只返回可预览扩展名并跳过 node_modules", async () => {
    const list = await files.listRecentFiles(root);
    const paths = list.map((item) => item.path);
    expect(paths).toContain("docs/guide.md");
    expect(paths).toContain("docs/data.csv");
    expect(paths).toContain("note.txt");
    expect(paths.some((item) => item.includes("node_modules"))).toBe(false);
    expect(paths).not.toContain("secret.exe");
  });

  it("遵守 limit", async () => {
    const list = await files.listRecentFiles(root, { limit: 2 });
    expect(list).toHaveLength(2);
  });
});

describe("files.openFile", () => {
  it("返回相对路径与文本内容", async () => {
    const file = await files.openFile(root, "docs/guide.md");
    expect(file.kind).toBe("markdown");
    expect(file.path).toBe("docs/guide.md");
    expect(file.dir).toBe("docs");
    expect(file.text).toContain("# 标题");
    expect(file.previewUrl).toBeNull();
  });

  it("拒绝越界路径", async () => {
    await expect(files.openFile(root, "../escape.md")).rejects.toMatchObject({
      code: "PATH_OUTSIDE_ROOT",
    });
  });

  it("拒绝不支持的扩展名，包括未启用安全预览的 Excel 文件", async () => {
    fs.writeFileSync(path.join(root, "report.xlsx"), "not parsed");
    await expect(files.openFile(root, "secret.exe")).rejects.toMatchObject({ code: "FILE_NOT_PREVIEWABLE" });
    await expect(files.openFile(root, "report.xlsx")).rejects.toMatchObject({ code: "FILE_NOT_PREVIEWABLE" });
  });

  it("二进制类型返回 previewUrl 而不是内容", async () => {
    fs.writeFileSync(path.join(root, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const file = await files.openFile(root, "shot.png", { previewBase: "preview://doc" });
    expect(file.kind).toBe("image");
    expect(file.text).toBeUndefined();
    expect(file.previewUrl).toMatch(/^preview:\/\/doc\/[0-9a-f-]{36}$/);
  });
});

describe("preview tokens", () => {
  it("登记后可解析，未登记返回 null", () => {
    const { token, url } = files.registerPreviewToken(root, "note.txt");
    expect(url).toBe(`preview://doc/${token}`);
    const entry = files.resolvePreviewToken(token);
    expect(entry.mime).toContain("text/plain");
    expect(files.resolvePreviewToken("not-a-token")).toBeNull();
  });
});

describe("files.openReadStream", () => {
  it("完整读取返回 200 与长度", async () => {
    const file = path.join(root, "note.txt");
    const result = await files.openReadStream(file, null);
    expect(result.status).toBe(200);
    expect(result.headers["Content-Length"]).toBe(String(statSize(file)));
    result.stream.destroy();
  });

  it("签发预览令牌后路径被替换为符号链接时拒绝读取", async () => {
    fs.writeFileSync(path.join(root, "replace.txt"), "inside");
    const { token } = files.registerPreviewToken(root, "replace.txt");
    fs.unlinkSync(path.join(root, "replace.txt"));
    try {
      fs.symlinkSync(path.join(outside, "escape.md"), path.join(root, "replace.txt"));
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") return;
      throw error;
    }
    const entry = files.resolvePreviewToken(token);
    await expect(files.openReadStream(entry.file, null, entry.root)).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" });
  });

  it("Range 请求返回 206", async () => {
    const file = path.join(root, "note.txt");
    const result = await files.openReadStream(file, "bytes=1-3");
    expect(result.status).toBe(206);
    expect(result.headers["Content-Range"]).toBe(`bytes 1-3/${statSize(file)}`);
    result.stream.destroy();
  });

  it("非法 Range 返回 416", async () => {
    const file = path.join(root, "note.txt");
    const result = await files.openReadStream(file, "bytes=999-1000");
    expect(result.status).toBe(416);
    expect(result.stream).toBeNull();
  });
});

function statSize(file) {
  return fs.statSync(file).size;
}
