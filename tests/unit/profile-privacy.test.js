const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  ProfileStore,
  environmentFacts,
  stripLocalPaths,
} = require("../../src/main/profile/store");

const STORE_SOURCE = path.join(__dirname, "../../src/main/profile/store.js");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-profile-privacy-"));
  tempDirs.push(dir);
  return dir;
}

function newProfile() {
  return new ProfileStore(path.join(tempDir(), "profile.json"));
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("environmentFacts", () => {
  it("reduces shell to a bare executable name without drive or separators", () => {
    const { shell } = environmentFacts();
    expect(shell).not.toMatch(/[\\/]/);
    expect(shell).not.toMatch(/^[A-Za-z]:/);
    expect(stripLocalPaths(shell)).toBe(shell);
    if (process.env.COMSPEC) {
      // 本机 COMSPEC 为 C:\WINDOWS\system32\cmd.exe
      expect(shell).toBe("cmd");
    } else {
      expect(shell === "" || /^[A-Za-z][\w.+-]*$/.test(shell)).toBe(true);
    }
  });

  it("keeps the shell name out of absolute paths for a seeded profile", () => {
    const seeded = newProfile().read();
    expect(seeded.shell).not.toMatch(/[\\/]/);
    expect(seeded.shell).not.toMatch(/^[A-Za-z]:/);
  });
});

describe("stripLocalPaths", () => {
  it("masks windows drive, UNC, macOS and Linux home paths", () => {
    expect(stripLocalPaths("C:\\a\\b")).toBe("<path>");
    expect(stripLocalPaths("\\\\server\\share\\file.txt")).toBe("<path>");
    expect(stripLocalPaths("/Users/x/.ssh/id_rsa")).toBe("<path>");
    expect(stripLocalPaths("/home/x/projects/app")).toBe("<path>");
  });

  it("masks the path only and keeps the surrounding text intact", () => {
    expect(stripLocalPaths("配置在 D:\\secret\\key.txt。下一句")).toBe("配置在 <path>。下一句");
    expect(stripLocalPaths("见 /Users/x/notes.md, 然后继续")).toBe("见 <path>, 然后继续");
    expect(stripLocalPaths("path=C:\\a\\b end")).toBe("path=<path> end");
  });

  it("leaves non-paths and urls untouched", () => {
    expect(stripLocalPaths("https://example.com/home/x?a=1")).toBe("https://example.com/home/x?a=1");
    expect(stripLocalPaths("普通文本，没有路径")).toBe("普通文本，没有路径");
    expect(stripLocalPaths("C:")).toBe("C:");
  });

  it("returns non-string input as is", () => {
    const value = { a: 1 };
    expect(stripLocalPaths(undefined)).toBeUndefined();
    expect(stripLocalPaths(null)).toBeNull();
    expect(stripLocalPaths(42)).toBe(42);
    expect(stripLocalPaths(value)).toBe(value);
  });
});

describe("profile summary privacy", () => {
  it("masks paths that the user pasted into notes", () => {
    const profile = newProfile();
    profile.update({ notes: ["配置文件在 D:\\secret\\key.txt 里", "证书在 /home/x/.ssh/id_rsa"] });
    const summary = profile.summary();
    expect(summary).toContain("<path>");
    expect(summary).not.toContain("D:\\");
    expect(summary).not.toContain("secret");
    expect(summary).not.toContain("/home/x");
    expect(summary).toContain("备注：");
  });

  it("masks paths written into any string field", () => {
    const profile = newProfile();
    profile.update({
      preferredName: "C:\\Users\\24345",
      tone: "参考 \\\\server\\share，保持简短",
      timezone: "/Users/x/tz",
      os: "win32 C:\\Windows",
      shell: "/home/x/.local/bin/bash",
      conventions: ["工作目录 D:\\work\\repo"],
    });
    const summary = profile.summary();
    expect(summary).not.toMatch(/[A-Za-z]:\\/);
    expect(summary).not.toContain("/Users/x");
    expect(summary).not.toContain("/bin/bash");
    expect(summary).toContain("<path>");
  });

  it("does not leak the hostname", () => {
    const profile = newProfile();
    const hostname = os.hostname();
    const summary = profile.summary();
    if (hostname) expect(summary).not.toContain(hostname);
    expect(profile.read()).not.toHaveProperty("hostname");
    expect(fs.readFileSync(STORE_SOURCE, "utf8")).not.toMatch(/hostname\s*\(/);
  });

  it("keeps the zh-CN default and only fills empty fields on seed", () => {
    const file = path.join(tempDir(), "profile.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, shell: "zsh", language: "en-US" }), "utf8");
    const profile = new ProfileStore(file);
    const read = profile.read();
    expect(read.shell).toBe("zsh");
    expect(read.language).toBe("en-US");
    expect(read.tone).toBeTruthy();
    expect(newProfile().read().language).toBe("zh-CN");
  });
});
