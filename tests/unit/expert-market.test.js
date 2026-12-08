const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { ExpertStore } = require("../../src/main/experts/store");
const { ExpertMarket } = require("../../src/main/experts/market");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-expert-market-"));
  tempDirs.push(dir);
  return dir;
}

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { publicKeyHex: raw, privateKey };
}

function expertArtifact(id, version, persona) {
  return {
    id,
    name: "市场专家",
    description: "来自测试市场",
    category: "general",
    persona,
    knowledge: [{ name: "说明", content: "这是市场安装的专家。" }],
    skills: [],
    tools: { allow: ["read"], deny: [] },
    model: null,
    outputContract: "先给结论。",
    enabled: true,
    version,
    // 导出文件可能带本地来源；市场安装必须覆盖为 market，否则卸载/回滚会拒绝。
    source: { type: "local" },
  };
}

function catalogFor(sourceId, keyId, sequence, entries) {
  return {
    schemaVersion: 1,
    sourceId,
    keyId,
    sequence,
    issuedAt: "2026-12-07T00:00:00Z",
    experts: entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      versions: entry.versions,
    })),
    revocations: [],
  };
}

function setup({ tamper = false } = {}) {
  const root = tempDir();
  const store = new ExpertStore({ root: path.join(root, "experts") });
  const { publicKeyHex, privateKey } = keypair();
  const origin = "https://market.example.com";
  const files = new Map();
  const fetchImpl = async (url) => {
    const bytes = files.get(String(url));
    if (!bytes) return { status: 404, headers: {}, body: Buffer.from("") };
    return { status: 200, headers: { "content-length": String(bytes.length) }, body: bytes };
  };
  const dnsLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const source = {
    id: "official",
    catalogUrl: `${origin}/catalog.json`,
    catalogSignatureUrl: `${origin}/catalog.json.sig`,
    trust: { algorithm: "Ed25519", keyId: "test-key", publicKey: publicKeyHex },
  };

  const publish = (catalog, artifacts) => {
    const signedBytes = Buffer.from(JSON.stringify(catalog), "utf8");
    const bytes = tamper ? Buffer.concat([signedBytes, Buffer.from(" ", "utf8")]) : signedBytes;
    const signature = crypto.sign(null, signedBytes, privateKey);
    files.set(source.catalogUrl, bytes);
    files.set(source.catalogSignatureUrl, signature);
    for (const [name, artifact] of Object.entries(artifacts)) {
      const artifactBytes = Buffer.from(JSON.stringify(artifact), "utf8");
      files.set(`${origin}/${name}.json`, artifactBytes);
      files.set(`${origin}/${name}.json.sha`, artifactBytes);
    }
    return artifacts;
  };

  const artifactVersion = (id, version, persona, urlName) => {
    const artifact = expertArtifact(id, version, persona);
    const bytes = Buffer.from(JSON.stringify(artifact), "utf8");
    return {
      entry: {
        version,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.length,
        downloadUrl: `${origin}/${urlName}.json`,
      },
      bytes,
    };
  };

  const market = new ExpertMarket({
    root: path.join(root, "experts"),
    store,
    enabled: true,
    sources: [source],
    fetchImpl,
    dnsLookup,
    refreshEngine: async () => {},
  });
  return { root, store, market, publish, artifactVersion, origin, files };
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("ExpertMarket", () => {
  it("verifies a signed catalog, installs, updates, rolls back and uninstalls", async () => {
    const { store, market, publish, artifactVersion, files, origin } = setup();
    const v100 = artifactVersion("market-expert", "1.0.0", "旧版人设", "expert-1.0.0");
    files.set(`${origin}/expert-1.0.0.json`, v100.bytes);
    publish(catalogFor("official", "test-key", 0, [{
      id: "market-expert",
      name: "市场专家",
      description: "来自测试市场",
      versions: [v100.entry],
    }]), {});

    const catalog = await market.catalog("official");
    expect(catalog.experts[0].id).toBe("market-expert");

    const installed = await market.install({ sourceId: "official", expertId: "market-expert", version: "1.0.0" });
    expect(installed.phase).toBe("ready");
    expect(store.get("market-expert").version).toBe("1.0.0");
    expect(store.get("market-expert").source.type).toBe("market");
    expect(store.get("market-expert").persona).toContain("旧版人设");

    // 发布 1.0.1，update 取最新版本
    const v101 = artifactVersion("market-expert", "1.0.1", "新版人设", "expert-1.0.1");
    files.set(`${origin}/expert-1.0.1.json`, v101.bytes);
    publish(catalogFor("official", "test-key", 1, [{
      id: "market-expert",
      name: "市场专家",
      description: "来自测试市场",
      versions: [v100.entry, v101.entry],
    }]), {});
    const updated = await market.update({ sourceId: "official", expertId: "market-expert" });
    expect(updated.phase).toBe("ready");
    expect(store.get("market-expert").version).toBe("1.0.1");
    expect(store.get("market-expert").persona).toContain("新版人设");

    const rolledBack = await market.rollback({ expertId: "market-expert", version: "1.0.0" });
    expect(rolledBack.phase).toBe("ready");
    expect(store.get("market-expert").version).toBe("1.0.0");
    expect(store.get("market-expert").persona).toContain("旧版人设");

    const removed = await market.uninstall({ expertId: "market-expert" });
    expect(removed.phase).toBe("ready");
    expect(store.list().some((item) => item.id === "market-expert")).toBe(false);
  });

  it("rejects a tampered catalog signature", async () => {
    const { market, publish, artifactVersion, files, origin } = setup({ tamper: true });
    const v = artifactVersion("market-expert", "1.0.0", "x", "expert-1.0.0");
    files.set(`${origin}/expert-1.0.0.json`, v.bytes);
    publish(catalogFor("official", "test-key", 0, [{
      id: "market-expert",
      name: "市场专家",
      description: "来自测试市场",
      versions: [v.entry],
    }]), {});
    await expect(market.catalog("official")).rejects.toMatchObject({ code: /EXPERT_MARKET_SIGNATURE_INVALID|SKILL_MARKET_SIGNATURE_INVALID/ });
  });

  it("refuses stale catalog sequences", async () => {
    const { market, publish, artifactVersion, files, origin } = setup();
    const v = artifactVersion("market-expert", "1.0.0", "x", "expert-1.0.0");
    files.set(`${origin}/expert-1.0.0.json`, v.bytes);
    const entry = {
      id: "market-expert",
      name: "市场专家",
      description: "来自测试市场",
      versions: [v.entry],
    };
    publish(catalogFor("official", "test-key", 2, [entry]), {});
    await market.catalog("official");
    publish(catalogFor("official", "test-key", 1, [entry]), {});
    await expect(market.catalog("official")).rejects.toMatchObject({ code: "EXPERT_MARKET_CATALOG_ROLLBACK" });
  });
});
