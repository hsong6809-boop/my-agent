const net = require("net");

// 与 Android QrParser 保持一致：IPv4 或 DNS 名，不允许空白、路径、端口内嵌
const HOST_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;

/**
 * 规范化“远程 / 组网地址”（Tailscale、ZeroTier、WireGuard 的 IP 或 MagicDNS 域名）。
 * - 空值返回 ""（表示未配置）
 * - 非法值返回 null，由调用方决定报错
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeRemoteHost(value) {
  if (value === undefined || value === null) return "";
  const host = String(value).trim();
  if (!host) return "";
  if (host.length > 253 || !HOST_PATTERN.test(host)) return null;
  // 纯数字点分形式必须是合法 IP，避免把 999.1.1.1 之类写进二维码
  if (/^\d+(\.\d+)*$/.test(host) && net.isIP(host) === 0) return null;
  return host;
}

module.exports = { normalizeRemoteHost, HOST_PATTERN };
