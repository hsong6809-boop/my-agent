const http = require("http");
const https = require("https");
const dns = require("dns");
const net = require("net");
const { promisify } = require("util");
const { AppError } = require("../lib/errors");
const { redact } = require("../lib/logger");

const lookupDns = promisify(dns.lookup);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = /(authorization|cookie|token|secret|api[-_]?key|credential)/i;
const BLOCKED_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "upgrade", "trailer"]);
const ENV_REFERENCE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function ipv4Bytes(address) {
  const parts = address.split(".");
  return parts.map((part) => Number(part));
}

function blockedIPv4(bytes) {
  const [a, b] = bytes;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (bytes[2] === 0 || bytes[2] === 2))
    || (a === 192 && b === 88 && bytes[2] === 99)
    || (a === 168 && b === 63 && bytes[2] === 129 && bytes[3] === 16)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && bytes[2] === 100)))
    || (a === 203 && b === 0 && bytes[2] === 113);
}

function normalizeAddress(address) {
  let value = String(address).toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  if (net.isIPv4(value)) return { family: 4, address: value, bytes: ipv4Bytes(value) };
  if (!net.isIPv6(value)) return null;
  if (value.startsWith("::ffff:")) {
    const tail = value.slice("::ffff:".length);
    if (net.isIPv4(tail)) return { family: 4, address: tail, bytes: ipv4Bytes(tail) };
  }
  const expanded = expandIPv6(value);
  return { family: 6, address: value, bytes: expanded };
}

function expandIPv6(address) {
  const [left, right] = address.split("::");
  const lparts = left ? left.split(":") : [];
  const rparts = right ? right.split(":") : [];
  const missing = 8 - lparts.length - rparts.length;
  const parts = [...lparts, ...Array(Math.max(0, missing)).fill("0"), ...rparts];
  return parts.flatMap((part) => {
    const value = parseInt(part || "0", 16);
    return [value >> 8, value & 255];
  });
}

function blockedIPv6(bytes) {
  const allZero = bytes.every((byte) => byte === 0);
  const loopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  const linkLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80;
  const uniqueLocal = (bytes[0] & 0xfe) === 0xfc;
  const multicast = bytes[0] === 0xff;
  const documentation = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
  const special = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00;
  const sixToFour = bytes[0] === 0x20 && bytes[1] === 0x02;
  const discardOnly = bytes[0] === 0x01 && bytes.slice(1, 8).every((byte) => byte === 0);
  const nat64Local = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes[4] === 0x00 && bytes[5] === 0x01;
  const nat64Private = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b
    && bytes.slice(4, 12).every((byte) => byte === 0) && blockedIPv4(bytes.slice(12));
  const newDocumentation = bytes[0] === 0x3f && bytes[1] === 0xff && (bytes[2] & 0xf0) === 0;
  const ipv4Compatible = bytes.slice(0, 12).every((byte) => byte === 0);
  return allZero || loopback || linkLocal || uniqueLocal || multicast || documentation || special
    || sixToFour || discardOnly || nat64Local || nat64Private || newDocumentation || ipv4Compatible;
}

function assertPublicAddress(address) {
  const normalized = normalizeAddress(address);
  const blocked = normalized && (normalized.family === 4 ? blockedIPv4(normalized.bytes) : blockedIPv6(normalized.bytes));
  if (!normalized || blocked) {
    throw new AppError("HTTP_SSRF_BLOCKED", "目标地址不是允许的公网地址", { status: 403 });
  }
  return normalized;
}

function normalizeAllowlist(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new AppError("HTTP_ALLOWLIST_REQUIRED", "HTTP 连接器必须配置域名 allowlist", { status: 400 });
  }
  return patterns.map((pattern) => {
    if (typeof pattern !== "string" || !pattern.trim() || /[/@?#\s]/.test(pattern)) {
      throw new AppError("HTTP_ALLOWLIST_INVALID", "域名 allowlist 不合法", { status: 400 });
    }
    const value = pattern.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (net.isIP(value)) return value;
    const domain = value.startsWith("*.") ? value.slice(2) : value;
    if (value === "*" || !domain || domain.includes("..") || !domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      throw new AppError("HTTP_ALLOWLIST_INVALID", "域名 allowlist 不合法", { status: 400 });
    }
    return value;
  });
}

function domainAllowed(hostname, allowlist) {
  return allowlist.some((pattern) => pattern.startsWith("*.")
    ? hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1
    : hostname === pattern);
}

function normalizeHeaders(headers, env) {
  if (headers === undefined) return {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new AppError("HTTP_HEADERS_INVALID", "HTTP headers 必须是对象", { status: 400 });
  }
  const out = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (!HEADER_NAME.test(rawName) || BLOCKED_HEADERS.has(name)) {
      throw new AppError("HTTP_HEADERS_INVALID", "HTTP header 名称不合法", { status: 400 });
    }
    if (typeof rawValue !== "string" || /[\r\n\0]/.test(rawValue)) {
      throw new AppError("HTTP_HEADERS_INVALID", "HTTP header 值不合法", { status: 400 });
    }
    let value = rawValue;
    if (SENSITIVE_HEADERS.test(name)) {
      const match = ENV_REFERENCE.exec(value);
      if (!match || !env[match[1]]) {
        throw new AppError("HTTP_AUTH_NOT_CONFIGURED", "认证 header 必须使用已配置的环境变量引用", { status: 400 });
      }
      value = env[match[1]];
      if (/[\r\n\0]/.test(String(value))) {
        throw new AppError("HTTP_AUTH_NOT_CONFIGURED", "认证环境变量值不合法", { status: 400 });
      }
    }
    out[name] = String(value);
  }
  return out;
}

function raceWithSignal(promise, signal) {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof AppError ? signal.reason : new AppError("HTTP_TIMEOUT", "HTTP 请求超时", { status: 408 }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof AppError ? signal.reason : new AppError("HTTP_TIMEOUT", "HTTP 请求超时", { status: 408 }));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function responseBodyBuffer(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "object" && Symbol.asyncIterator in body) return null;
  throw new AppError("HTTP_TRANSPORT_INVALID", "HTTP transport 返回了无效响应体", { status: 502 });
}

class HttpConnector {
  /**
   * @param {object} options
   * @param {string[]} [options.allowedDomains]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxResponseBytes]
   * @param {number} [options.maxRequestBytes]
   * @param {number} [options.maxRedirects]
   * @param {NodeJS.ProcessEnv} [options.env]
   * @param {*} [options.dnsLookup]
   * @param {*} [options.transport]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   */
  constructor({
    allowedDomains,
    timeoutMs = 15_000,
    maxResponseBytes = 1024 * 1024,
    maxRequestBytes = 256 * 1024,
    maxRedirects = 3,
    env = process.env,
    dnsLookup = lookupDns,
    transport,
    logger = quietLogger,
  } = {}) {
    this.allowedDomains = normalizeAllowlist(allowedDomains);
    for (const [name, value] of Object.entries({ timeoutMs, maxResponseBytes, maxRequestBytes })) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new AppError("HTTP_CONNECTOR_CONFIG_INVALID", `${name} 必须是有效正整数`, { status: 400 });
      }
    }
    if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 100) {
      throw new AppError("HTTP_CONNECTOR_CONFIG_INVALID", "maxRedirects 必须是 0 到 100 的整数", { status: 400 });
    }
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.maxRequestBytes = maxRequestBytes;
    this.maxRedirects = maxRedirects;
    this.env = env;
    this.dnsLookup = dnsLookup;
    this.transport = transport ?? this.defaultTransport.bind(this);
    this.logger = logger.child ? logger.child({ component: "http-connector" }) : logger;
  }

  async resolve(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new AppError("HTTP_URL_INVALID", "HTTP URL 不合法", { status: 400 });
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new AppError("HTTP_PROTOCOL_BLOCKED", "只允许 HTTP 与 HTTPS", { status: 403 });
    }
    if (parsed.username || parsed.password) {
      throw new AppError("HTTP_SSRF_BLOCKED", "URL 不允许内嵌凭证", { status: 403 });
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!domainAllowed(hostname, this.allowedDomains)) {
      throw new AppError("HTTP_DOMAIN_NOT_ALLOWED", "目标域名不在 allowlist 中", { status: 403 });
    }
    if (hostname === "localhost" || hostname.endsWith(".localhost")
      || hostname === "metadata.google.internal" || hostname.endsWith(".internal")
      || hostname.endsWith(".local") || hostname === "metadata") {
      throw new AppError("HTTP_SSRF_BLOCKED", "目标域名被 SSRF 策略禁止", { status: 403 });
    }
    let addresses;
    if (net.isIP(hostname)) {
      addresses = [{ address: hostname, family: net.isIPv4(hostname) ? 4 : 6 }];
    } else {
      try {
        addresses = await this.dnsLookup(hostname, { all: true, verbatim: true });
      } catch (err) {
        throw new AppError("HTTP_DNS_FAILED", "无法解析目标域名", { status: 502, details: { reason: err.code } });
      }
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new AppError("HTTP_DNS_FAILED", "目标域名没有可用地址", { status: 502 });
    }
    const normalized = addresses.map(({ address }) => assertPublicAddress(address));
    return { url: parsed, hostname, addresses: normalized };
  }

  pinnedLookup(addresses) {
    return (hostname, options, callback) => {
      const family = typeof options === "number" ? options : options?.family;
      const candidates = addresses
        .filter((entry) => !family || family === entry.family || family === 0)
        .map((entry) => normalizeAddress(entry.address))
        .filter(Boolean);
      const selected = candidates.length ? candidates : addresses.map((entry) => normalizeAddress(entry.address)).filter(Boolean);
      if (!selected.length) {
        callback(new AppError("HTTP_DNS_FAILED", "目标域名没有可用地址", { status: 502 }));
        return;
      }
      if (typeof options === "object" && options?.all) {
        callback(null, selected.map((entry) => ({ address: entry.address, family: entry.family })));
        return;
      }
      callback(null, selected[0].address, selected[0].family);
    };
  }

  async defaultTransport(url, { method, headers, body, signal, addresses }) {
    const client = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const request = client.request(url, {
        method,
        headers,
        signal,
        lookup: this.pinnedLookup(addresses),
      }, (response) => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: response,
        url: url.toString(),
      }));
      request.on("error", reject);
      if (body?.length) request.write(body);
      request.end();
    });
  }

  async consume(response) {
    const declared = Number(response.headers?.["content-length"]);
    if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
      response.destroy?.();
      response.resume?.();
      throw new AppError("HTTP_RESPONSE_TOO_LARGE", "HTTP 响应超过大小上限", { status: 413 });
    }
    const chunks = [];
    let total = 0;
    const source = response.body ?? response;
    if (!source) return Buffer.alloc(0);
    if (source instanceof Uint8Array || typeof source === "string" || Buffer.isBuffer(source)) {
      const buffer = responseBodyBuffer(source);
      if (buffer.length > this.maxResponseBytes) {
        throw new AppError("HTTP_RESPONSE_TOO_LARGE", "HTTP 响应超过大小上限", { status: 413 });
      }
      return buffer;
    }
    if (typeof source.getReader === "function") {
      const reader = source.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > this.maxResponseBytes) {
            await reader.cancel();
            throw new AppError("HTTP_RESPONSE_TOO_LARGE", "HTTP 响应超过大小上限", { status: 413 });
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
    } else if (typeof source[Symbol.asyncIterator] === "function") {
      for await (const chunk of source) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > this.maxResponseBytes) {
          if (typeof source.destroy === "function") source.destroy();
          throw new AppError("HTTP_RESPONSE_TOO_LARGE", "HTTP 响应超过大小上限", { status: 413 });
        }
        chunks.push(buffer);
      }
    } else {
      throw new AppError("HTTP_TRANSPORT_INVALID", "HTTP transport 响应体不可读", { status: 502 });
    }
    return Buffer.concat(chunks, total);
  }

  /** @param {{ method?: string, url?: string | URL, headers?: Record<string, string>, body?: * }} [options] */
  async request({ method = "GET", url, headers = {}, body } = {}) {
    const normalizedMethod = String(method).toUpperCase();
    if (!METHODS.has(normalizedMethod)) {
      throw new AppError("HTTP_METHOD_NOT_ALLOWED", "HTTP 方法未明确允许", { status: 405 });
    }
    let payload;
    if (body !== undefined && body !== null) {
      if (["GET", "HEAD"].includes(normalizedMethod)) {
        throw new AppError("HTTP_BODY_NOT_ALLOWED", "GET 与 HEAD 不允许请求体", { status: 400 });
      }
      try {
        payload = Buffer.isBuffer(body) || body instanceof Uint8Array
          ? Buffer.from(body)
          : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
      } catch {
        throw new AppError("HTTP_BODY_INVALID", "HTTP 请求体无法序列化", { status: 400 });
      }
      if (payload.length > this.maxRequestBytes) {
        throw new AppError("HTTP_REQUEST_TOO_LARGE", "HTTP 请求体超过大小上限", { status: 413 });
      }
    }
    let currentUrl = url;
    let currentMethod = normalizedMethod;
    let currentHeaders = normalizeHeaders(headers, this.env);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new AppError("HTTP_TIMEOUT", "HTTP 请求超时", { status: 408 })), this.timeoutMs);
    timer.unref?.();
    try {
      for (let redirects = 0; redirects <= this.maxRedirects; redirects++) {
        const resolved = await raceWithSignal(this.resolve(currentUrl), controller.signal);
        const response = await raceWithSignal(this.transport(resolved.url, {
          method: currentMethod,
          headers: { ...currentHeaders },
          body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : payload,
          signal: controller.signal,
          addresses: resolved.addresses,
        }), controller.signal);
        const status = Number(response.status);
        if (!Number.isInteger(status) || status < 100 || status > 599) {
          throw new AppError("HTTP_TRANSPORT_INVALID", "HTTP transport 状态码无效", { status: 502 });
        }
        if (REDIRECTS.has(status) && response.headers?.location) {
          if (redirects === this.maxRedirects) {
            throw new AppError("HTTP_REDIRECT_LIMIT", "HTTP 重定向次数超过上限", { status: 502 });
          }
          let next;
          try { next = new URL(response.headers.location, resolved.url); } catch {
            throw new AppError("HTTP_REDIRECT_INVALID", "HTTP 重定向 Location 不合法", { status: 502 });
          }
          const nextOrigin = next.origin;
          if (nextOrigin !== resolved.url.origin) {
            for (const name of Object.keys(currentHeaders)) {
              if (SENSITIVE_HEADERS.test(name)) delete currentHeaders[name];
            }
          }
          if (status === 303 || ((status === 301 || status === 302) && currentMethod === "POST")) {
            currentMethod = "GET";
            payload = undefined;
            delete currentHeaders["content-type"];
          }
          response.resume?.();
          currentUrl = next;
          continue;
        }
        if (currentMethod === "HEAD" || status === 204 || status === 304) {
          return { status, headers: redact(response.headers ?? {}), body: "", url: resolved.url.toString(), truncated: false };
        }
        const buffer = await raceWithSignal(this.consume(response), controller.signal);
        const contentType = String(response.headers?.["content-type"] ?? "");
        let resultBody = buffer.toString("utf8");
        if (/application\/(?:[\w.+-]*\+)?json/i.test(contentType)) {
          try { resultBody = JSON.parse(resultBody); } catch {}
        }
        this.logger.debug("http request completed", { status, url: resolved.url.toString(), bytes: buffer.length });
        return { status, headers: redact(response.headers ?? {}), body: resultBody, url: resolved.url.toString(), truncated: false };
      }
      throw new AppError("HTTP_REDIRECT_LIMIT", "HTTP 重定向次数超过上限", { status: 502 });
    } catch (err) {
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof AppError
          ? controller.signal.reason
          : new AppError("HTTP_TIMEOUT", "HTTP 请求超时", { status: 408 });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { HttpConnector, assertPublicAddress, normalizeAllowlist, domainAllowed };
