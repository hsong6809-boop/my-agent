const crypto = require("crypto");
const Ajv = require("ajv").default;
const { AppError } = require("../lib/errors");

const MAX_ARTIFACT_BYTES = 512 * 1024;
const MAX_CATALOG_BYTES = 1024 * 1024;
const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const phases = new Set([
  "queued",
  "downloading",
  "verifying",
  "staging",
  "ready_to_commit",
  "committing",
  "committed",
  "refreshing_engine",
  "ready",
  "recovering",
  "failed",
]);

function fail(code, message, status = 400, details) {
  throw new AppError(code, message, { status, details });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasControlCharacters(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function assertExactKeys(value, allowed, code = "SKILL_MARKET_INPUT_INVALID") {
  if (!isPlainObject(value)) fail(code, "参数必须是对象");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(code, `不允许的字段: ${key}`);
  }
}

function assertSegment(value, kind = "id") {
  const pattern = kind === "version" ? VERSION_PATTERN : kind === "operationId" ? OPERATION_ID_PATTERN : ID_PATTERN;
  if (typeof value !== "string" || !pattern.test(value) || value.length > (kind === "version" ? 32 : 64)
    || value.includes("..") || value.includes("/") || value.includes("\\") || value.includes(":")
    || hasControlCharacters(value) || RESERVED_NAMES.test(value) || /[. ]$/.test(value)) {
    fail(kind === "version" ? "SKILL_MARKET_VERSION_INVALID" : "SKILL_MARKET_PATH_REJECTED", `${kind} 不合法`);
  }
  return value;
}

function assertSourceId(value) {
  return assertSegment(value, "sourceId");
}

function assertSkillId(value) {
  return assertSegment(value, "skillId");
}

function assertVersion(value) {
  return assertSegment(value, "version");
}

function assertOperationId(value) {
  return assertSegment(value, "operationId");
}

function compareVersions(left, right) {
  const a = assertVersion(left).split(".").map((part) => BigInt(part));
  const b = assertVersion(right).split(".").map((part) => BigInt(part));
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function validateHttpsUrl(value, code = "SKILL_MARKET_URL_INVALID") {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(code, "URL 不合法");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
    fail(code, "只允许无凭证的 HTTPS URL");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")
    || hostname.endsWith(".internal") || hostname === "metadata" || hostname === "metadata.google.internal") {
    fail(code, "URL 目标被 SSRF 策略禁止", 403);
  }
  return parsed;
}

function normalizePublicKey(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    fail("SKILL_MARKET_KEY_INVALID", "Ed25519 公钥必须是 32 字节小写十六进制");
  }
  return value;
}

function publicKeyFingerprint(publicKey) {
  return crypto.createHash("sha256").update(Buffer.from(publicKey, "hex")).digest("hex");
}

function createEd25519PublicKey(publicKey) {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(normalizePublicKey(publicKey), "hex")]),
    format: "der",
    type: "spki",
  });
}

function normalizeSources(input) {
  let sources = input;
  if (isPlainObject(input)) {
    assertExactKeys(input, ["schemaVersion", "sources"], "SKILL_MARKET_SOURCES_INVALID");
    if (input.schemaVersion !== 1) fail("SKILL_MARKET_SOURCES_INVALID", "官方源清单 schemaVersion 不合法");
    sources = input.sources;
  }
  if (!Array.isArray(sources) || sources.length > 16) {
    fail("SKILL_MARKET_SOURCES_INVALID", "官方源清单必须是数组且不超过 16 项");
  }
  const ids = new Set();
  return sources.map((source) => {
    assertExactKeys(source, ["id", "catalogUrl", "catalogSignatureUrl", "trust"], "SKILL_MARKET_SOURCES_INVALID");
    const id = assertSourceId(source.id);
    if (ids.has(id)) fail("SKILL_MARKET_SOURCES_INVALID", "官方源 ID 重复");
    ids.add(id);
    const catalogUrl = validateHttpsUrl(source.catalogUrl, "SKILL_MARKET_SOURCES_INVALID");
    const catalogSignatureUrl = validateHttpsUrl(source.catalogSignatureUrl, "SKILL_MARKET_SOURCES_INVALID");
    if (catalogUrl.origin !== catalogSignatureUrl.origin) {
      fail("SKILL_MARKET_SOURCES_INVALID", "目录与签名必须位于同一官方信任域");
    }
    assertExactKeys(source.trust, ["algorithm", "keyId", "publicKey"], "SKILL_MARKET_SOURCES_INVALID");
    if (source.trust.algorithm !== "Ed25519" || typeof source.trust.keyId !== "string" || !KEY_ID_PATTERN.test(source.trust.keyId)) {
      fail("SKILL_MARKET_SOURCES_INVALID", "官方源签名信任配置不合法");
    }
    const publicKey = normalizePublicKey(source.trust.publicKey);
    return {
      id,
      catalogUrl: catalogUrl.toString(),
      catalogSignatureUrl: catalogSignatureUrl.toString(),
      trust: {
        algorithm: "Ed25519",
        keyId: source.trust.keyId,
        publicKey,
      },
    };
  });
}

const singleLine = { type: "string", minLength: 1, maxLength: 1024, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$" };
const catalogSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "sourceId", "keyId", "sequence", "issuedAt", "skills", "revocations"],
  properties: {
    schemaVersion: { const: 1 },
    sourceId: { type: "string", pattern: ID_PATTERN.source, maxLength: 64 },
    keyId: { type: "string", pattern: KEY_ID_PATTERN.source, maxLength: 128 },
    sequence: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    issuedAt: { type: "string", maxLength: 40, pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$" },
    skills: {
      type: "array",
      maxItems: 1000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "name", "description", "versions"],
        properties: {
          id: { type: "string", pattern: ID_PATTERN.source, maxLength: 64 },
          name: { ...singleLine, maxLength: 64 },
          description: singleLine,
          versions: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["version", "sha256", "sizeBytes", "downloadUrl"],
              properties: {
                version: { type: "string", pattern: VERSION_PATTERN.source, maxLength: 32 },
                sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
                sizeBytes: { type: "integer", minimum: 1, maximum: MAX_ARTIFACT_BYTES },
                downloadUrl: { type: "string", minLength: 1, maxLength: 2048, pattern: "^https://[^\\s]+$" },
              },
            },
          },
        },
      },
    },
    revocations: {
      type: "array",
      maxItems: 5000,
      items: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "skillId"],
            properties: {
              type: { const: "skill" },
              skillId: { type: "string", pattern: ID_PATTERN.source, maxLength: 64 },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "skillId", "version"],
            properties: {
              type: { const: "version" },
              skillId: { type: "string", pattern: ID_PATTERN.source, maxLength: 64 },
              version: { type: "string", pattern: VERSION_PATTERN.source, maxLength: 32 },
            },
          },
        ],
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true, strict: true, strictSchema: true, strictTypes: true, ownProperties: true });
const validateCatalogSchema = ajv.compile(catalogSchema);

function decodeUtf8(bytes, code = "SKILL_MARKET_UTF8_INVALID") {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail(code, "内容不是合法 UTF-8", 400);
  }
}

function validateCatalog(catalog, source) {
  if (!validateCatalogSchema(catalog)) {
    fail("SKILL_MARKET_CATALOG_SCHEMA_INVALID", "目录未通过严格 schema 校验", 400, validateCatalogSchema.errors);
  }
  if (catalog.sourceId !== source.id || catalog.keyId !== source.trust.keyId) {
    fail("SKILL_MARKET_CATALOG_IDENTITY_INVALID", "目录 sourceId 或 keyId 与官方信任配置不匹配", 403);
  }
  const origin = new URL(source.catalogUrl).origin;
  const skillIds = new Set();
  for (const skill of catalog.skills) {
    if (skillIds.has(skill.id)) fail("SKILL_MARKET_CATALOG_SCHEMA_INVALID", "目录包含重复 skillId");
    skillIds.add(skill.id);
    if (!skill.name.trim() || !skill.description.trim()) fail("SKILL_MARKET_CATALOG_SCHEMA_INVALID", "目录名称或描述为空");
    const versions = new Set();
    for (const entry of skill.versions) {
      if (versions.has(entry.version)) fail("SKILL_MARKET_CATALOG_SCHEMA_INVALID", "目录包含重复版本");
      versions.add(entry.version);
      const downloadUrl = validateHttpsUrl(entry.downloadUrl);
      if (downloadUrl.origin !== origin) fail("SKILL_MARKET_DOWNLOAD_DOMAIN_INVALID", "制品地址不在官方信任域", 403);
    }
  }
  const revokedSkills = new Set();
  const revokedVersions = new Set();
  for (const item of catalog.revocations) {
    const key = item.type === "skill" ? item.skillId : `${item.skillId}@${item.version}`;
    const target = item.type === "skill" ? revokedSkills : revokedVersions;
    if (target.has(key)) fail("SKILL_MARKET_CATALOG_SCHEMA_INVALID", "目录包含重复撤销项");
    target.add(key);
  }
  return catalog;
}

function verifyCatalogBytes(bytes, signature, source) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_CATALOG_BYTES) {
    fail("SKILL_MARKET_CATALOG_TOO_LARGE", "目录超过大小上限", 413);
  }
  if (!Buffer.isBuffer(signature) || signature.length !== 64) {
    fail("SKILL_MARKET_SIGNATURE_INVALID", "Ed25519 签名必须是 64 字节原始签名");
  }
  let valid = false;
  try {
    valid = crypto.verify(null, bytes, createEd25519PublicKey(source.trust.publicKey), signature);
  } catch {
    valid = false;
  }
  if (!valid) fail("SKILL_MARKET_SIGNATURE_INVALID", "目录签名验证失败", 403);
  const text = decodeUtf8(bytes, "SKILL_MARKET_CATALOG_INVALID");
  let catalog;
  try {
    catalog = JSON.parse(text);
  } catch {
    fail("SKILL_MARKET_CATALOG_INVALID", "目录不是有效 JSON");
  }
  validateCatalog(catalog, source);
  return {
    catalog,
    catalogSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    signatureSha256: crypto.createHash("sha256").update(signature).digest("hex"),
    keyFingerprint: publicKeyFingerprint(source.trust.publicKey),
  };
}

function assertCatalogVersionHashes(catalog, previousCatalog) {
  if (!previousCatalog) return;
  const previous = new Map();
  for (const skill of previousCatalog.skills) {
    for (const entry of skill.versions) previous.set(`${skill.id}@${entry.version}`, entry.sha256);
  }
  for (const skill of catalog.skills) {
    for (const entry of skill.versions) {
      const key = `${skill.id}@${entry.version}`;
      if (previous.has(key) && previous.get(key) !== entry.sha256) {
        fail("SKILL_MARKET_VERSION_HASH_CONFLICT", "同一版本出现了不同 SHA-256", 409);
      }
    }
  }
}

function parseFrontmatterValue(raw, field) {
  const value = raw.trim();
  if (!value) fail("SKILL_MARKET_FRONTMATTER_INVALID", `${field} 不能为空`);
  if (value.startsWith('"')) {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      fail("SKILL_MARKET_FRONTMATTER_INVALID", `${field} 不是合法单行字符串`);
    }
    if (typeof parsed !== "string" || !parsed.trim() || /[\r\n]/.test(parsed)) fail("SKILL_MARKET_FRONTMATTER_INVALID", `${field} 必须是单行非空字符串`);
    return parsed;
  }
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'") || value.slice(1, -1).includes("'")) {
      fail("SKILL_MARKET_FRONTMATTER_INVALID", `${field} 不是合法单行字符串`);
    }
    const parsed = value.slice(1, -1);
    if (!parsed.trim()) fail("SKILL_MARKET_FRONTMATTER_INVALID", `${field} 不能为空`);
    return parsed;
  }
  if ("|>&*![]{},#@`".includes(value[0])) fail("SKILL_MARKET_FRONTMATTER_INVALID", `${field} 不是普通单行值`);
  return value;
}

function parseSkillMarkdown(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) fail("SKILL_MARKET_ARTIFACT_INVALID", "制品必须是字节");
  const buffer = Buffer.from(bytes);
  if (buffer.length > MAX_ARTIFACT_BYTES) fail("SKILL_MARKET_ARTIFACT_TOO_LARGE", "SKILL.md 超过 512 KiB", 413);
  const text = decodeUtf8(buffer, "SKILL_MARKET_UTF8_INVALID");
  if (hasControlCharacters(text)) fail("SKILL_MARKET_FRONTMATTER_INVALID", "SKILL.md 包含控制字符");
  if (text.startsWith("\uFEFF")) fail("SKILL_MARKET_FRONTMATTER_INVALID", "SKILL.md 不允许 BOM");
  const firstLineEnd = text.indexOf("\n");
  if (firstLineEnd === -1 || text.slice(0, firstLineEnd).replace(/\r$/, "") !== "---") {
    fail("SKILL_MARKET_FRONTMATTER_INVALID", "SKILL.md 必须以 frontmatter 开始");
  }
  const headerStart = firstLineEnd + 1;
  let cursor = headerStart;
  let closing = -1;
  const lines = [];
  while (cursor <= text.length) {
    const end = text.indexOf("\n", cursor);
    const lineEnd = end === -1 ? text.length : end;
    const line = text.slice(cursor, lineEnd).replace(/\r$/, "");
    if (line === "---") {
      closing = end === -1 ? text.length : end + 1;
      break;
    }
    lines.push(line);
    if (end === -1) break;
    cursor = end + 1;
  }
  if (closing === -1) fail("SKILL_MARKET_FRONTMATTER_INVALID", "SKILL.md 缺少 frontmatter 结束标记");
  const fields = {};
  for (const line of lines) {
    const match = /^(name|description):[ \t]*(.*)$/.exec(line);
    if (!match) fail("SKILL_MARKET_FRONTMATTER_INVALID", "frontmatter 包含未知、重复、缩进或多行字段");
    if (Object.hasOwn(fields, match[1])) fail("SKILL_MARKET_FRONTMATTER_INVALID", `frontmatter 字段重复: ${match[1]}`);
    fields[match[1]] = parseFrontmatterValue(match[2], match[1]);
  }
  if (!Object.hasOwn(fields, "name") || !Object.hasOwn(fields, "description")) {
    fail("SKILL_MARKET_FRONTMATTER_INVALID", "frontmatter 必须且只能包含 name 和 description");
  }
  if (fields.name.length > 64 || fields.description.length > 1024) {
    fail("SKILL_MARKET_FRONTMATTER_INVALID", "frontmatter 字段超长");
  }
  const body = text.slice(closing);
  if (!body.trim()) fail("SKILL_MARKET_FRONTMATTER_INVALID", "SKILL.md body 不能为空");
  return { name: fields.name, description: fields.description, body, text };
}

function validateArtifact(bytes, entry, skill) {
  if (bytes.length > MAX_ARTIFACT_BYTES) fail("SKILL_MARKET_ARTIFACT_TOO_LARGE", "SKILL.md 超过 512 KiB", 413);
  if (bytes.length !== entry.sizeBytes) fail("SKILL_MARKET_ARTIFACT_SIZE_MISMATCH", "SKILL.md 大小与目录不一致", 409);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== entry.sha256) fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "SKILL.md SHA-256 与目录不一致", 409);
  const parsed = parseSkillMarkdown(bytes);
  if (parsed.name !== skill.name || parsed.description !== skill.description) {
    fail("SKILL_MARKET_FRONTMATTER_MISMATCH", "frontmatter 与目录元数据不一致", 409);
  }
  return { ...parsed, sha256, sizeBytes: bytes.length };
}

function findCatalogVersion(catalog, skillId, version) {
  if (catalog.revocations.some((item) => item.type === "skill" && item.skillId === skillId)) {
    fail("SKILL_MARKET_REVOKED", "该 Skill 已被官方源撤销", 403);
  }
  if (catalog.revocations.some((item) => item.type === "version" && item.skillId === skillId && item.version === version)) {
    fail("SKILL_MARKET_REVOKED", "该版本已被官方源撤销", 403);
  }
  const skill = catalog.skills.find((item) => item.id === skillId);
  if (!skill) fail("SKILL_MARKET_SKILL_NOT_FOUND", "官方目录中不存在该 Skill", 404);
  const entry = skill.versions.find((item) => item.version === version);
  if (!entry) fail("SKILL_MARKET_VERSION_NOT_FOUND", "官方目录中不存在该版本", 404);
  return { skill, entry };
}

function publicCatalog(catalog, source) {
  return {
    schemaVersion: 1,
    sourceId: source.id,
    keyId: source.trust.keyId,
    keyFingerprint: publicKeyFingerprint(source.trust.publicKey),
    sequence: catalog.sequence,
    issuedAt: catalog.issuedAt,
    revocations: structuredClone(catalog.revocations),
    skills: catalog.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      revoked: catalog.revocations.some((item) => item.type === "skill" && item.skillId === skill.id),
      versions: skill.versions.map((entry) => ({
        version: entry.version,
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
        revoked: catalog.revocations.some((item) => item.type === "version" && item.skillId === skill.id && item.version === entry.version),
      })),
    })),
  };
}

module.exports = {
  MAX_ARTIFACT_BYTES,
  MAX_CATALOG_BYTES,
  ID_PATTERN,
  VERSION_PATTERN,
  OPERATION_ID_PATTERN,
  phases,
  fail,
  isPlainObject,
  assertExactKeys,
  assertSegment,
  assertSourceId,
  assertSkillId,
  assertVersion,
  assertOperationId,
  compareVersions,
  validateHttpsUrl,
  normalizePublicKey,
  publicKeyFingerprint,
  normalizeSources,
  catalogSchema,
  decodeUtf8,
  validateCatalog,
  verifyCatalogBytes,
  assertCatalogVersionHashes,
  parseSkillMarkdown,
  validateArtifact,
  findCatalogVersion,
  publicCatalog,
};
