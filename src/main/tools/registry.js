const crypto = require("crypto");
const Ajv = require("ajv").default;
const { AppError, normalizeError } = require("../lib/errors");
const { redact } = require("../lib/logger");

const RISKS = new Set(["low", "medium", "high"]);
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const budgetStates = new WeakMap();
const quietLogger = {
  child() { return this; },
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function positiveInteger(value, fallback, field, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new AppError("TOOL_DEFINITION_INVALID", `${field} 必须是有效正整数`, { status: 400 });
  }
  return value;
}

function permissionsSet(value) {
  if (!value) return new Set();
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  if (typeof value === "object") {
    return new Set(Object.entries(value).filter(([, granted]) => granted).map(([key]) => key));
  }
  throw new AppError("TOOL_PERMISSION_DENIED", "权限上下文无效", { status: 403 });
}

function utf8Size(value) {
  if (value === undefined) return 0;
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function truncateUtf8(value, maxBytes) {
  const text = String(value);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n[output truncated]";
  const room = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  const sliced = Buffer.from(text, "utf8").subarray(0, room).toString("utf8");
  return `${sliced}${marker}`.slice(0, maxBytes);
}

function capOutput(value, maxBytes) {
  if (value === undefined) return { value, bytes: 0, truncated: false };
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value, "utf8");
    return { value: bytes > maxBytes ? truncateUtf8(value, maxBytes) : value, bytes, truncated: bytes > maxBytes };
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    throw new AppError("TOOL_OUTPUT_SERIALIZATION_FAILED", "工具输出无法序列化", {
      status: 500,
      details: { reason: err.message },
    });
  }
  if (serialized === undefined) return { value, bytes: 0, truncated: false };
  const bytes = Buffer.byteLength(serialized, "utf8");
  return {
    value: bytes > maxBytes ? truncateUtf8(serialized, maxBytes) : value,
    bytes,
    truncated: bytes > maxBytes,
  };
}

function abortError(signal) {
  if (signal?.reason instanceof AppError) return signal.reason;
  return new AppError("TOOL_CANCELLED", "工具调用已取消", { status: 499 });
}

function wait(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryable(err) {
  if (!err || err.retryable === false) return false;
  if (err.retryable === true) return true;
  if (err instanceof AppError) {
    return err.code === "TOOL_TIMEOUT" || [408, 425, 429, 500, 502, 503, 504].includes(err.status);
  }
  return err instanceof TypeError || ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(err?.code);
}

class ToolRegistry {
  /**
   * @param {{ logger?: import("../lib/logger").LoggerLike, traceLimit?: number, maxConcurrent?: number, now?: () => number }} [options]
   */
  constructor({ logger = quietLogger, traceLimit = 1000, maxConcurrent = Number.MAX_SAFE_INTEGER, now = Date.now } = {}) {
    if (!Number.isSafeInteger(traceLimit) || traceLimit < 1) {
      throw new AppError("TOOL_DEFINITION_INVALID", "traceLimit 必须是正整数", { status: 400 });
    }
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new AppError("TOOL_DEFINITION_INVALID", "maxConcurrent 必须是正整数", { status: 400 });
    }
    this.logger = logger.child ? logger.child({ component: "tool-registry" }) : logger;
    this.traceLimit = traceLimit;
    this.maxConcurrent = maxConcurrent;
    this.now = now;
    this.ajv = new Ajv({ allErrors: true, strict: true, validateSchema: true });
    this.ajv.addFormat("uri", /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/);
    this.ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    this.tools = new Map();
    this.active = new Map();
    this.activeTotal = 0;
    this.traces = [];
  }

  register(definition) {
    if (!definition || typeof definition !== "object") {
      throw new AppError("TOOL_DEFINITION_INVALID", "工具定义必须是对象", { status: 400 });
    }
    const { name, description = "", handler, inputSchema } = definition;
    if (!NAME_PATTERN.test(name || "")) {
      throw new AppError("TOOL_DEFINITION_INVALID", "工具名称不合法", { status: 400 });
    }
    if (this.tools.has(name)) {
      throw new AppError("TOOL_ALREADY_REGISTERED", `工具已存在: ${name}`, { status: 409 });
    }
    if (typeof handler !== "function") {
      throw new AppError("TOOL_DEFINITION_INVALID", "工具 handler 必须是函数", { status: 400 });
    }
    if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema) || inputSchema.type !== "object") {
      throw new AppError("TOOL_DEFINITION_INVALID", "inputSchema 必须是 object JSON Schema", { status: 400 });
    }
    const risk = definition.risk ?? "medium";
    if (!RISKS.has(risk)) {
      throw new AppError("TOOL_DEFINITION_INVALID", "risk 必须是 low、medium 或 high", { status: 400 });
    }
    const permissions = definition.permissions ?? [];
    if (!Array.isArray(permissions) || permissions.some((item) => typeof item !== "string" || !item.trim())) {
      throw new AppError("TOOL_DEFINITION_INVALID", "permissions 必须是字符串数组", { status: 400 });
    }
    const retry = definition.retry ?? {};
    if (!retry || typeof retry !== "object" || Array.isArray(retry)) {
      throw new AppError("TOOL_DEFINITION_INVALID", "retry 配置不合法", { status: 400 });
    }
    if (retry.retryWhen !== undefined && typeof retry.retryWhen !== "function") {
      throw new AppError("TOOL_DEFINITION_INVALID", "retry.retryWhen 必须是函数", { status: 400 });
    }
    const budget = definition.budget ?? {};
    if (!budget || typeof budget !== "object" || Array.isArray(budget)) {
      throw new AppError("TOOL_DEFINITION_INVALID", "budget 配置不合法", { status: 400 });
    }
    const cost = budget.cost ?? 1;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
      throw new AppError("TOOL_DEFINITION_INVALID", "budget.cost 必须是非负数", { status: 400 });
    }
    if (definition.authorize !== undefined && typeof definition.authorize !== "function") {
      throw new AppError("TOOL_DEFINITION_INVALID", "authorize 必须是函数", { status: 400 });
    }
    let validate;
    try {
      if (!this.ajv.validateSchema(inputSchema)) {
        throw new Error(this.ajv.errorsText(this.ajv.errors));
      }
      validate = this.ajv.compile(inputSchema);
    } catch (err) {
      throw new AppError("TOOL_SCHEMA_INVALID", `工具 Schema 不合法: ${err.message}`, { status: 400 });
    }
    const backoffMs = retry.backoffMs ?? 0;
    if (!Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > 60_000) {
      throw new AppError("TOOL_DEFINITION_INVALID", "retry.backoffMs 必须是 0 到 60000 的整数", { status: 400 });
    }
    const tool = {
      ...definition,
      name,
      description: String(description),
      version: definition.version ?? "1.0.0",
      risk,
      permissions: [...new Set(permissions)],
      inputSchema: structuredClone(inputSchema),
      timeoutMs: positiveInteger(definition.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs", 2_147_483_647),
      concurrency: positiveInteger(definition.concurrency, 1, "concurrency"),
      maxOutputBytes: positiveInteger(definition.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes"),
      retry: {
        maxAttempts: positiveInteger(retry.maxAttempts, 1, "retry.maxAttempts", 10),
        backoffMs,
        retryWhen: retry.retryWhen,
      },
      budget: { ...budget, cost },
      enabled: definition.enabled !== false,
      validate,
    };
    this.tools.set(name, tool);
    this.active.set(name, 0);
    return this.publicDefinition(tool);
  }

  registerMany(definitions) {
    return definitions.map((definition) => this.register(definition));
  }

  get(name) {
    return this.tools.get(name);
  }

  list() {
    return [...this.tools.values()].filter((tool) => tool.enabled).map((tool) => this.publicDefinition(tool));
  }

  unregister(name) {
    const tool = this.tools.get(name);
    if (!tool) return false;
    if (this.active.get(name) > 0) {
      throw new AppError("TOOL_IN_USE", "工具仍有执行中的调用", { status: 409 });
    }
    this.tools.delete(name);
    this.active.delete(name);
    return true;
  }

  setEnabled(name, enabled) {
    const tool = this.requireTool(name);
    tool.enabled = Boolean(enabled);
    return this.publicDefinition(tool);
  }

  publicDefinition(tool) {
    const definition = { ...tool };
    delete definition.validate;
    delete definition.handler;
    delete definition.authorize;
    const retry = { maxAttempts: tool.retry.maxAttempts, backoffMs: tool.retry.backoffMs };
    delete definition.retry;
    return { ...definition, retry };
  }

  requireTool(name) {
    const tool = this.tools.get(name);
    if (!tool) throw new AppError("TOOL_NOT_FOUND", `未知工具: ${name}`, { status: 404 });
    return tool;
  }

  async authorize(tool, args, context) {
    const granted = permissionsSet(context.permissions ?? context.grants);
    const missing = tool.permissions.filter((permission) => !granted.has(permission));
    if (missing.length) {
      throw new AppError("TOOL_PERMISSION_DENIED", "工具权限不足", {
        status: 403,
        details: { missing },
      });
    }
    if (tool.authorize && (await tool.authorize({ tool: this.publicDefinition(tool), args, context })) !== true) {
      throw new AppError("TOOL_PERMISSION_DENIED", "工具授权被拒绝", { status: 403 });
    }
    if (tool.risk === "high") {
      const approved = context.approved === true
        || (context.approvals instanceof Set && context.approvals.has(tool.name))
        || (Array.isArray(context.approvals) && context.approvals.includes(tool.name))
        || (typeof context.approve === "function" && await context.approve({ tool: tool.name, args, risk: tool.risk, permissions: tool.permissions }) === true);
      if (!approved) {
        throw new AppError("TOOL_APPROVAL_REQUIRED", "高风险工具需要明确审批", { status: 403 });
      }
    }
  }

  budgetState(context) {
    if (!context.budget) return null;
    if (typeof context.budget !== "object") {
      throw new AppError("TOOL_BUDGET_EXCEEDED", "预算上下文无效", { status: 429 });
    }
    for (const field of ["maxCalls", "maxCost", "maxDurationMs", "maxOutputBytes", "deadlineAt"]) {
      const value = context.budget[field];
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        throw new AppError("TOOL_BUDGET_EXCEEDED", `预算字段 ${field} 不合法`, { status: 429 });
      }
    }
    let state = budgetStates.get(context.budget);
    if (!state) {
      state = { calls: 0, cost: 0, durationMs: 0, outputBytes: 0, startedAt: this.now() };
      budgetStates.set(context.budget, state);
    }
    return state;
  }

  checkBudget(tool, context, state) {
    if (!state) return;
    const budget = context.budget;
    const exceeds = (limit, current, next) => Number.isFinite(limit) && current + next > limit;
    if (exceeds(budget.maxCalls, state.calls, 1)
      || exceeds(budget.maxCost, state.cost, tool.budget.cost)
      || exceeds(budget.maxOutputBytes, state.outputBytes, tool.maxOutputBytes)) {
      throw new AppError("TOOL_BUDGET_EXCEEDED", "工具预算不足", {
        status: 429,
        details: { tool: tool.name, cost: tool.budget.cost },
      });
    }
    if (Number.isFinite(budget.maxDurationMs) && state.durationMs + tool.timeoutMs > budget.maxDurationMs) {
      throw new AppError("TOOL_BUDGET_EXCEEDED", "工具时间预算不足", { status: 429 });
    }
    if (Number.isFinite(budget.deadlineAt) && this.now() + tool.timeoutMs > budget.deadlineAt) {
      throw new AppError("TOOL_BUDGET_EXCEEDED", "工具已超过调用截止时间", { status: 429 });
    }
  }

  budgetTimeoutMs(context, state) {
    if (!state) return null;
    let remaining = context.budget.maxDurationMs === undefined
      ? Infinity
      : context.budget.maxDurationMs - state.durationMs;
    if (Number.isFinite(context.budget.deadlineAt)) {
      remaining = Math.min(remaining, context.budget.deadlineAt - this.now());
    }
    if (remaining <= 0) {
      throw new AppError("TOOL_BUDGET_EXCEEDED", "工具时间预算不足", { status: 429 });
    }
    return Number.isFinite(remaining) ? Math.max(1, Math.floor(remaining)) : null;
  }

  async invoke(tool, args, context, attempt) {
    if (context.signal?.aborted) throw abortError(context.signal);
    const timeoutMs = Math.min(tool.timeoutMs, this.budgetTimeoutMs(context, this.budgetState(context)) ?? Infinity);
    const controller = new AbortController();
    const onAbort = () => controller.abort(context.signal.reason);
    if (context.signal?.aborted) onAbort();
    else context.signal?.addEventListener("abort", onAbort, { once: true });
    let timer;
    try {
      const execution = Promise.resolve().then(() => tool.handler(args, {
        ...context,
        signal: controller.signal,
        traceId: context.traceId,
        attempt,
      }));
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new AppError("TOOL_TIMEOUT", `工具执行超时: ${tool.name}`, { status: 408 });
          controller.abort(err);
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      });
      return await Promise.race([execution, timeout]);
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
    }
  }

  recordTrace(trace) {
    this.traces.push(trace);
    if (this.traces.length > this.traceLimit) this.traces.splice(0, this.traces.length - this.traceLimit);
    const fields = redact({ traceId: trace.traceId, tool: trace.tool, status: trace.status, durationMs: trace.durationMs, error: trace.error });
    if (trace.status === "ok") this.logger.info("tool execution completed", fields);
    else this.logger.warn("tool execution rejected", fields);
  }

  async execute(name, args = {}, context = {}) {
    const traceId = context.traceId ?? crypto.randomUUID();
    const startedAt = this.now();
    let tool;
    let state;
    let attempts = 0;
    try {
      tool = this.requireTool(name);
      if (!tool.enabled) throw new AppError("TOOL_DISABLED", `工具已停用: ${name}`, { status: 403 });
      if (!tool.validate(args)) {
        throw new AppError("TOOL_SCHEMA_VALIDATION_FAILED", "工具参数不符合 Schema", {
          status: 400,
          details: { issues: tool.validate.errors },
        });
      }
      await this.authorize(tool, args, context);
      state = this.budgetState(context);
      this.checkBudget(tool, context, state);
      const callTimeoutMs = this.budgetTimeoutMs(context, state);
      if ((this.active.get(name) ?? 0) >= Math.min(tool.concurrency, this.maxConcurrent)) {
        throw new AppError("TOOL_CONCURRENCY_LIMIT", "工具并发已达上限", { status: 429 });
      }
      if (this.activeTotal >= this.maxConcurrent) {
        throw new AppError("TOOL_CONCURRENCY_LIMIT", "注册表并发已达上限", { status: 429 });
      }
      this.active.set(name, this.active.get(name) + 1);
      this.activeTotal++;
      if (state) {
        state.calls++;
        state.cost += tool.budget.cost;
      }
      const callController = new AbortController();
      const onCallAbort = () => callController.abort(context.signal.reason);
      if (context.signal?.aborted) onCallAbort();
      else context.signal?.addEventListener("abort", onCallAbort, { once: true });
      let budgetTimer;
      if (callTimeoutMs !== null) {
        budgetTimer = setTimeout(() => {
          callController.abort(new AppError("TOOL_BUDGET_EXCEEDED", "工具执行时间预算不足", { status: 429 }));
        }, callTimeoutMs);
        budgetTimer.unref?.();
      }
      const callContext = { ...context, signal: callController.signal, traceId };
      try {
        let result;
        for (let attempt = 1; attempt <= tool.retry.maxAttempts; attempt++) {
          attempts = attempt;
          try {
            result = await this.invoke(tool, args, callContext, attempt);
            break;
          } catch (err) {
            if (callController.signal.aborted) throw abortError(callController.signal);
            if (attempt === tool.retry.maxAttempts) throw err;
            const retryWhen = tool.retry.retryWhen ?? isRetryable;
            if (!(await retryWhen(err, { attempt, tool: name, args, context }))) throw err;
            await wait(tool.retry.backoffMs * attempt, callController.signal);
          }
        }
        const capped = capOutput(result, tool.maxOutputBytes);
        const elapsed = this.now() - startedAt;
        if (state) {
          state.outputBytes += capped.bytes;
          if (Number.isFinite(context.budget.maxOutputBytes) && state.outputBytes > context.budget.maxOutputBytes) {
            throw new AppError("TOOL_BUDGET_EXCEEDED", "工具输出预算不足", { status: 429 });
          }
          if (Number.isFinite(context.budget.maxDurationMs) && state.durationMs + elapsed > context.budget.maxDurationMs) {
            throw new AppError("TOOL_BUDGET_EXCEEDED", "工具执行时间预算不足", { status: 429 });
          }
        }
        this.recordTrace({
          traceId, tool: name, version: tool.version, risk: tool.risk, status: "ok", attempts,
          startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(this.now()).toISOString(),
          durationMs: this.now() - startedAt, outputBytes: capped.bytes, truncated: capped.truncated,
        });
        return capped.value;
      } finally {
        clearTimeout(budgetTimer);
        context.signal?.removeEventListener("abort", onCallAbort);
        if (state) state.durationMs += this.now() - startedAt;
        this.active.set(name, Math.max(0, this.active.get(name) - 1));
        this.activeTotal--;
      }
    } catch (err) {
      const normalized = normalizeError(err);
      const finishedAt = this.now();
      this.recordTrace({
        traceId, tool: name, version: tool?.version, risk: tool?.risk, status: "error", attempts,
        startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(),
        durationMs: finishedAt - startedAt, error: { code: normalized.code, message: normalized.message, status: normalized.status },
      });
      throw normalized;
    }
  }

  /** @param {{ tool?: string, limit?: number }} [options] */
  getTraces({ tool, limit = 100 } = {}) {
    const traces = tool ? this.traces.filter((trace) => trace.tool === tool) : this.traces;
    return traces.slice(-Math.max(0, limit));
  }
}

module.exports = { ToolRegistry, capOutput, truncateUtf8, utf8Size, isRetryable };
