const os = require("os");
const crypto = require("crypto");

const SERVICE_TYPE = "liancode";
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** 局域网可达的 IPv4 列表（排除回环与虚拟网卡常见段不做过滤，交给手机端展示） */
function lanAddresses() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) result.push(address.address);
    }
  }
  return result;
}

/** 首选局域网 IPv4：找不到就退回回环地址（仅本机联调可用） */
function primaryLanAddress() {
  return lanAddresses()[0] ?? "127.0.0.1";
}

function defaultBonjourFactory() {
  const { Bonjour } = require("bonjour-service");
  return new Bonjour();
}

/**
 * mDNS 广播：让手机在同一局域网内自动发现 Lian code 桌面端。
 * 服务类型 _liancode._tcp，TXT 带主机标识、协议版本与证书指纹。
 */
class MdnsAdvertiser {
  /**
   * @param {{ logger?: *, bonjourFactory?: () => * }} [options]
   */
  constructor({ logger = silentLogger, bonjourFactory = defaultBonjourFactory } = {}) {
    this.logger = logger;
    this.bonjourFactory = bonjourFactory;
    this.bonjour = null;
    this.service = null;
  }

  get active() {
    return Boolean(this.service);
  }

  /**
   * @param {{ port: number, scheme?: string, fingerprint?: string | null }} options
   */
  start({ port, scheme = "http", fingerprint = "" }) {
    this.stop();
    if (!port || this.service) return;
    const hostname = os.hostname().replace(/\.$/, "");
    const hostId = crypto.createHash("sha1").update(hostname).digest("hex").slice(0, 12);
    this.bonjour = this.bonjourFactory();
    // v2 TXT 携带传输协议与证书 SPKI SHA-256 指纹，手机端发现服务时即可做指纹绑定校验。
    this.service = this.bonjour.publish({
      name: `Lian code @ ${hostname}`,
      type: SERVICE_TYPE,
      port,
      txt: {
        v: "2",
        id: hostId,
        host: hostname,
        scheme,
        ...(fingerprint ? { fp: fingerprint } : {}),
      },
    });
    this.service.on("error", (err) => {
      this.logger.warn("mdns advertise error", {
        event: "mobile.mdns_error",
        error: String(err?.message ?? err),
      });
    });
    this.logger.info("mdns advertise started", {
      event: "mobile.mdns_started",
      port,
      name: `Lian code @ ${hostname}`,
      addresses: lanAddresses(),
    });
  }

  stop() {
    if (this.service) {
      try {
        this.service.stop();
      } catch {}
      this.service = null;
    }
    if (this.bonjour) {
      try {
        this.bonjour.destroy();
      } catch {}
      this.bonjour = null;
    }
  }
}

module.exports = { MdnsAdvertiser, lanAddresses, primaryLanAddress, SERVICE_TYPE };
