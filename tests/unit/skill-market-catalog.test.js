const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  normalizeSources,
  parseSkillMarkdown,
  publicKeyFingerprint,
  validateArtifact,
  validateCatalog,
  verifyCatalogBytes,
} = require("../../src/main/tools/skill-market-validation");
const { signCatalog } = require("../../scripts/sign-skill-catalog");

const repositoryRoot = path.resolve(__dirname, "../..");
const marketRoot = path.join(repositoryRoot, "tools/skill-market");
const scriptPath = path.join(repositoryRoot, "scripts/sign-skill-catalog.js");
const tempDirectories = [];
let signingKey;
let otherKey;

beforeAll(() => {
  signingKey = crypto.generateKeyPairSync("ed25519");
  otherKey = crypto.generateKeyPairSync("ed25519");
});

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-catalog-signing-"));
  tempDirectories.push(directory);
  return directory;
}

function copyMarket() {
  const directory = temporaryDirectory();
  fs.cpSync(marketRoot, directory, { recursive: true });
  return directory;
}

function publicKeyHex(keyPair) {
  return keyPair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
}

function privateKeyPath(keyPair, directory) {
  const file = path.join(directory, "temporary-ed25519-private-key.pem");
  fs.writeFileSync(file, keyPair.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  return file;
}

function configuredSource(keyPair = signingKey) {
  return {
    id: "lian-code-official",
    catalogUrl: "https://pending.invalid/catalog.json",
    catalogSignatureUrl: "https://pending.invalid/catalog.json.sig",
    trust: {
      algorithm: "Ed25519",
      keyId: "lian-code-official-1",
      publicKey: publicKeyHex(keyPair),
    },
  };
}

function catalogFixture() {
  const catalogPath = path.join(marketRoot, "catalog.json");
  return { catalogPath, catalogBytes: fs.readFileSync(catalogPath), catalog: JSON.parse(fs.readFileSync(catalogPath, "utf8")) };
}

function artifactPath(root) {
  return path.join(root, "skills/official-change-review/versions/1.0.0/SKILL.md");
}

function signFixture(keyPair = signingKey) {
  const root = copyMarket();
  const catalogPath = path.join(root, "catalog.json");
  const privateKey = privateKeyPath(keyPair, root);
  const outputDirectory = path.join(root, "signed");
  return {
    root,
    catalogPath,
    outputDirectory,
    result: signCatalog({ catalogPath, privateKeyPath: privateKey, outputDirectory }),
  };
}

describe("official skill market catalog", () => {
  it("keeps the source disabled and rejects pending configuration through normalizeSources", () => {
    const sources = JSON.parse(fs.readFileSync(path.join(marketRoot, "sources.json"), "utf8"));
    expect(sources.sources).toEqual([]);
    expect(sources.pendingSource).toMatchObject({
      id: "lian-code-official",
      enabled: false,
      catalogUrl: null,
      catalogSignatureUrl: null,
      trust: { algorithm: "Ed25519", keyId: "lian-code-official-1", publicKey: null, fingerprint: null },
    });
    expect(JSON.stringify(sources)).not.toMatch(/https?:\/\//);
    expect(normalizeSources({ schemaVersion: 1, sources: sources.sources })).toEqual([]);
    expect(() => normalizeSources(sources)).toThrow(expect.objectContaining({ code: "SKILL_MARKET_SOURCES_INVALID" }));
  });

  it("matches the existing catalog schema and exact Markdown artifact bytes", () => {
    const { catalog, catalogBytes } = catalogFixture();
    expect(validateCatalog(catalog, configuredSource())).toEqual(catalog);
    const skill = catalog.skills[0];
    const entry = skill.versions[0];
    const bytes = fs.readFileSync(artifactPath(marketRoot));
    expect(parseSkillMarkdown(bytes)).toMatchObject({ name: skill.name, description: skill.description });
    expect(validateArtifact(bytes, entry, skill)).toMatchObject({ sha256: entry.sha256, sizeBytes: entry.sizeBytes });
    expect(catalogBytes.length).toBeLessThanOrEqual(1024 * 1024);
  });

  it("signs raw catalog bytes and emits catalog.json plus a 64-byte signature", () => {
    const { result } = signFixture();
    expect(fs.readFileSync(result.catalogPath)).toEqual(result.catalogBytes);
    expect(fs.readFileSync(result.signaturePath)).toEqual(result.signature);
    expect(result.signature).toHaveLength(64);
    expect(crypto.verify(null, result.catalogBytes, signingKey.publicKey, result.signature)).toBe(true);
    expect(verifyCatalogBytes(result.catalogBytes, result.signature, configuredSource())).toMatchObject({
      catalog: result.catalog,
      catalogSha256: crypto.createHash("sha256").update(result.catalogBytes).digest("hex"),
      keyFingerprint: publicKeyFingerprint(publicKeyHex(signingKey)),
    });
  });

  it("rejects a catalog changed after signing, including whitespace-only tampering", () => {
    const { result } = signFixture();
    const tampered = Buffer.concat([result.catalogBytes, Buffer.from("\n")]);
    expect(() => verifyCatalogBytes(tampered, result.signature, configuredSource())).toThrow(
      expect.objectContaining({ code: "SKILL_MARKET_SIGNATURE_INVALID" }),
    );
  });

  it("rejects a signature made with the wrong private key", () => {
    const { result } = signFixture(otherKey);
    expect(() => verifyCatalogBytes(result.catalogBytes, result.signature, configuredSource(signingKey))).toThrow(
      expect.objectContaining({ code: "SKILL_MARKET_SIGNATURE_INVALID" }),
    );
  });

  it("refuses to sign when the declared artifact is missing", () => {
    const root = copyMarket();
    fs.rmSync(artifactPath(root));
    const outputDirectory = path.join(root, "signed");
    expect(() => signCatalog({
      catalogPath: path.join(root, "catalog.json"),
      privateKeyPath: privateKeyPath(signingKey, root),
      outputDirectory,
    })).toThrow(expect.objectContaining({ code: "SKILL_MARKET_ARTIFACT_MISSING" }));
    expect(fs.existsSync(path.join(outputDirectory, "catalog.json"))).toBe(false);
    expect(fs.existsSync(path.join(outputDirectory, "catalog.json.sig"))).toBe(false);
  });

  it("refuses an artifact whose bytes changed but whose size still matches", () => {
    const root = copyMarket();
    const file = artifactPath(root);
    const changed = fs.readFileSync(file, "utf8").replace("只读取与变更有关", "只改写与变更有关");
    expect(Buffer.byteLength(changed)).toBe(fs.statSync(file).size);
    fs.writeFileSync(file, changed);
    expect(() => signCatalog({
      catalogPath: path.join(root, "catalog.json"),
      privateKeyPath: privateKeyPath(signingKey, root),
      outputDirectory: path.join(root, "signed"),
    })).toThrow(expect.objectContaining({ code: "SKILL_MARKET_ARTIFACT_HASH_MISMATCH" }));
  });

  it("refuses an artifact whose size no longer matches the catalog", () => {
    const root = copyMarket();
    fs.appendFileSync(artifactPath(root), "\n");
    expect(() => signCatalog({
      catalogPath: path.join(root, "catalog.json"),
      privateKeyPath: privateKeyPath(signingKey, root),
      outputDirectory: path.join(root, "signed"),
    })).toThrow(expect.objectContaining({ code: "SKILL_MARKET_ARTIFACT_SIZE_MISMATCH" }));
  });

  it("requires an explicit private key path on the command line", () => {
    const root = copyMarket();
    const outputDirectory = path.join(root, "signed");
    const missingKey = spawnSync(process.execPath, [scriptPath, "--catalog", path.join(root, "catalog.json"), "--output", outputDirectory], {
      cwd: repositoryRoot,
      encoding: "utf8",
    });
    expect(missingKey.status).toBe(1);
    expect(JSON.parse(missingKey.stderr)).toMatchObject({ ok: false, code: "SKILL_MARKET_SIGNING_KEY_REQUIRED" });
    expect(fs.existsSync(outputDirectory)).toBe(false);

    const signed = spawnSync(process.execPath, [
      scriptPath,
      "--catalog", path.join(root, "catalog.json"),
      "--private-key", privateKeyPath(signingKey, root),
      "--output", outputDirectory,
    ], { cwd: repositoryRoot, encoding: "utf8" });
    expect(signed.status).toBe(0);
    expect(JSON.parse(signed.stdout)).toMatchObject({ ok: true, signaturePath: path.join(outputDirectory, "catalog.json.sig") });
    const catalogBytes = fs.readFileSync(path.join(outputDirectory, "catalog.json"));
    const signature = fs.readFileSync(path.join(outputDirectory, "catalog.json.sig"));
    expect(verifyCatalogBytes(catalogBytes, signature, configuredSource()).catalog.sourceId).toBe("lian-code-official");
  });
});
