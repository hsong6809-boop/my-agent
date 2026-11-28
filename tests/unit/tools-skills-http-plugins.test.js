const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const { SkillsStore } = require("../../src/main/tools/skills-store");
const { HttpConnector } = require("../../src/main/tools/http-connector");
const { PluginStore } = require("../../src/main/tools/plugin-store");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-tools-"));
  tempDirs.push(dir);
  return dir;
}

function manifest(overrides = {}) {
  return {
    name: "example-plugin",
    version: "1.0.0",
    dependencies: { safe: "1.0.0" },
    scripts: {},
    myAgentPermissions: ["fs.read"],
    ...overrides,
  };
}

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("SkillsStore", () => {
  it("creates immutable versions, toggles discovery and executes explicitly", async () => {
    const root = path.join(tempDir(), "userData", "skills");
    const store = new SkillsStore({ root });
    const created = store.create("demo-skill", { name: "Demo Skill", description: "Does a thing", content: "# Step one\nDo it." });
    expect(created.currentVersion).toBe("1.0.0");
    expect(store.get("demo-skill").content).toContain("Do it.");
    expect(fs.existsSync(path.join(root, "skills", "demo-skill", "SKILL.md"))).toBe(true);

    const updated = store.update("demo-skill", { content: "# Step two\nDo the other thing." });
    expect(updated.currentVersion).toBe("1.0.1");
    expect(store.get("demo-skill", { version: "1.0.0" }).content).toContain("Step one");
    expect(store.get("demo-skill").content).toContain("Step two");
    expect(store.get("demo-skill").versions).toHaveLength(2);

    store.setEnabled("demo-skill", false);
    expect(fs.existsSync(path.join(root, "skills", "demo-skill", "SKILL.md"))).toBe(false);
    await expect(store.execute("demo-skill", { executor: () => "no" })).rejects.toMatchObject({ code: "SKILL_DISABLED" });
    store.setEnabled("demo-skill", true);
    let executions = 0;
    const result = await store.execute("demo-skill", {
      version: "1.0.0",
      input: { target: "test" },
      executor: async (content, context) => { executions++; expect(content).toContain("Step one"); expect(context.version).toBe("1.0.0"); return "done"; },
    });
    expect(result).toBe("done");
    expect(executions).toBe(1);
    expect(store.remove("demo-skill")).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it("rejects traversal, unknown versions and non-SKILL.md paths", async () => {
    const root = path.join(tempDir(), "skills");
    const store = new SkillsStore({ root });
    store.create("safe", { name: "Safe", description: "Safe skill", content: "body" });
    for (const id of ["../outside", "..", "a/b", "a\\b", ".hidden"]) {
      expect(() => store.create(id, { name: "Bad", description: "Bad", content: "body" })).toThrow();
      expect(() => store.get(id)).toThrow();
    }
    expect(() => store.get("safe", { version: "../../outside" })).toThrow();
    expect(() => store.get("safe", { version: "9.9.9" })).toThrow();
    expect(() => store.create("bad-frontmatter", { content: "no metadata" })).toThrow();
    expect(fs.existsSync(path.join(path.dirname(root), "outside"))).toBe(false);
    expect(store.list().map((skill) => skill.id)).toEqual(["safe"]);
  });

  it("rejects symlinked skill files", () => {
    const root = path.join(tempDir(), "skills");
    const outside = path.join(tempDir(), "outside.md");
    fs.writeFileSync(outside, "---\nname: Outside\ndescription: Outside\n---\nsecret");
    const store = new SkillsStore({ root });
    store.create("linked", { name: "Linked", description: "Linked", content: "body" });
    const active = path.join(root, "skills", "linked", "SKILL.md");
    fs.unlinkSync(active);
    try {
      fs.symlinkSync(outside, active, "file");
    } catch {
      return;
    }
    expect(() => store.get("linked")).toThrow(/符号链接/);
  });

  it("bounds explicit execution time and output", async () => {
    const store = new SkillsStore({ root: path.join(tempDir(), "skills") });
    store.create("bounded", { name: "Bounded", description: "Bounded", content: "body" });
    await expect(store.execute("bounded", { timeoutMs: 5, executor: () => new Promise(() => {}) })).rejects.toMatchObject({ code: "SKILL_TIMEOUT" });
    await expect(store.execute("bounded", { maxOutputBytes: 4, executor: () => "too large" })).rejects.toMatchObject({ code: "SKILL_OUTPUT_TOO_LARGE" });
  });
});

describe("HttpConnector SSRF and limits", () => {
  it("blocks loopback, cloud metadata and non-allowlisted domains before transport", async () => {
    let transports = 0;
    const connector = new HttpConnector({
      allowedDomains: ["127.0.0.1", "[::1]", "169.254.169.254", "metadata.google.internal", "api.example.com"],
      dnsLookup: publicDns,
      transport: async () => { transports++; return { status: 200, headers: {}, body: "ok" }; },
    });
    for (const url of ["http://127.0.0.1/admin", "http://169.254.169.254/latest/meta-data", "http://metadata.google.internal/computeMetadata/v1/"]) {
      await expect(connector.request({ url })).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    }
    await expect(connector.request({ url: "http://evil.example/data" })).rejects.toMatchObject({ code: "HTTP_DOMAIN_NOT_ALLOWED" });
    expect(transports).toBe(0);
    expect(() => new HttpConnector({ allowedDomains: [] })).toThrow(/allowlist/);
    expect(() => new HttpConnector({ allowedDomains: ["*"] })).toThrow(/allowlist/);
  });

  it("rejects private and mixed DNS answers", async () => {
    for (const addresses of [
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "10.1.2.3", family: 4 }],
      [{ address: "93.184.216.34", family: 4 }, { address: "192.168.1.2", family: 4 }],
      [{ address: "fd00::1", family: 6 }],
    ]) {
      const connector = new HttpConnector({ allowedDomains: ["api.example.com"], dnsLookup: async () => addresses });
      await expect(connector.request({ url: "https://api.example.com/data" })).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    }
  });

  it("revalidates every redirect and strips credentials across origins", async () => {
    const seen = [];
    const ssrf = new HttpConnector({
      allowedDomains: ["api.example.com", "127.0.0.1"],
      dnsLookup: publicDns,
      transport: async (url) => {
        seen.push(url.toString());
        return { status: 302, headers: { location: "http://127.0.0.1/admin" }, body: "" };
      },
    });
    await expect(ssrf.request({ url: "https://api.example.com/start" })).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    expect(seen).toHaveLength(1);

    const headersSeen = [];
    const redirect = new HttpConnector({
      allowedDomains: ["api.example.com", "other.example.com"],
      env: { API_TOKEN: "resolved-secret" },
      dnsLookup: publicDns,
      transport: async (url, options) => {
        headersSeen.push({ ...options.headers });
        if (url.hostname === "api.example.com") return { status: 307, headers: { location: "https://other.example.com/next" }, body: "" };
        return { status: 200, headers: { "content-type": "application/json" }, body: Readable.from([Buffer.from('{"ok":true}')]) };
      },
    });
    const result = await redirect.request({ url: "https://api.example.com/start", headers: { Authorization: "${API_TOKEN}" } });
    expect(result.body).toEqual({ ok: true });
    expect(headersSeen[0].authorization).toBe("resolved-secret");
    expect(headersSeen[1].authorization).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("resolved-secret");
  });

  it("enforces request and response limits, methods, auth references and timeout", async () => {
    let calls = 0;
    const connector = new HttpConnector({
      allowedDomains: ["api.example.com"],
      maxResponseBytes: 8,
      maxRequestBytes: 4,
      dnsLookup: publicDns,
      transport: async () => { calls++; return { status: 200, headers: {}, body: Readable.from([Buffer.from("123456789")]) }; },
    });
    await expect(connector.request({ url: "https://api.example.com", method: "TRACE" })).rejects.toMatchObject({ code: "HTTP_METHOD_NOT_ALLOWED" });
    await expect(connector.request({ url: "https://api.example.com", method: "POST", body: "12345" })).rejects.toMatchObject({ code: "HTTP_REQUEST_TOO_LARGE" });
    await expect(connector.request({ url: "https://api.example.com", headers: { Authorization: "Bearer plaintext" } })).rejects.toMatchObject({ code: "HTTP_AUTH_NOT_CONFIGURED" });
    await expect(connector.request({ url: "https://api.example.com" })).rejects.toMatchObject({ code: "HTTP_RESPONSE_TOO_LARGE" });
    expect(calls).toBe(1);

    const timeout = new HttpConnector({
      allowedDomains: ["api.example.com"],
      timeoutMs: 5,
      dnsLookup: publicDns,
      transport: (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    });
    await expect(timeout.request({ url: "https://api.example.com" })).rejects.toMatchObject({ code: "HTTP_TIMEOUT" });
  });

  it("supports both single and all-address dns lookup contracts", async () => {
    const connector = new HttpConnector({ allowedDomains: ["api.example.com"], dnsLookup: publicDns });
    const lookup = connector.pinnedLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    const single = await new Promise((resolve, reject) => {
      lookup("api.example.com", { family: 4 }, (error, address, family) => error ? reject(error) : resolve({ address, family }));
    });
    expect(single).toEqual({ address: "93.184.216.34", family: 4 });
    const all = await new Promise((resolve, reject) => {
      lookup("api.example.com", { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses));
    });
    expect(all).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    const filtered = await new Promise((resolve, reject) => {
      lookup("api.example.com", { all: true, family: 6 }, (error, addresses) => error ? reject(error) : resolve(addresses));
    });
    expect(filtered).toEqual([{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]);
  });
});

describe("PluginStore dependency audit", () => {
  it("requires a passing fresh audit before enabling npm plugins", async () => {
    const auditor = async () => ({ ok: true, auditor: "test", vulnerabilities: [] });
    const store = new PluginStore({ root: path.join(tempDir(), "plugins"), auditor });
    store.register({ id: "demo", packageName: "example-plugin", version: "1.0.0", permissions: ["fs.read"] });
    expect(() => store.setEnabled("demo", true)).toThrow(/未通过依赖审计/);
    const report = await store.audit("demo", { manifest: manifest() });
    expect(report.status).toBe("passed");
    expect(store.setEnabled("demo", true).enabled).toBe(true);
    expect(store.enabledSpecs()).toEqual([{ packageName: "example-plugin", version: "1.0.0", enabled: true, opencodeSpec: "example-plugin@1.0.0" }]);

    store.register({ id: "demo", packageName: "example-plugin", version: "1.0.1", permissions: ["fs.read"] });
    expect(store.get("demo").enabled).toBe(false);
    expect(() => store.setEnabled("demo", true)).toThrow(/未通过依赖审计/);
  });

  it("rejects undeclared install scripts, invalid permissions and blocking vulnerabilities", async () => {
    const store = new PluginStore({
      root: path.join(tempDir(), "plugins"),
      auditor: async () => ({ ok: true, vulnerabilities: [{ packageName: "bad-dep", severity: "critical", title: "critical issue" }] }),
    });
    store.register({ id: "scripts", packageName: "example-plugin", version: "1.0.0", permissions: ["fs.read"] });
    await expect(store.audit("scripts", { manifest: manifest({ scripts: { postinstall: "node install.js" } }) })).rejects.toMatchObject({ code: "PLUGIN_SCRIPT_PERMISSION_MISSING" });
    expect(() => store.register({ id: "bad", packageName: "example-plugin", version: "1.0.0", permissions: ["shell.execute"] })).toThrow(/权限/);

    store.register({ id: "vulnerable", packageName: "example-plugin", version: "1.0.0", permissions: ["fs.read"] });
    const report = await store.audit("vulnerable", { manifest: manifest() });
    expect(report.status).toBe("failed");
    expect(() => store.setEnabled("vulnerable", true)).toThrow(/未通过依赖审计/);
  });

  it("loads local plugins only inside their root and invalidates changed audits", async () => {
    const root = path.join(tempDir(), "plugins");
    const local = path.join(root, "local", "demo");
    fs.mkdirSync(local, { recursive: true });
    const packagePath = path.join(local, "package.json");
    fs.writeFileSync(packagePath, JSON.stringify(manifest()));
    const store = new PluginStore({ root, auditor: async () => ({ ok: true, vulnerabilities: [] }) });
    expect(() => store.register({ id: "escape", packageName: "example-plugin", version: "1.0.0", source: "local", localPath: "../outside", permissions: [] })).toThrow();
    store.register({ id: "local-demo", packageName: "example-plugin", version: "1.0.0", source: "local", localPath: "demo", permissions: ["fs.read"] });
    expect((await store.audit("local-demo")).status).toBe("passed");
    store.setEnabled("local-demo", true);
    expect(store.enabledSpecs()[0].opencodeSpec).toBe(local);

    fs.writeFileSync(packagePath, JSON.stringify(manifest({ dependencies: { changed: "2.0.0" } })));
    expect(() => store.setEnabled("local-demo", true)).toThrow(/审计已过期/);
  });
});
