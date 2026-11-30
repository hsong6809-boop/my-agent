const https = require("https");
const dns = require("dns");
const net = require("net");
const { promisify } = require("util");
const { AppError } = require("../lib/errors");
const { assertPublicAddress } = require("./http-connector");
const { fail, validateHttpsUrl } = require("./skill-market-validation");

const lookupDns = promisify(dns.lookup);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key === undefined ? null : headers[key];
}

function raceWithSignal(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function disposeBody(body) {
  if (!body) return;
  if (typeof body.cancel === "function") {
    try { await body.cancel(); } catch {}
    return;
  }
  if (typeof body.destroy === "function") {
    body.destroy();
    return;
  }
  if (typeof body.resume === "function") body.resume();
}

class ByteDownloader {
  constructor({ fetchImpl = undefined, dnsLookup = lookupDns, timeoutMs = 15_000, maxRedirects = 3, maxConcurrent = 2 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      fail("SKILL_MARKET_DOWNLOAD_CONFIG_INVALID", "timeoutMs 不合法");
    }
    if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 100) {
      fail("SKILL_MARKET_DOWNLOAD_CONFIG_INVALID", "maxRedirects 不合法");
    }
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 100) {
      fail("SKILL_MARKET_DOWNLOAD_CONFIG_INVALID", "maxConcurrent 不合法");
    }
    this.fetchImpl = fetchImpl ?? this.defaultFetch.bind(this);
    this.dnsLookup = dnsLookup;
    this.timeoutMs = timeoutMs;
    this.maxRedirects = maxRedirects;
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
    this.waiters = [];
  }

  async resolve(rawUrl, trustedOrigin) {
    const url = validateHttpsUrl(rawUrl, "SKILL_MARKET_DOWNLOAD_URL_INVALID");
    const expected = validateHttpsUrl(trustedOrigin, "SKILL_MARKET_DOWNLOAD_URL_INVALID");
    if (url.origin !== expected.origin) fail("SKILL_MARKET_DOWNLOAD_DOMAIN_INVALID", "目标不在官方信任域", 403);
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    let addresses;
    if (net.isIP(hostname)) {
      addresses = [{ address: hostname, family: net.isIPv4(hostname) ? 4 : 6 }];
    } else {
      let result;
      try {
        const options = { all: true, verbatim: true };
        if (this.dnsLookup.length >= 3) {
          result = await new Promise((resolve, reject) => {
            Reflect.apply(this.dnsLookup, undefined, [hostname, options, (error, addresses) => error ? reject(error) : resolve(addresses)]);
          });
        } else {
          result = await this.dnsLookup(hostname, options);
        }
      } catch (error) {
        fail("SKILL_MARKET_DNS_FAILED", "无法解析官方源域名", 502, { reason: error?.code });
      }
      if (result && !Array.isArray(result) && typeof result === "object") result = [result];
      if (typeof result === "string") result = [{ address: result, family: net.isIPv4(result) ? 4 : 6 }];
      addresses = result;
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      fail("SKILL_MARKET_DNS_FAILED", "官方源域名没有可用地址", 502);
    }
    const normalized = addresses.map((entry) => {
      try {
        return assertPublicAddress(entry?.address);
      } catch {
        fail("SKILL_MARKET_SSRF_BLOCKED", "目标地址不是允许的公网地址", 403);
      }
    });
    return { url, addresses: normalized };
  }

  pinnedLookup(addresses) {
    return (hostname, options, callback) => {
      const family = typeof options === "number" ? options : options?.family;
      const candidates = addresses.filter((entry) => !family || family === 0 || entry.family === family);
      if (!candidates.length) {
        callback(new Error("DNS family unavailable"));
        return;
      }
      if (typeof options === "object" && options?.all) {
        callback(null, candidates.map(({ address, family: entryFamily }) => ({ address, family: entryFamily })));
        return;
      }
      callback(null, candidates[0].address, candidates[0].family);
    };
  }

  defaultFetch(url, { signal, addresses }) {
    return new Promise((resolve, reject) => {
      const request = https.request(url, {
        method: "GET",
        signal,
        rejectUnauthorized: true,
        lookup: this.pinnedLookup(addresses),
        headers: { accept: "*/*", "accept-encoding": "identity" },
      }, (response) => resolve({ status: response.statusCode, headers: response.headers, body: response }));
      request.on("error", reject);
      request.end();
    });
  }

  async consume(response, maxBytes, signal) {
    const declared = headerValue(response.headers, "content-length");
    if (declared !== null && declared !== undefined) {
      const text = String(declared).trim();
      if (!/^\d+$/.test(text)) fail("SKILL_MARKET_DOWNLOAD_HEADER_INVALID", "Content-Length 不合法", 502);
      const length = Number(text);
      if (!Number.isSafeInteger(length)) fail("SKILL_MARKET_DOWNLOAD_HEADER_INVALID", "Content-Length 不合法", 502);
      if (length > maxBytes) {
        await disposeBody(response.body);
        fail("SKILL_MARKET_DOWNLOAD_TOO_LARGE", "下载内容超过大小上限", 413);
      }
    }
    const chunks = [];
    let total = 0;
    const append = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk));
      total += buffer.length;
      if (total > maxBytes) fail("SKILL_MARKET_DOWNLOAD_TOO_LARGE", "下载内容超过大小上限", 413);
      chunks.push(buffer);
    };
    const source = response.body;
    if (source === null || source === undefined) return Buffer.alloc(0);
    try {
      if (source instanceof Uint8Array || typeof source === "string" || Buffer.isBuffer(source)) {
        append(source);
      } else if (typeof source.getReader === "function") {
        const reader = source.getReader();
        try {
          while (true) {
            const { done, value } = await raceWithSignal(reader.read(), signal);
            if (done) break;
            append(value);
          }
        } finally {
          reader.releaseLock();
        }
      } else if (typeof source[Symbol.asyncIterator] === "function") {
        const iterator = source[Symbol.asyncIterator]();
        try {
          while (true) {
            const { done, value } = await raceWithSignal(iterator.next(), signal);
            if (done) break;
            append(value);
          }
        } finally {
          if (typeof iterator.return === "function") await iterator.return();
        }
      } else {
        fail("SKILL_MARKET_DOWNLOAD_BODY_INVALID", "下载响应体不可读", 502);
      }
    } catch (error) {
      await disposeBody(source);
      throw error;
    }
    return Buffer.concat(chunks, total);
  }

  async acquire() {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
  }

  release() {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }

  async download({ url, trustedOrigin, maxBytes }) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) {
      fail("SKILL_MARKET_DOWNLOAD_LIMIT_INVALID", "下载大小上限不合法");
    }
    await this.acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new AppError("SKILL_MARKET_DOWNLOAD_TIMEOUT", "下载超时", { status: 408 })), this.timeoutMs);
    timer.unref?.();
    try {
      let currentUrl = url;
      for (let redirects = 0; redirects <= this.maxRedirects; redirects++) {
        const resolved = await raceWithSignal(this.resolve(currentUrl, trustedOrigin), controller.signal);
        const response = await raceWithSignal(this.fetchImpl(resolved.url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          addresses: resolved.addresses,
          headers: { accept: "*/*", "accept-encoding": "identity" },
        }), controller.signal);
        const status = Number(response?.status);
        if (!Number.isInteger(status) || status < 100 || status > 599) {
          await disposeBody(response?.body);
          fail("SKILL_MARKET_DOWNLOAD_RESPONSE_INVALID", "下载响应状态码不合法", 502);
        }
        if (REDIRECTS.has(status)) {
          const location = headerValue(response.headers, "location");
          await disposeBody(response.body);
          if (redirects === this.maxRedirects) fail("SKILL_MARKET_DOWNLOAD_REDIRECT_LIMIT", "下载重定向次数超过上限", 502);
          if (!location) fail("SKILL_MARKET_DOWNLOAD_REDIRECT_INVALID", "下载重定向缺少 Location", 502);
          try {
            currentUrl = new URL(String(location), resolved.url).toString();
          } catch {
            fail("SKILL_MARKET_DOWNLOAD_REDIRECT_INVALID", "下载重定向 Location 不合法", 502);
          }
          continue;
        }
        if (status < 200 || status >= 300) {
          await disposeBody(response.body);
          fail("SKILL_MARKET_DOWNLOAD_HTTP_ERROR", `下载返回 HTTP ${status}`, 502);
        }
        return await this.consume(response, maxBytes, controller.signal);
      }
      fail("SKILL_MARKET_DOWNLOAD_REDIRECT_LIMIT", "下载重定向次数超过上限", 502);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof AppError) throw error;
      throw new AppError("SKILL_MARKET_DOWNLOAD_NETWORK", "官方源下载网络失败", { status: 502, details: { reason: error?.code } });
    } finally {
      clearTimeout(timer);
      this.release();
    }
  }
}

module.exports = { ByteDownloader };
