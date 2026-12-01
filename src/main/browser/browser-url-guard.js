const dns = require("dns");
const net = require("net");
const { promisify } = require("util");
const { AppError } = require("../lib/errors");
const { assertPublicAddress } = require("../tools/http-connector");

const lookupDns = promisify(dns.lookup);
const securedGuests = new WeakSet();
const guardedSessions = new WeakSet();
const permissionSessions = new WeakSet();

function normalizeUrl(input) {
  const value = String(input ?? "").trim();
  if (!value) throw new AppError("BROWSER_URL_INVALID", "网址不能为空", { status: 400 });
  if (/^(?:https?|wss?):\/\//i.test(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    throw new AppError("BROWSER_URL_INVALID", "只允许 http/https 网址", { status: 400 });
  }
  return `https://${value}`;
}

function hostnameOf(url) {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function assertHostnameAllowed(hostname) {
  if (hostname === "localhost" || hostname.endsWith(".localhost")
    || hostname === "metadata.google.internal" || hostname.endsWith(".internal")
    || hostname.endsWith(".local") || hostname === "metadata") {
    throw new AppError("HTTP_SSRF_BLOCKED", "目标域名被 SSRF 策略禁止", { status: 403 });
  }
}

class BrowserUrlGuard {
  constructor({ dnsLookup = lookupDns, logger = null, cacheMs = 30_000 } = {}) {
    this.dnsLookup = dnsLookup;
    this.logger = logger;
    this.cacheMs = cacheMs;
    this.cache = new Map();
  }

  async resolve(rawUrl, { fresh = false } = {}) {
    let url;
    try {
      url = new URL(normalizeUrl(rawUrl));
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError("BROWSER_URL_INVALID", "网址不合法", { status: 400 });
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
      throw new AppError("HTTP_PROTOCOL_BLOCKED", "只允许 HTTP 与 HTTPS", { status: 403 });
    }
    if (url.username || url.password) {
      throw new AppError("HTTP_SSRF_BLOCKED", "URL 不允许内嵌凭证", { status: 403 });
    }
    if (url.protocol === "ws:") url.protocol = "http:";
    else if (url.protocol === "wss:") url.protocol = "https:";
    const hostname = hostnameOf(url);
    assertHostnameAllowed(hostname);
    const cached = this.cache.get(hostname);
    if (!fresh && cached && cached.expiresAt > Date.now()) {
      if (!cached.allowed) throw new AppError("HTTP_SSRF_BLOCKED", "目标地址不是允许的公网地址", { status: 403 });
      return { url, hostname, addresses: cached.addresses };
    }
    let answers;
    if (net.isIP(hostname)) {
      answers = [{ address: hostname, family: net.isIPv4(hostname) ? 4 : 6 }];
    } else {
      try {
        answers = await this.dnsLookup(hostname, { all: true, verbatim: true });
      } catch (err) {
        throw new AppError("HTTP_DNS_FAILED", "无法解析目标域名", { status: 502, details: { reason: err.code } });
      }
    }
    if (!Array.isArray(answers) || answers.length === 0) {
      throw new AppError("HTTP_DNS_FAILED", "目标域名没有可用地址", { status: 502 });
    }
    const addresses = answers.map(({ address }) => assertPublicAddress(address));
    this.cache.set(hostname, { allowed: true, addresses, expiresAt: Date.now() + this.cacheMs });
    return { url, hostname, addresses };
  }

  canNavigateSync(rawUrl, { allowPreview = false } = {}) {
    try {
      const value = String(rawUrl ?? "").trim();
      if (allowPreview && /^preview:/i.test(value)) {
        const preview = new URL(value);
        return preview.protocol === "preview:" && Boolean(preview.hostname);
      }
      const url = new URL(normalizeUrl(value));
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
      const hostname = hostnameOf(url);
      assertHostnameAllowed(hostname);
      if (net.isIP(hostname)) {
        assertPublicAddress(hostname);
        return true;
      }
      const cached = this.cache.get(hostname);
      return !cached || cached.expiresAt > Date.now() || cached.allowed;
    } catch {
      return false;
    }
  }
}

function installRequestGuard(session, { urlGuard, logger }) {
  if (!session?.webRequest?.onBeforeRequest || guardedSessions.has(session)) return;
  guardedSessions.add(session);
  session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, callback) => {
    void urlGuard.resolve(details.url, { fresh: ["mainFrame", "subFrame"].includes(details.resourceType) }).then(
      () => callback({ cancel: false }),
      () => {
        logger?.warn("browser request blocked", { event: "browser.request_blocked", resourceType: details.resourceType });
        callback({ cancel: true });
      },
    );
  });
}

function installPermissionDeny(session) {
  if (!session || permissionSessions.has(session)) return;
  permissionSessions.add(session);
  session.setPermissionCheckHandler?.(() => false);
  session.setPermissionRequestHandler?.((_webContents, _permission, callback) => callback(false));
}

function secureGuest(guest, { urlGuard = new BrowserUrlGuard(), logger = null } = {}) {
  if (!guest || securedGuests.has(guest)) return;
  securedGuests.add(guest);
  const guardNavigation = (event, url) => {
    if (urlGuard.canNavigateSync(url, { allowPreview: true })) return;
    event.preventDefault();
    logger?.warn("browser navigation blocked", { event: "browser.navigation_blocked" });
  };
  guest.on?.("will-navigate", guardNavigation);
  guest.on?.("will-redirect", guardNavigation);
  guest.setWindowOpenHandler?.(() => ({ action: "deny" }));
  installRequestGuard(guest.session, { urlGuard, logger });
  installPermissionDeny(guest.session);
}

module.exports = { BrowserUrlGuard, normalizeUrl, secureGuest };
