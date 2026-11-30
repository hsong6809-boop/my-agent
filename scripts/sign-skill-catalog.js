const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  MAX_CATALOG_BYTES,
  decodeUtf8,
  fail,
  validateArtifact,
  validateCatalog,
  verifyCatalogBytes,
} = require("../src/main/tools/skill-market-validation");

const OFFICIAL_SOURCE_ID = "lian-code-official";
const DEFAULT_CATALOG_PATH = path.resolve(__dirname, "../tools/skill-market/catalog.json");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function readEd25519PrivateKey(privateKeyPath) {
  let bytes;
  try {
    bytes = fs.readFileSync(privateKeyPath);
  } catch (error) {
    if (error.code === "ENOENT") fail("SKILL_MARKET_SIGNING_KEY_MISSING", "私钥文件不存在", 404);
    throw error;
  }
  if (bytes.length > 64 * 1024) fail("SKILL_MARKET_SIGNING_KEY_INVALID", "私钥文件超过大小上限");
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(bytes);
  } catch {
    fail("SKILL_MARKET_SIGNING_KEY_INVALID", "私钥文件不是可解析的私钥");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    fail("SKILL_MARKET_SIGNING_KEY_INVALID", "签名私钥必须是 Ed25519");
  }
  const publicKeyDer = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  if (publicKeyDer.length !== ED25519_SPKI_PREFIX.length + 32
    || !publicKeyDer.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    fail("SKILL_MARKET_SIGNING_KEY_INVALID", "无法提取 Ed25519 公钥");
  }
  return { privateKey, publicKeyHex: publicKeyDer.subarray(-32).toString("hex") };
}

function parseCatalogBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_CATALOG_BYTES) {
    fail("SKILL_MARKET_CATALOG_TOO_LARGE", "目录为空或超过大小上限", 413);
  }
  const text = decodeUtf8(bytes, "SKILL_MARKET_CATALOG_INVALID");
  let catalog;
  try {
    catalog = JSON.parse(text);
  } catch {
    fail("SKILL_MARKET_CATALOG_INVALID", "目录不是有效 JSON");
  }
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    fail("SKILL_MARKET_CATALOG_INVALID", "目录必须是 JSON 对象");
  }
  if (catalog.sourceId !== OFFICIAL_SOURCE_ID) {
    fail("SKILL_MARKET_CATALOG_IDENTITY_INVALID", `目录 sourceId 必须是 ${OFFICIAL_SOURCE_ID}`, 403);
  }
  return catalog;
}

function assertInside(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    fail("SKILL_MARKET_PATH_REJECTED", "制品路径越出目录根目录", 403);
  }
}

function validateLocalArtifacts(catalog, catalogDirectory) {
  const root = fs.realpathSync(catalogDirectory);
  for (const skill of catalog.skills) {
    for (const entry of skill.versions) {
      const relative = path.join("skills", skill.id, "versions", entry.version, "SKILL.md");
      const url = new URL(entry.downloadUrl);
      if (url.pathname !== `/${relative.split(path.sep).join("/")}` || url.search || url.hash) {
        fail("SKILL_MARKET_PATH_REJECTED", "制品 URL 必须对应本地版本路径", 403);
      }
      const artifactPath = path.resolve(catalogDirectory, relative);
      assertInside(root, artifactPath);
      let realArtifactPath;
      try {
        realArtifactPath = fs.realpathSync(artifactPath);
      } catch (error) {
        if (error.code === "ENOENT") fail("SKILL_MARKET_ARTIFACT_MISSING", `制品不存在: ${relative}`, 404);
        throw error;
      }
      assertInside(root, realArtifactPath);
      validateArtifact(fs.readFileSync(realArtifactPath), entry, skill);
    }
  }
}

function sourceForValidation(catalog, publicKeyHex) {
  const firstDownload = catalog.skills.flatMap((skill) => skill.versions)[0]?.downloadUrl;
  const origin = firstDownload ? new URL(firstDownload).origin : "https://pending.invalid";
  return {
    id: OFFICIAL_SOURCE_ID,
    catalogUrl: `${origin}/catalog.json`,
    catalogSignatureUrl: `${origin}/catalog.json.sig`,
    trust: {
      algorithm: "Ed25519",
      keyId: catalog.keyId,
      publicKey: publicKeyHex,
    },
  };
}

function writeAtomic(target, bytes) {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx" });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function signCatalog({ catalogPath, privateKeyPath, outputDirectory }) {
  if (typeof privateKeyPath !== "string" || !privateKeyPath.trim()) {
    fail("SKILL_MARKET_SIGNING_KEY_REQUIRED", "必须显式提供 Ed25519 私钥文件路径");
  }
  const inputPath = path.resolve(catalogPath);
  const catalogDirectory = path.dirname(inputPath);
  const outputRoot = path.resolve(outputDirectory || catalogDirectory);
  const { privateKey, publicKeyHex } = readEd25519PrivateKey(path.resolve(privateKeyPath));
  const catalogBytes = fs.readFileSync(inputPath);
  const catalog = parseCatalogBytes(catalogBytes);
  const source = sourceForValidation(catalog, publicKeyHex);
  validateCatalog(catalog, source);
  validateLocalArtifacts(catalog, catalogDirectory);
  const signature = crypto.sign(null, catalogBytes, privateKey);
  const verified = verifyCatalogBytes(catalogBytes, signature, source);
  const outputCatalogPath = path.join(outputRoot, "catalog.json");
  const outputSignaturePath = path.join(outputRoot, "catalog.json.sig");
  writeAtomic(outputCatalogPath, catalogBytes);
  writeAtomic(outputSignaturePath, signature);
  return {
    ...verified,
    catalog,
    catalogBytes,
    signature,
    publicKeyHex,
    catalogPath: outputCatalogPath,
    signaturePath: outputSignaturePath,
  };
}

function usage() {
  return [
    "Usage: node scripts/sign-skill-catalog.js --catalog <catalog.json> --private-key <private-key.pem> [--output <directory>]",
    "The private key must be supplied explicitly. This script never generates or saves private keys.",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { catalogPath: DEFAULT_CATALOG_PATH };
  const provided = new Set();
  const flags = new Map([["--catalog", "catalogPath"], ["--private-key", "privateKeyPath"], ["--output", "outputDirectory"]]);
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    const field = flags.get(argument);
    if (!field) fail("SKILL_MARKET_SIGNING_INPUT_INVALID", `未知参数: ${argument}`);
    if (provided.has(field)) fail("SKILL_MARKET_SIGNING_INPUT_INVALID", `参数重复: ${argument}`);
    provided.add(field);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail("SKILL_MARKET_SIGNING_INPUT_INVALID", `参数缺少值: ${argument}`);
    options[field] = value;
  }
  if (!options.help && !options.privateKeyPath) fail("SKILL_MARKET_SIGNING_KEY_REQUIRED", "必须通过 --private-key 显式提供私钥文件路径");
  return options;
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      console.log(usage());
      return;
    }
    const result = signCatalog(options);
    console.log(JSON.stringify({
      ok: true,
      catalogPath: result.catalogPath,
      signaturePath: result.signaturePath,
      catalogSha256: result.catalogSha256,
      signatureSha256: result.signatureSha256,
      keyFingerprint: result.keyFingerprint,
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error.code || "INTERNAL_ERROR", error: error.message }, null, 2));
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  OFFICIAL_SOURCE_ID,
  readEd25519PrivateKey,
  signCatalog,
  main,
};
