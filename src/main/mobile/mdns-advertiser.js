const os = require("os");
const crypto = require("crypto");

const SERVICE_TYPE = "liancode";
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

const VIRTUAL_INTERFACE_PATTERN = /(vethernet|virtualbox|vbox|vmware|hyper-v|wsl|tailscale|zerotier|wireguard|openvpn|tun|tap|docker|npcap|loopback)/i;
const PRIVATE_IPV4_PATTERN = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** 局域网可达的 IPv4 列表（证书 SAN 要覆盖全部地址，不过滤虚拟网卡） */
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

function isVirtualInterfaceName(name) {
  return VIRTUAL_INTERFACE_PATTERN.test(String(name ?? ""));
}

const OVERLAY_INTERFACE_PATTERN = /(tailscale|zerotier|wireguard|^wg\d|^zt[a-z0-9]|utun)/i;

/** 组网网卡（Tailscale / ZeroTier / WireGuard）上的 IPv4，用来提示用户填远程地址 */
function overlayAddresses() {
  const result = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    if (!OVERLAY_INTERFACE_PATTERN.test(name)) continue;
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) result.push(address.address);
    }
  }
  return result;
}

/**
 * 首选局域网 IPv4 作为二维码 host。
 * 虚拟网卡（Hyper-V/WSL/VMware/VPN）常常排在物理网卡前面，直接取第一个会让手机访问不到，
 * 因此先排除已知虚拟网卡、再优先私有网段地址；找不到就退回回环地址（仅本机联调可用）。
 */
function primaryLanAddress() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        candidates.push({ name, address: address.address });
      }
    }
  }
  const physical = candidates.filter((candidate) => !isVirtualInterfaceName(candidate.name));
  const preferred = physical.find((candidate) => PRIVATE_IPV4_PATTERN.test(candidate.address)) ?? physical[0];
  return (preferred ?? candidates[0])?.address ?? "127.0.0.1";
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
   * @param {{ port: number, scheme?: string, fingerprint?: string | null, remoteHost?: string | null, remotePort?: number | null }} options
   */
  start({ port, scheme = "http", fingerprint = "", remoteHost = null, remotePort = null }) {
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
        ...(remoteHost ? { altHost: remoteHost } : {}),
        ...(remoteHost && remotePort ? { altPort: String(remotePort) } : {}),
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

module.exports = {
  MdnsAdvertiser,
  lanAddresses,
  primaryLanAddress,
  isVirtualInterfaceName,
  overlayAddresses,
  SERVICE_TYPE,
};
