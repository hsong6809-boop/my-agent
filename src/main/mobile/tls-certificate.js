const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const selfsigned = require("selfsigned");
const { AppError } = require("../lib/errors");

const DEFAULT_HOSTS = Object.freeze(["localhost", "127.0.0.1"]);

function normalizeHosts(hosts) {
  const values = [...new Set([...DEFAULT_HOSTS, ...(hosts ?? [])].map((value) => String(value).trim()).filter(Boolean))];
  if (!values.length || values.some((value) => value.length > 253 || /[\s/\\]/.test(value))) {
    throw new AppError("MOBILE_TLS_HOST_INVALID", "移动端证书主机名非法", { status: 400 });
  }
  return values.sort();
}

function spkiSha256(certOrPublicKey) {
  const publicKey = certOrPublicKey instanceof crypto.X509Certificate
    ? certOrPublicKey.publicKey
    : crypto.createPublicKey(certOrPublicKey);
  return crypto.createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64url");
}

function samePublicKey(left, right) {
  return spkiSha256(left) === spkiSha256(right);
}

function writeAtomic(filePath, content, mode) {
  const temporary = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, content, { mode });
  fs.renameSync(temporary, filePath);
  try { fs.chmodSync(filePath, mode); } catch {}
}

function generate(hosts) {
  // node-forge 的 IP SAN 字段名是 ip（不是 value），写错会生成 "IP Address:<invalid>"，
  // 导致 load() 的 checkIP 永远失败 → 每次启动重签证书、指纹漂移、已配对手机永久失配。
  const altNames = hosts.map((host) => net.isIP(host)
    ? { type: 7, ip: host }
    : { type: 2, value: host });
  const pems = selfsigned.generate([{ name: "commonName", value: "lian-code-mobile" }], {
    keySize: 2048,
    days: 397,
    algorithm: "sha256",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames },
    ],
  });
  return { key: pems.private, cert: pems.cert, certSha256: spkiSha256(pems.cert), hosts };
}

function load(filePath, keyPath, hosts) {
  if (!fs.existsSync(filePath) || !fs.existsSync(keyPath)) return null;
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(filePath));
    const key = fs.readFileSync(keyPath);
    if (!samePublicKey(cert, key)) return null;
    if (Date.parse(cert.validTo) <= Date.now() + 30 * 24 * 60 * 60 * 1000) return null;
    if (hosts.some((host) => !(net.isIP(host) ? cert.checkIP(host) : cert.checkHost(host)))) return null;
    return { key, cert: fs.readFileSync(filePath), certSha256: spkiSha256(cert), hosts };
  } catch {
    return null;
  }
}

function ensureMobileCertificate({ userData, hosts = [] }) {
  if (typeof userData !== "string" || !userData) {
    throw new AppError("MOBILE_TLS_CONFIG_INVALID", "移动端证书需要 userData 路径", { status: 400 });
  }
  const normalizedHosts = normalizeHosts(hosts);
  const directory = path.join(userData, "runtime", "mobile-tls");
  const certPath = path.join(directory, "cert.pem");
  const keyPath = path.join(directory, "key.pem");
  fs.mkdirSync(directory, { recursive: true });
  const existing = load(certPath, keyPath, normalizedHosts);
  if (existing) return existing;
  const created = generate(normalizedHosts);
  writeAtomic(keyPath, created.key, 0o600);
  writeAtomic(certPath, created.cert, 0o644);
  return created;
}

module.exports = { ensureMobileCertificate, normalizeHosts, spkiSha256 };
