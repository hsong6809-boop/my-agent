const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { ensureMobileCertificate, normalizeHosts, spkiSha256 } = require("../../src/main/mobile/tls-certificate");

const dirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-tls-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("移动端自签证书", () => {
  it("同一 hosts 重复调用复用持久化证书，指纹稳定（重启后已配对手机不失配）", () => {
    const userData = tempDir();
    const first = ensureMobileCertificate({ userData, hosts: ["127.0.0.1"] });
    const second = ensureMobileCertificate({ userData, hosts: ["127.0.0.1"] });
    expect(second.certSha256).toBe(first.certSha256);
    expect(second.cert.toString()).toBe(first.cert.toString());
    expect(spkiSha256(second.cert)).toBe(first.certSha256);
    expect(fs.existsSync(path.join(userData, "runtime", "mobile-tls", "key.pem"))).toBe(true);

    // 证书里必须有合法的 IP SAN：否则 load() 的 checkIP 永远失败，会无限重签
    const parsed = new crypto.X509Certificate(first.cert);
    expect(parsed.checkIP("127.0.0.1")).toBeTruthy();
    expect(parsed.checkHost("localhost")).toBeTruthy();
  });

  it("主机集合变化时只重签证书、复用私钥，指纹保持稳定（不使已配对手机失配）", () => {
    const userData = tempDir();
    const first = ensureMobileCertificate({ userData, hosts: ["127.0.0.1"] });
    const second = ensureMobileCertificate({ userData, hosts: ["127.0.0.1", "192.168.77.77"] });
    // 证书内容更新（SAN 覆盖新 IP），但公钥指纹不变，pin 仍能通过
    expect(second.cert.toString()).not.toBe(first.cert.toString());
    expect(second.key.toString()).toBe(first.key.toString());
    expect(second.certSha256).toBe(first.certSha256);
    const parsed = new crypto.X509Certificate(second.cert);
    expect(parsed.checkIP("192.168.77.77")).toBeTruthy();
  });

  it("私钥缺失时重新生成新密钥并更新指纹（无法再复用）", () => {
    const userData = tempDir();
    const first = ensureMobileCertificate({ userData, hosts: ["127.0.0.1"] });
    fs.rmSync(path.join(userData, "runtime", "mobile-tls", "key.pem"));
    const second = ensureMobileCertificate({ userData, hosts: ["127.0.0.1"] });
    expect(second.certSha256).not.toBe(first.certSha256);
  });

  it("规范化主机名：默认包含 localhost/127.0.0.1 且去重排序", () => {
    expect(normalizeHosts([])).toEqual(["127.0.0.1", "localhost"]);
    expect(normalizeHosts(["192.168.1.5", "localhost", "192.168.1.5"])).toEqual(["127.0.0.1", "192.168.1.5", "localhost"]);
    expect(() => normalizeHosts(["bad host"])).toThrow(/非法/);
  });
});
