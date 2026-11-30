const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const {
  SkillMarket,
  ByteDownloader,
  MAX_ARTIFACT_BYTES,
  parseSkillMarkdown,
  verifyCatalogBytes,
  compareVersions,
} = require("../../src/main/tools/skill-market");

let tempDirs = [];
let keyPair;
let publicKeyHex;
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

beforeAll(() => {
  keyPair = crypto.generateKeyPairSync("ed25519");
  const der = keyPair.publicKey.export({ format: "der", type: "spki" });
  publicKeyHex = der.subarray(-32).toString("hex");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of tempDirs) fs.rmSync(directory, { recursive: true, force: true });
  tempDirs = [];
});

function tempDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-skill-market-"));
  tempDirs.push(directory);
  return directory;
}

function source(overrides = {}) {
  return {
    id: "official-pilot",
    catalogUrl: "https://official.example/catalog.json",
    catalogSignatureUrl: "https://official.example/catalog.json.sig",
    trust: {
      algorithm: "Ed25519",
      keyId: "official-key-1",
      publicKey: publicKeyHex,
    },
    ...overrides,
  };
}

function markdown(body = "# Task\nDo the work.", name = "Demo", description = "Does a thing") {
  return Buffer.from(`---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, "utf8");
}

function makePackage({
  sequence = 1,
  versions = [{ version: "1.0.0", bytes: markdown() }],
  revocations = [],
  sourceId = "official-pilot",
  keyId = "official-key-1",
  catalogOverrides = {},
  privateKey = keyPair.privateKey,
  sourceDefinition = source(),
} = {}) {
  const skill = {
    id: "demo-skill",
    name: "Demo",
    description: "Does a thing",
    versions: versions.map(({ version, bytes }) => ({
      version,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
      downloadUrl: `https://official.example/artifacts/demo-skill/${version}.skill.md`,
    })),
  };
  const catalog = {
    schemaVersion: 1,
    sourceId,
    keyId,
    sequence,
    issuedAt: "2026-11-29T00:00:00.000Z",
    skills: [skill],
    revocations,
    ...catalogOverrides,
  };
  const catalogBytes = Buffer.from(JSON.stringify(catalog), "utf8");
  const signature = crypto.sign(null, catalogBytes, privateKey);
  const routes = new Map([
    [sourceDefinition.catalogUrl, { bytes: catalogBytes }],
    [sourceDefinition.catalogSignatureUrl, { bytes: signature }],
  ]);
  for (const entry of skill.versions) routes.set(entry.downloadUrl, { bytes: versions.find((item) => item.version === entry.version).bytes });
  return { catalog, catalogBytes, signature, routes, source: sourceDefinition, skill };
}

function response(route) {
  return {
    status: route.status ?? 200,
    headers: route.headers ?? {},
    body: Readable.from([route.bytes]),
  };
}

function makeMarket(pkg, {
  root = tempDir(),
  sources = [pkg.source],
  enabled = true,
  fetchImpl,
  dnsLookup = publicDns,
  refreshEngine,
  hooks,
  skillsStore,
  retainedVersions,
} = {}) {
  const calls = [];
  const routes = new Map(pkg.routes);
  const routedFetch = async (url, options) => {
    const value = url.toString();
    calls.push(value);
    const route = routes.get(value);
    if (typeof route === "function") return route(url, options);
    if (!route) throw new Error(`Unexpected network request: ${value}`);
    return response(route);
  };
  const market = new SkillMarket({
    root,
    sources,
    enabled,
    fetchImpl: fetchImpl ?? routedFetch,
    dnsLookup,
    refreshEngine,
    hooks,
    skillsStore,
    retainedVersions,
  });
  return { market, root: market.storage.toolsRoot, skillsStore: market.skillsStore, routes, calls, fetchImpl: fetchImpl ?? routedFetch };
}

async function refreshAndInstall(harness, version = "1.0.0") {
  await harness.market.refreshCatalog({ sourceId: "official-pilot" });
  return harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version });
}

function mergeRoutes(harness, pkg) {
  for (const [url, route] of pkg.routes) harness.routes.set(url, route);
}

function transactionPath(harness, operationId) {
  return path.join(harness.root, "skill-market", "transactions", `${operationId}.json`);
}

function readTransaction(harness, operationId) {
  return JSON.parse(fs.readFileSync(transactionPath(harness, operationId), "utf8"));
}

function writeTransaction(harness, operationId, value) {
  fs.writeFileSync(transactionPath(harness, operationId), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

describe("SkillMarket trust and catalog", () => {
  it("is disabled by default and only accepts injected official sources", async () => {
    const root = tempDir();
    const market = new SkillMarket({ root });
    expect(market.listSources()).toEqual([]);
    await expect(market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_DISABLED" });

    const pkg = makePackage();
    const harness = makeMarket(pkg, { enabled: false });
    expect(harness.market.listSources()[0]).toMatchObject({ id: "official-pilot", enabled: false, algorithm: "Ed25519" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_DISABLED" });
    expect(harness.calls).toEqual([]);
  });

  it("rejects renderer URL, key and unknown input fields", async () => {
    const harness = makeMarket(makePackage());
    await expect(harness.market.refreshCatalog({ sourceId: "official-pilot", publicKey: publicKeyHex })).rejects.toMatchObject({ code: "SKILL_MARKET_INPUT_INVALID" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0", url: "https://evil.example/x" })).rejects.toMatchObject({ code: "SKILL_MARKET_INPUT_INVALID" });
    await expect(harness.market.uninstall({ skillId: "demo-skill", path: "../outside" })).rejects.toMatchObject({ code: "SKILL_MARKET_INPUT_INVALID" });
    expect(harness.calls).toEqual([]);
  });

  it("verifies raw Ed25519 catalog bytes before JSON parsing", async () => {
    const harness = makeMarket(makePackage());
    const catalog = await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    expect(catalog).toMatchObject({ sourceId: "official-pilot", keyId: "official-key-1", sequence: 1 });
    expect(catalog.skills[0].versions[0]).toEqual({
      version: "1.0.0",
      sha256: crypto.createHash("sha256").update(markdown()).digest("hex"),
      sizeBytes: markdown().length,
      revoked: false,
    });
    expect(JSON.stringify(catalog)).not.toContain("downloadUrl");
    expect(JSON.stringify(harness.market.listSources())).not.toContain(publicKeyHex);
    expect(JSON.stringify(harness.market.listSources())).not.toContain("official.example");
  });

  it("rejects tampered catalogs, wrong keys and mismatched identities", async () => {
    const tampered = makePackage();
    tampered.routes.set(tampered.source.catalogUrl, { bytes: Buffer.concat([tampered.catalogBytes, Buffer.from(" ")]) });
    const tamperedHarness = makeMarket(tampered);
    await expect(tamperedHarness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_SIGNATURE_INVALID" });

    const otherKey = crypto.generateKeyPairSync("ed25519");
    const wrongKey = makeMarket(makePackage({ privateKey: otherKey.privateKey }));
    await expect(wrongKey.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_SIGNATURE_INVALID" });

    for (const options of [{ sourceId: "other-source" }, { keyId: "other-key" }]) {
      const pkg = makePackage(options);
      const harness = makeMarket(pkg);
      await expect(harness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_CATALOG_IDENTITY_INVALID" });
    }

    const shortSignature = makePackage();
    shortSignature.routes.set(shortSignature.source.catalogSignatureUrl, { bytes: Buffer.alloc(63) });
    await expect(makeMarket(shortSignature).market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_SIGNATURE_INVALID" });
  });

  it("rejects old and conflicting same-sequence catalogs", async () => {
    const first = makePackage({ sequence: 1 });
    const harness = makeMarket(first);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    const second = makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Version two") }] });
    mergeRoutes(harness, second);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    mergeRoutes(harness, first);
    await expect(harness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_SEQUENCE_REPLAY" });

    const conflict = makePackage({ sequence: 2, versions: [{ version: "1.0.2", bytes: markdown("Conflicting sequence") }] });
    mergeRoutes(harness, conflict);
    await expect(harness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_SEQUENCE_REPLAY" });
    expect((await harness.market.listCatalog({ sourceId: "official-pilot" })).sequence).toBe(2);
  });

  it("enforces strict Ajv catalog schema and duplicate constraints", () => {
    const variants = [
      makePackage({ catalogOverrides: { unknown: true } }),
      makePackage({ catalogOverrides: { sequence: "1" } }),
      makePackage({ versions: [{ version: "1.0.0", bytes: markdown() }, { version: "1.0.0", bytes: markdown("other") }] }),
    ];
    const duplicateSkills = makePackage();
    duplicateSkills.catalog.skills.push(structuredClone(duplicateSkills.catalog.skills[0]));
    duplicateSkills.catalogBytes = Buffer.from(JSON.stringify(duplicateSkills.catalog));
    duplicateSkills.signature = crypto.sign(null, duplicateSkills.catalogBytes, keyPair.privateKey);
    variants.push(duplicateSkills);
    for (const pkg of variants) {
      expect(() => verifyCatalogBytes(pkg.catalogBytes, pkg.signature, pkg.source)).toThrow();
    }
  });

  it("remembers version hashes even when a catalog temporarily omits a version", async () => {
    const harness = makeMarket(makePackage({ sequence: 1 }));
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    mergeRoutes(harness, makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Next") }] }));
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    mergeRoutes(harness, makePackage({ sequence: 3, versions: [{ version: "1.0.0", bytes: markdown("Changed") }] }));
    await expect(harness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_VERSION_HASH_CONFLICT" });
  });

  it("supports skill and version revocations", async () => {
    const pkg = makePackage({
      versions: [{ version: "1.0.0", bytes: markdown() }, { version: "1.0.1", bytes: markdown("New") }],
      revocations: [{ type: "version", skillId: "demo-skill", version: "1.0.1" }],
    });
    const harness = makeMarket(pkg);
    const catalog = await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    expect(catalog.skills[0].versions[1].revoked).toBe(true);
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.1" })).rejects.toMatchObject({ code: "SKILL_MARKET_REVOKED" });

    const revokedPackage = makePackage({ catalogOverrides: { skills: [] }, revocations: [{ type: "skill", skillId: "demo-skill" }] });
    const revokedSkill = makeMarket(revokedPackage);
    const revokedCatalog = await revokedSkill.market.refreshCatalog({ sourceId: "official-pilot" });
    expect(revokedCatalog.revocations).toEqual([{ type: "skill", skillId: "demo-skill" }]);
    await expect(revokedSkill.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_REVOKED" });
  });
});

describe("SkillMarket artifact validation", () => {
  it("installs exact versions disabled and preserves raw UTF-8 bytes", async () => {
    const raw = Buffer.from("---\r\nname: \"Demo\"\r\ndescription: \"Does a thing\"\r\n---\r\n\r\n# Raw\r\nKeep CRLF.\r\n", "utf8");
    const pkg = makePackage({ versions: [{ version: "1.0.0", bytes: raw }, { version: "1.0.1", bytes: markdown("Later") }] });
    const harness = makeMarket(pkg);
    const operation = await refreshAndInstall(harness);
    expect(operation).toMatchObject({ phase: "ready", committed: true, toVersion: "1.0.0" });
    const installed = await harness.market.getInstalled({ skillId: "demo-skill" });
    expect(installed.enabled).toBe(false);
    expect(installed.content).toBe(raw.toString("utf8"));
    expect(fs.readFileSync(path.join(harness.skillsStore.root, "skills", "demo-skill", "versions", "1.0.0", "SKILL.md"))).toEqual(raw);
    expect(fs.existsSync(path.join(harness.skillsStore.root, "skills", "demo-skill", "SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(harness.root, "skill-market", "staging"))).toBe(true);
    expect(fs.existsSync(path.join(harness.skillsStore.root, "skills", "staging"))).toBe(false);
  });

  it("exposes verified raw content without URLs or trust overwrite", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    const calls = harness.calls.length;
    const content = await harness.market.getContent({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" });
    expect(content.content).toBe(markdown().toString("utf8"));
    expect(content.sha256).toBe(crypto.createHash("sha256").update(markdown()).digest("hex"));
    expect(JSON.stringify(content)).not.toContain("downloadUrl");
    expect(JSON.stringify(content)).not.toContain("official.example");
    expect(harness.calls).toHaveLength(calls);
    expect(harness.market.updateContent).toBeUndefined();
  });

  it("rejects hash and size mismatches before catalog commit", async () => {
    const hashPkg = makePackage();
    hashPkg.routes.set(hashPkg.skill.versions[0].downloadUrl, { bytes: markdown("# Task\nDo the work!") });
    const hashHarness = makeMarket(hashPkg);
    await hashHarness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(hashHarness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_ARTIFACT_HASH_MISMATCH" });
    expect(hashHarness.skillsStore.list()).toEqual([]);

    const sizePkg = makePackage();
    sizePkg.catalog.skills[0].versions[0].sizeBytes++;
    sizePkg.catalogBytes = Buffer.from(JSON.stringify(sizePkg.catalog));
    sizePkg.signature = crypto.sign(null, sizePkg.catalogBytes, keyPair.privateKey);
    sizePkg.routes.set(sizePkg.source.catalogUrl, { bytes: sizePkg.catalogBytes });
    sizePkg.routes.set(sizePkg.source.catalogSignatureUrl, { bytes: sizePkg.signature });
    const sizeHarness = makeMarket(sizePkg);
    await sizeHarness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(sizeHarness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_ARTIFACT_SIZE_MISMATCH" });
  });

  it("rejects illegal UTF-8 with fatal decoding", async () => {
    const bytes = Buffer.concat([Buffer.from("---\nname: Demo\ndescription: Does a thing\n---\n\n"), Buffer.from([0xff])]);
    const harness = makeMarket(makePackage({ versions: [{ version: "1.0.0", bytes }] }));
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_UTF8_INVALID" });
  });

  it("strictly rejects duplicate, unknown, multiline, empty and control frontmatter", () => {
    const invalid = [
      "---\nname: Demo\nname: Other\ndescription: Does a thing\n---\nbody",
      "---\nname: Demo\ndescription: Does a thing\nversion: 1.0.0\n---\nbody",
      "---\nname: Demo\ndescription: \"line\\nnext\"\n---\nbody",
      "---\nname: Demo\ndescription: |\n  multiline\n---\nbody",
      "---\nname: Demo\ndescription: Does a thing\n---\n\n",
      "---\nname: Demo\n---\nbody",
      "---\nname: Demo\ndescription: Does a thing\n---\nbad\u0000body",
      "---\n name: Demo\ndescription: Does a thing\n---\nbody",
      "\uFEFF---\nname: Demo\ndescription: Does a thing\n---\nbody",
    ];
    for (const value of invalid) expect(() => parseSkillMarkdown(Buffer.from(value, "utf8"))).toThrow();
  });

  it("enforces the 512 KiB artifact boundary", () => {
    const header = Buffer.from("---\nname: Demo\ndescription: Does a thing\n---\n\n", "utf8");
    const exact = Buffer.concat([header, Buffer.alloc(MAX_ARTIFACT_BYTES - header.length, 0x61)]);
    expect(parseSkillMarkdown(exact).text).toHaveLength(MAX_ARTIFACT_BYTES);
    expect(() => parseSkillMarkdown(Buffer.concat([exact, Buffer.from("a")]))).toThrow();
  });

  it("rejects a different hash for an already installed version", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    const conflict = makePackage({ sequence: 2, versions: [{ version: "1.0.0", bytes: markdown("Changed") }] });
    mergeRoutes(harness, conflict);
    await expect(harness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toMatchObject({ code: "SKILL_MARKET_VERSION_HASH_CONFLICT" });
  });
});

describe("ByteDownloader network boundaries", () => {
  it("requires HTTPS and blocks credentials and private DNS before fetch", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return { status: 200, headers: {}, body: Buffer.from("ok") }; };
    const downloader = new ByteDownloader({ fetchImpl, dnsLookup: publicDns });
    await expect(downloader.download({ url: "http://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_URL_INVALID" });
    await expect(downloader.download({ url: "https://user:pass@official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_URL_INVALID" });
    const privateDns = new ByteDownloader({ fetchImpl, dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }] });
    await expect(privateDns.download({ url: "https://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_SSRF_BLOCKED" });
    const mixedDns = new ByteDownloader({ fetchImpl, dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }] });
    await expect(mixedDns.download({ url: "https://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_SSRF_BLOCKED" });
    expect(calls).toBe(0);
  });

  it("allows same-origin redirects and rejects cross-trust redirects", async () => {
    const seen = [];
    const same = new ByteDownloader({
      dnsLookup: publicDns,
      fetchImpl: async (url) => {
        seen.push(url.toString());
        if (url.pathname === "/start") return { status: 302, headers: { location: "/next" }, body: Readable.from([]) };
        return { status: 200, headers: {}, body: Readable.from([Buffer.from("ok")]) };
      },
    });
    expect((await same.download({ url: "https://official.example/start", trustedOrigin: "https://official.example", maxBytes: 10 })).toString()).toBe("ok");
    expect(seen).toEqual(["https://official.example/start", "https://official.example/next"]);

    const cross = new ByteDownloader({
      dnsLookup: publicDns,
      fetchImpl: async () => ({ status: 307, headers: { location: "https://evil.example/file" }, body: Readable.from([]) }),
    });
    await expect(cross.download({ url: "https://official.example/start", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_DOMAIN_INVALID" });
  });

  it("bounds Content-Length, actual streamed bytes and redirects", async () => {
    const declared = new ByteDownloader({
      dnsLookup: publicDns,
      fetchImpl: async () => ({ status: 200, headers: { "content-length": "11" }, body: Readable.from([Buffer.from("small")]) }),
    });
    await expect(declared.download({ url: "https://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_TOO_LARGE" });

    const streamed = new ByteDownloader({
      dnsLookup: publicDns,
      fetchImpl: async () => ({ status: 200, headers: {}, body: Readable.from([Buffer.alloc(6), Buffer.alloc(6)]) }),
    });
    await expect(streamed.download({ url: "https://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_TOO_LARGE" });

    const redirects = new ByteDownloader({
      maxRedirects: 1,
      dnsLookup: publicDns,
      fetchImpl: async () => ({ status: 302, headers: { location: "/again" }, body: Readable.from([]) }),
    });
    await expect(redirects.download({ url: "https://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_REDIRECT_LIMIT" });
  });

  it("times out and limits concurrent downloads", async () => {
    const timeout = new ByteDownloader({
      timeoutMs: 5,
      dnsLookup: publicDns,
      fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    });
    await expect(timeout.download({ url: "https://official.example/file", trustedOrigin: "https://official.example", maxBytes: 10 })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_TIMEOUT" });

    let active = 0;
    let maximum = 0;
    const concurrent = new ByteDownloader({
      maxConcurrent: 2,
      dnsLookup: publicDns,
      fetchImpl: async () => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active--;
        return { status: 200, headers: {}, body: Readable.from([Buffer.from("ok")]) };
      },
    });
    await Promise.all(Array.from({ length: 6 }, (_, index) => concurrent.download({
      url: `https://official.example/file-${index}`,
      trustedOrigin: "https://official.example",
      maxBytes: 10,
    })));
    expect(maximum).toBe(2);
    expect(concurrent.active).toBe(0);
  });
});

describe("SkillMarket path safety", () => {
  it("rejects traversal, absolute, UNC, ADS, reserved and case-sensitive IDs", async () => {
    const harness = makeMarket(makePackage());
    for (const skillId of ["../outside", "..", "/absolute", "\\\\server\\share", "C:\\outside", "demo:evil", "CON", "demo.", "Demo", "a\\b", "a/b"]) {
      await expect(harness.market.install({ sourceId: "official-pilot", skillId, version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_PATH_REJECTED" });
    }
    for (const sourceId of ["../source", "/source", "\\\\server\\source", "source:ads", "NUL", "Official"]) {
      await expect(harness.market.refreshCatalog({ sourceId })).rejects.toMatchObject({ code: "SKILL_MARKET_PATH_REJECTED" });
    }
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "../../1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_VERSION_INVALID" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0", operationId: "../op" })).rejects.toMatchObject({ code: "SKILL_MARKET_PATH_REJECTED" });
  });

  it("rejects filesystem case conflicts", async () => {
    const harness = makeMarket(makePackage());
    fs.mkdirSync(path.join(harness.skillsStore.root, "skills", "DEMO-SKILL"), { recursive: true });
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_PATH_CASE_CONFLICT" });
    expect(harness.skillsStore.list()).toEqual([]);
  });

  it("rejects junctioned cache and version directories", async () => {
    const cacheHarness = makeMarket(makePackage());
    const outsideCache = tempDir();
    const cacheLink = path.join(cacheHarness.root, "skill-market", "catalog-cache");
    fs.symlinkSync(outsideCache, cacheLink, process.platform === "win32" ? "junction" : "dir");
    await expect(cacheHarness.market.refreshCatalog({ sourceId: "official-pilot" })).rejects.toThrow();

    const versionHarness = makeMarket(makePackage());
    await refreshAndInstall(versionHarness);
    versionHarness.skillsStore.setEnabled("demo-skill", true);
    const outsideVersions = tempDir();
    const versionLink = path.join(versionHarness.skillsStore.root, "skills", "demo-skill", "versions", "1.0.1");
    fs.symlinkSync(outsideVersions, versionLink, process.platform === "win32" ? "junction" : "dir");
    const next = makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Next") }] });
    mergeRoutes(versionHarness, next);
    await versionHarness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(versionHarness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" })).rejects.toThrow();
    expect(versionHarness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
    expect(versionHarness.skillsStore.get("demo-skill").content).toBe(markdown().toString("utf8"));
  });
});

describe("SkillMarket transactions and recovery", () => {
  it("persists every installation phase and keeps the transaction record", async () => {
    const phases = [];
    const harness = makeMarket(makePackage(), {
      hooks: { afterPhase: (_operation, phase) => { phases.push(phase); } },
    });
    const operation = await refreshAndInstall(harness);
    expect(phases).toEqual(["downloading", "verifying", "staging", "ready_to_commit", "committing", "committed", "refreshing_engine", "ready"]);
    expect(readTransaction(harness, operation.operationId)).toMatchObject({ phase: "ready", committed: true, cleaned: true });
    expect(harness.market.listOperations({ skillId: "demo-skill" })).toHaveLength(1);
  });

  it("cleans a failed pre-commit update and preserves the active version", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    const next = makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Next") }] });
    mergeRoutes(harness, next);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    harness.routes.set(next.skill.versions[0].downloadUrl, () => { throw new Error("network down"); });
    await expect(harness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" })).rejects.toMatchObject({ code: "SKILL_MARKET_DOWNLOAD_NETWORK" });
    const operation = harness.market.listOperations({ skillId: "demo-skill" }).at(-1);
    expect(operation.phase).toBe("failed");
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
    expect(harness.skillsStore.get("demo-skill").content).toBe(markdown().toString("utf8"));
    expect(fs.existsSync(path.join(harness.skillsStore.root, "skills", "demo-skill", "versions", "1.0.1", "SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(harness.root, "skill-market", "downloads", `${operation.operationId}.part`))).toBe(false);
    expect(operation.error.retryable).toBe(true);
    harness.routes.set(next.skill.versions[0].downloadUrl, { bytes: markdown("Next") });
    const retried = await harness.market.retryOperation({ operationId: operation.operationId });
    expect(retried.phase).toBe("ready");
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.1");
  });

  it("rolls back staged files when catalog commit fails", async () => {
    let failCommit = false;
    const harness = makeMarket(makePackage(), {
      hooks: { beforeCatalogCommit: () => { if (failCommit) throw new Error("catalog write failed"); } },
    });
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    failCommit = true;
    const next = makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Next") }] });
    mergeRoutes(harness, next);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(harness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
    expect(harness.skillsStore.get("demo-skill").content).toBe(markdown().toString("utf8"));
    expect(fs.existsSync(path.join(harness.skillsStore.root, "skills", "demo-skill", "versions", "1.0.1", "SKILL.md"))).toBe(false);
  });

  it("recovers a committed transaction and rebuilds active after restart", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    const next = makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Next") }] });
    mergeRoutes(harness, next);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    const operation = await harness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" });
    const transaction = readTransaction(harness, operation.operationId);
    transaction.phase = "committing";
    transaction.committed = false;
    transaction.engineRefreshed = false;
    transaction.cleaned = false;
    writeTransaction(harness, operation.operationId, transaction);
    fs.unlinkSync(path.join(harness.skillsStore.root, "skills", "demo-skill", "SKILL.md"));

    const restarted = makeMarket(next, { root: harness.root, fetchImpl: harness.fetchImpl });
    const recovery = await restarted.market.recover();
    expect(recovery.failed).toBe(0);
    expect(restarted.market.getOperation({ operationId: operation.operationId }).phase).toBe("ready");
    expect(restarted.skillsStore.get("demo-skill").currentVersion).toBe("1.0.1");
    expect(restarted.skillsStore.get("demo-skill").content).toBe(markdown("Next").toString("utf8"));
  });

  it("removes orphaned staged versions when recovering before commit", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    const operation = harness.market.createOperation({ kind: "install", sourceId: "official-pilot", skillId: "demo-skill", toVersion: "1.0.1" });
    operation.phase = "staging";
    operation.versionWriteStarted = true;
    operation.targetVersionExisted = false;
    harness.market.storage.writeTransaction(operation);
    const orphan = harness.market.storage.skillVersionPath("demo-skill", "1.0.1");
    harness.market.storage.writeExclusive(harness.skillsStore.root, orphan, markdown("Orphan"));

    const restarted = makeMarket(makePackage(), { root: harness.root, fetchImpl: harness.fetchImpl });
    const recovery = await restarted.market.recover();
    expect(recovery.failed).toBe(0);
    expect(restarted.market.getOperation({ operationId: operation.operationId })).toMatchObject({ phase: "failed", committed: false });
    expect(fs.existsSync(orphan)).toBe(false);
    expect(restarted.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
  });

  it("restores an interrupted soft uninstall before the catalog commit", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    const operation = harness.market.createOperation({ kind: "uninstall", skillId: "demo-skill" });
    operation.sourceId = "official-pilot";
    operation.fromVersion = "1.0.0";
    operation.phase = "committing";
    operation.movedToTrash = true;
    harness.market.storage.writeTransaction(operation);
    harness.market.storage.moveDirectory(
      harness.skillsStore.root,
      harness.market.storage.skillDirectory("demo-skill"),
      harness.market.storage.marketRoot,
      harness.market.storage.trashDirectory(operation.operationId),
    );

    const restarted = makeMarket(makePackage(), { root: harness.root, fetchImpl: harness.fetchImpl });
    const recovery = await restarted.market.recover();
    expect(recovery.failed).toBe(0);
    expect(restarted.market.getOperation({ operationId: operation.operationId }).phase).toBe("failed");
    expect(restarted.skillsStore.get("demo-skill").content).toBe(markdown().toString("utf8"));
    expect(fs.existsSync(path.join(harness.root, "skill-market", "trash", operation.operationId))).toBe(false);
  });

  it("keeps committed installs retryable when engine refresh fails", async () => {
    let failRefresh = true;
    let refreshes = 0;
    const harness = makeMarket(makePackage(), {
      refreshEngine: async () => {
        refreshes++;
        if (failRefresh) throw new Error("sidecar unavailable");
      },
    });
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    const operation = await harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" });
    expect(operation).toMatchObject({ phase: "committed", committed: true, error: { code: "SKILL_MARKET_ENGINE_REFRESH_FAILED", retryable: true } });
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
    failRefresh = false;
    const retried = await harness.market.retryOperation({ operationId: operation.operationId });
    expect(retried.phase).toBe("ready");
    expect(refreshes).toBe(2);
  });

  it("rebuilds active files for enabled and disabled market skills on startup", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    const active = path.join(harness.skillsStore.root, "skills", "demo-skill", "SKILL.md");
    fs.unlinkSync(active);
    const restarted = makeMarket(makePackage(), { root: harness.root, fetchImpl: harness.fetchImpl });
    await restarted.market.recover();
    expect(fs.readFileSync(active, "utf8")).toBe(markdown().toString("utf8"));
    restarted.skillsStore.setEnabled("demo-skill", false);
    fs.writeFileSync(active, "stale");
    await restarted.market.recover();
    expect(fs.existsSync(active)).toBe(false);
  });
});

describe("SkillMarket update, rollback, retention and uninstall", () => {
  it("updates manually, preserves enabled state and rolls back without downloading", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    const next = makePackage({ sequence: 2, versions: [{ version: "1.0.1", bytes: markdown("Next") }] });
    mergeRoutes(harness, next);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    const updated = await harness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" });
    expect(updated.toVersion).toBe("1.0.1");
    expect(harness.skillsStore.get("demo-skill").enabled).toBe(true);
    expect(harness.skillsStore.get("demo-skill").content).toBe(markdown("Next").toString("utf8"));
    const artifactCalls = harness.calls.filter((url) => url.includes("/artifacts/")).length;
    const historyBefore = structuredClone(harness.skillsStore.get("demo-skill").versions);
    const rolledBack = await harness.market.rollback({ skillId: "demo-skill", version: "1.0.0" });
    expect(rolledBack).toMatchObject({ phase: "ready", fromVersion: "1.0.1", toVersion: "1.0.0" });
    expect(harness.calls.filter((url) => url.includes("/artifacts/"))).toHaveLength(artifactCalls);
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
    expect(harness.skillsStore.get("demo-skill").content).toBe(markdown().toString("utf8"));
    expect(harness.skillsStore.get("demo-skill").versions).toEqual(historyBefore);
  });

  it("compares semantic versions without numeric precision loss", () => {
    expect(compareVersions("9007199254740992.0.0", "9007199254740993.0.0")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.99")).toBe(1);
  });

  it("requires explicit rollback for downgrades and rejects updates without a newer version", async () => {
    const pkg = makePackage({ versions: [{ version: "1.0.0", bytes: markdown() }, { version: "1.0.1", bytes: markdown("Next") }] });
    const harness = makeMarket(pkg);
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    await harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.1" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_ROLLBACK_REQUIRED" });
    await expect(harness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" })).rejects.toMatchObject({ code: "SKILL_MARKET_UP_TO_DATE" });
  });

  it("retains only the current and previous two versions", async () => {
    const harness = makeMarket(makePackage());
    await refreshAndInstall(harness);
    for (let index = 1; index <= 3; index++) {
      const version = `1.0.${index}`;
      const next = makePackage({ sequence: index + 1, versions: [{ version, bytes: markdown(`Version ${version}`) }] });
      mergeRoutes(harness, next);
      await harness.market.refreshCatalog({ sourceId: "official-pilot" });
      await harness.market.update({ sourceId: "official-pilot", skillId: "demo-skill" });
    }
    const skill = harness.skillsStore.get("demo-skill");
    expect(skill.currentVersion).toBe("1.0.3");
    expect(skill.versions.map((item) => item.version)).toEqual(["1.0.1", "1.0.2", "1.0.3"]);
    const versionsRoot = path.join(harness.skillsStore.root, "skills", "demo-skill", "versions");
    expect(fs.existsSync(path.join(versionsRoot, "1.0.0"))).toBe(false);
    expect(fs.existsSync(path.join(versionsRoot, "1.0.1", "SKILL.md"))).toBe(true);
    await harness.market.rollback({ skillId: "demo-skill", version: "1.0.1" });
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.1");
  });

  it("soft-uninstalls transactionally and cleans trash after refresh retry", async () => {
    let failRefresh = false;
    const harness = makeMarket(makePackage(), {
      refreshEngine: async () => { if (failRefresh) throw new Error("refresh failed"); },
    });
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    failRefresh = true;
    const operation = await harness.market.uninstall({ skillId: "demo-skill" });
    expect(operation).toMatchObject({ phase: "committed", committed: true, error: { code: "SKILL_MARKET_ENGINE_REFRESH_FAILED" } });
    expect(harness.skillsStore.list()).toEqual([]);
    expect(fs.existsSync(path.join(harness.skillsStore.root, "skills", "demo-skill"))).toBe(false);
    expect(fs.existsSync(path.join(harness.root, "skill-market", "trash", operation.operationId))).toBe(true);
    failRefresh = false;
    const retried = await harness.market.retryOperation({ operationId: operation.operationId });
    expect(retried.phase).toBe("ready");
    expect(fs.existsSync(path.join(harness.root, "skill-market", "trash", operation.operationId))).toBe(false);
    expect(fs.existsSync(path.join(harness.root, "skill-market", "cache", "official-pilot", "demo-skill"))).toBe(false);
    expect(harness.market.getOperation({ operationId: operation.operationId }).phase).toBe("ready");
  });

  it("restores the skill directory when uninstall catalog commit fails", async () => {
    let failCommit = false;
    const harness = makeMarket(makePackage(), {
      hooks: { beforeCatalogCommit: () => { if (failCommit) throw new Error("catalog write failed"); } },
    });
    await refreshAndInstall(harness);
    harness.skillsStore.setEnabled("demo-skill", true);
    failCommit = true;
    await expect(harness.market.uninstall({ skillId: "demo-skill" })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(harness.skillsStore.get("demo-skill").currentVersion).toBe("1.0.0");
    expect(harness.skillsStore.get("demo-skill").content).toBe(markdown().toString("utf8"));
    const operation = harness.market.listOperations({ skillId: "demo-skill" }).at(-1);
    expect(operation.phase).toBe("failed");
    expect(fs.existsSync(path.join(harness.root, "skill-market", "trash", operation.operationId))).toBe(false);
  });

  it("refuses to uninstall or overwrite local skills", async () => {
    const harness = makeMarket(makePackage());
    harness.skillsStore.create("demo-skill", { name: "Demo", description: "Does a thing", content: "Local body" });
    await harness.market.refreshCatalog({ sourceId: "official-pilot" });
    await expect(harness.market.install({ sourceId: "official-pilot", skillId: "demo-skill", version: "1.0.0" })).rejects.toMatchObject({ code: "SKILL_MARKET_LOCAL_ID_CONFLICT" });
    await expect(harness.market.uninstall({ skillId: "demo-skill" })).rejects.toMatchObject({ code: "SKILL_MARKET_NOT_INSTALLED" });
    expect(harness.skillsStore.get("demo-skill").content).toContain("Local body");
  });
});
