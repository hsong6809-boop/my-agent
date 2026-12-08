const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const selfsigned = require("selfsigned");
const { AppError } = require("../lib/errors");

const DEFAULT_HOSTS = Object.freeze(["localhost", "127.0.0.1"]);
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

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

/**
 * 用固定私钥签发证书。
 *
 * 指纹 pin 的是证书的公钥（SPKI SHA-256），不是证书本身。因此换 IP / 续期时
 * 只重签证书、复用同一把私钥，指纹就保持不变，已配对手机不会失配；
 * 若每次都生成新密钥，DHCP 换网段或多出虚拟网卡都会让已配对设备永久握手失败。
 *
 * @param {string[]} hosts
 * @param {string | Buffer | null} [privateKeyPem]
 */
function generate(hosts, privateKeyPem = null) {
  // node-forge 的 IP SAN 字段名是 ip（不是 value），写错会生成 "IP Address:<invalid>"，
  // 导致 checkIP 永远失败 → 每次启动重签证书。
  const altNames = hosts.map((host) => net.isIP(host)
    ? { type: 7, ip: host }
    : { type: 2, value: host });
  // selfsigned 复用密钥需要同时提供私钥和公钥 PEM；公钥可由私钥推导。
  const keyPair = privateKeyPem
    ? {
      privateKey: privateKeyPem.toString(),
      publicKey: crypto.createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }),
    }
    : undefined;
  const pems = selfsigned.generate([{ name: "commonName", value: "lian-code-mobile" }], {
    keySize: 2048,
    days: 397,
    algorithm: "sha256",
    ...(keyPair ? { keyPair } : {}),
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames },
    ],
  });
  return { key: pems.private, cert: pems.cert, certSha256: spkiSha256(pems.cert), hosts };
}

/** @returns {{ cert: crypto.X509Certificate, key: Buffer, keyPem: Buffer } | null} */
function inspect(filePath, keyPath) {
  if (!fs.existsSync(filePath) || !fs.existsSync(keyPath)) return null;
  try {
    const certPem = fs.readFileSync(filePath);
    const key = fs.readFileSync(keyPath);
    const cert = new crypto.X509Certificate(certPem);
    if (!samePublicKey(cert, key)) return null;
    return { cert, key, keyPem: key };
  } catch {
    return null;
  }
}

function covers(cert, hosts) {
  return hosts.every((host) => (net.isIP(host) ? cert.checkIP(host) : cert.checkHost(host)));
}

function shouldRenew(existing, hosts) {
  if (!existing) return true;
  if (Date.parse(existing.cert.validTo) <= Date.now() + RENEW_BEFORE_MS) return true;
  // SAN 变化（如换了局域网 IP）只触发重签，私钥保持不变 → 指纹稳定。
  return !covers(existing.cert, hosts);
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
  const existing = inspect(certPath, keyPath);
  if (!shouldRenew(existing, normalizedHosts)) {
    return { key: existing.key, cert: fs.readFileSync(certPath), certSha256: spkiSha256(existing.cert), hosts: normalizedHosts };
  }
  // 复用已有私钥重签，保证 SPKI 指纹不变；私钥缺失/损坏时才生成新密钥。
  const created = generate(normalizedHosts, existing?.keyPem ?? null);
  writeAtomic(keyPath, created.key, 0o600);
  writeAtomic(certPath, created.cert, 0o644);
  return created;
}

module.exports = { ensureMobileCertificate, normalizeHosts, spkiSha256 };
