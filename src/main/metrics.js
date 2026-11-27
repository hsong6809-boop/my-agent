const { AppError } = require("./lib/errors");

function emptyUsage() {
  return { tokens: 0, cost: 0 };
}

function addUsage(target, tokens, cost) {
  target.tokens += tokens;
  target.cost += cost;
}

function dayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function monthKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

function tokenCount(tokens) {
  if (!tokens || typeof tokens !== "object") return 0;
  if (typeof tokens.total === "number" && Number.isFinite(tokens.total)) return Math.max(0, tokens.total);
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  return [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write].reduce(
    (sum, value) => sum + (typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0),
    0,
  );
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

class Metrics {
  constructor({ maxRecent = 500, maxUsageMessages = 10000 } = {}) {
    this.maxRecent = maxRecent;
    this.maxUsageMessages = maxUsageMessages;
    this.recent = [];
    this.totalRequests = 0;
    this.errorRequests = 0;
    this.retries = 0;
    this.sidecarHealth = new Map();
    this.usage = {
      all: emptyUsage(),
      daily: new Map(),
      monthly: new Map(),
      tasks: new Map(),
    };
    this.usageMessages = new Map();
  }

  recordRequest(fields = {}) {
    const durationMs = Math.max(0, Number(fields.durationMs) || 0);
    const status = Number(fields.status) || 0;
    const ok = fields.ok ?? (status >= 200 && status < 400);
    const record = {
      requestId: fields.requestId,
      traceId: fields.traceId,
      projectId: fields.projectId,
      sessionId: fields.sessionId,
      windowId: fields.windowId,
      event: fields.event,
      durationMs,
      status,
      ok: Boolean(ok),
      timestamp: new Date().toISOString(),
    };
    this.totalRequests += 1;
    if (!record.ok) this.errorRequests += 1;
    this.recent.push(record);
    if (this.recent.length > this.maxRecent) this.recent.shift();
    return record;
  }

  incrementRetry(fields = {}) {
    this.retries += 1;
    return { retries: this.retries, ...fields };
  }

  setSidecarHealth(projectId, health) {
    this.sidecarHealth.set(projectId, {
      ...health,
      updatedAt: new Date().toISOString(),
    });
  }

  /** @param {{ messageId?: string, sessionId?: string, tokens?: Record<string, *>, cost?: number, requestId?: string }} [fields] */
  recordUsage({ messageId, sessionId, tokens, cost = 0, requestId } = {}) {
    const totalTokens = tokenCount(tokens);
    const totalCost = typeof cost === "number" && Number.isFinite(cost) ? Math.max(0, cost) : 0;
    let deltaTokens = totalTokens;
    let deltaCost = totalCost;
    if (messageId) {
      const previous = this.usageMessages.get(messageId);
      if (previous) {
        deltaTokens = Math.max(0, totalTokens - previous.tokens);
        deltaCost = Math.max(0, totalCost - previous.cost);
        if (deltaTokens === 0 && deltaCost === 0) return;
      }
      this.usageMessages.set(messageId, { tokens: totalTokens, cost: totalCost });
      if (this.usageMessages.size > this.maxUsageMessages) {
        const oldest = this.usageMessages.keys().next().value;
        this.usageMessages.delete(oldest);
      }
    }
    const now = Date.now();
    const targets = [
      this.usage.all,
      this.#bucket(this.usage.daily, dayKey(now)),
      this.#bucket(this.usage.monthly, monthKey(now)),
    ];
    if (sessionId) targets.push(this.#bucket(this.usage.tasks, sessionId));
    for (const target of targets) addUsage(target, deltaTokens, deltaCost);
    return { tokens: deltaTokens, cost: deltaCost, requestId };
  }

  #bucket(map, key) {
    if (!map.has(key)) map.set(key, emptyUsage());
    return map.get(key);
  }

  usageFor(scope, scopeId) {
    if (scope === "all") return { ...this.usage.all };
    if (scope === "task") return { ...(this.usage.tasks.get(scopeId) ?? emptyUsage()) };
    const map = scope === "daily" ? this.usage.daily : this.usage.monthly;
    const key = scope === "daily" ? dayKey() : monthKey();
    return { ...(map.get(key) ?? emptyUsage()) };
  }

  snapshot() {
    return {
      recentRequests: this.recent.slice(),
      totalRequests: this.totalRequests,
      errorRequests: this.errorRequests,
      errorRate: this.totalRequests ? this.errorRequests / this.totalRequests : 0,
      p95Ms: percentile(this.recent.map((item) => item.durationMs), 0.95),
      retries: this.retries,
      sidecarHealth: Object.fromEntries(this.sidecarHealth),
      usage: {
        all: { ...this.usage.all },
        daily: Object.fromEntries(this.usage.daily),
        monthly: Object.fromEntries(this.usage.monthly),
        tasks: Object.fromEntries(this.usage.tasks),
      },
    };
  }
}

class BudgetService {
  /**
   * @param {Record<string, *>} [config]
   * @param {{ metrics?: Metrics | null }} [options]
   */
  constructor(config = {}, { metrics = null } = {}) {
    this.config = config;
    this.metrics = metrics;
    this.concurrent = 0;
    this.rateWindows = new Map();
  }

  /** @param {{ projectId?: string, sessionId?: string, requestId?: string, estimatedTokens?: number, estimatedCost?: number }} [fields] */
  acquire({ projectId, sessionId, requestId, estimatedTokens = 0, estimatedCost = 0 } = {}) {
    const now = Date.now();
    const rateKey = projectId || "global";
    const window = this.rateWindows.get(rateKey);
    if (!window || now - window.startedAt >= 60000) {
      this.rateWindows.set(rateKey, { startedAt: now, count: 0 });
    }
    const rate = this.rateWindows.get(rateKey);
    if (rate.count >= this.config.requestsPerMinute) {
      throw new AppError("RATE_LIMITED", "请求速率超过预算", {
        status: 429,
        details: { scope: "rate", limit: this.config.requestsPerMinute, requestId },
      });
    }
    if (this.concurrent >= this.config.maxConcurrent) {
      throw new AppError("CONCURRENCY_LIMITED", "并发请求超过预算", {
        status: 429,
        details: { scope: "concurrency", limit: this.config.maxConcurrent, requestId },
      });
    }

    const checks = [
      ["daily", this.config.dailyTokens, this.config.dailyCost, dayKey(now)],
      ["monthly", this.config.monthlyTokens, this.config.monthlyCost, monthKey(now)],
    ];
    if (sessionId) checks.push(["task", this.config.taskTokens, this.config.taskCost, sessionId]);
    for (const [scope, tokenLimit, costLimit, scopeId] of checks) {
      const current = this.metrics?.usageFor(scope, scopeId) ?? emptyUsage();
      if ((tokenLimit > 0 && current.tokens + estimatedTokens > tokenLimit) ||
          (costLimit > 0 && current.cost + estimatedCost > costLimit)) {
        throw new AppError("BUDGET_EXCEEDED", `${scope} Token 或费用超过预算`, {
          status: 429,
          details: { scope, tokenLimit, costLimit, requestId },
        });
      }
    }

    rate.count += 1;
    this.concurrent += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.concurrent = Math.max(0, this.concurrent - 1);
      },
    };
  }
}

function estimateTokens(body) {
  if (!body || typeof body !== "object") return 0;
  const textKeys = new Set(["text", "title", "arguments", "command", "query", "name"]);
  let chars = 0;
  const visit = (value, key = "") => {
    if (typeof value === "string") {
      if (textKeys.has(key) && !value.startsWith("data:")) chars += value.length;
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
    } else if (value && typeof value === "object") {
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
    }
  };
  visit(body);
  return Math.ceil(chars / 4);
}

module.exports = { Metrics, BudgetService, estimateTokens, tokenCount };
