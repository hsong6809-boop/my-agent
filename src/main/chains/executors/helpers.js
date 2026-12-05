const { AppError } = require("../../lib/errors");

const UNSAFE_PATH_PARTS = new Set(["__proto__", "prototype", "constructor"]);

function clone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

function nodeConfig(node) {
  return node?.config && typeof node.config === "object" && !Array.isArray(node.config) ? node.config : {};
}

function pathParts(path) {
  if (Array.isArray(path)) return path.map(String);
  if (typeof path !== "string") return [];
  const normalized = path.replace(/\[(['"]?)([^\]'"]+)\1\]/g, ".$2").replace(/^\.+|\.+$/g, "");
  return normalized.split(".").filter(Boolean);
}

function getPath(value, path, fallback) {
  if (path === undefined || path === null || path === "") return value;
  let current = value;
  for (const part of pathParts(path)) {
    if (UNSAFE_PATH_PARTS.has(part) || current === null || current === undefined) return fallback;
    if (!Object.prototype.hasOwnProperty.call(Object(current), part)) return fallback;
    current = current[part];
  }
  return current;
}

/**
 * 模型生成的路径常带节点 id 或 result 包装（design_research.result.x）。
 * 先精确匹配，再尝试去掉 .result / 节点前缀，避免合法数据因为路径写法不同取不到。
 */
function resolvePath(value, path, fallback) {
  const direct = getPath(value, path, undefined);
  if (direct !== undefined) return direct;
  if (typeof path !== "string" || !path) return fallback;
  const candidates = new Set();
  if (path.includes(".result.")) candidates.add(path.replace(/\.result\./g, "."));
  if (path.startsWith("result.")) candidates.add(path.slice("result.".length));
  const first = path.split(".")[0];
  if (value && typeof value === "object" && first && Object.prototype.hasOwnProperty.call(value, first)) {
    candidates.add(path.slice(first.length + 1));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const found = getPath(value, candidate, undefined);
    if (found !== undefined) return found;
  }
  return fallback;
}

function setPath(target, path, value) {
  const parts = pathParts(path);
  if (!parts.length || parts.some((part) => UNSAFE_PATH_PARTS.has(part))) {
    throw new AppError("CHAIN_INVALID_MAPPING", "映射路径不合法", { status: 400 });
  }
  let current = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!Object.prototype.hasOwnProperty.call(current, part) || !current[part] || typeof current[part] !== "object") {
      current[part] = {};
    }
    current = current[part];
  }
  current[parts.at(-1)] = clone(value);
}

function resolveTemplate(template, scope) {
  if (Array.isArray(template)) return template.map((item) => resolveTemplate(item, scope));
  if (template && typeof template === "object") {
    const result = {};
    for (const [key, value] of Object.entries(template)) {
      if (!UNSAFE_PATH_PARTS.has(key)) result[key] = resolveTemplate(value, scope);
    }
    return result;
  }
  if (typeof template !== "string") return clone(template);
  const exact = /^\s*\{\{([^{}]+)\}\}\s*$/.exec(template);
  if (exact) return clone(getPath(scope, exact[1].trim()));
  return template.replace(/\{\{([^{}]+)\}\}/g, (match, expression) => {
    const value = getPath(scope, expression.trim());
    if (value === undefined) return match;
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

function deepMerge(...values) {
  const result = {};
  for (const value of values) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [key, item] of Object.entries(value)) {
      if (UNSAFE_PATH_PARTS.has(key)) continue;
      if (item && typeof item === "object" && !Array.isArray(item)
        && result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
        result[key] = deepMerge(result[key], item);
      } else {
        result[key] = clone(item);
      }
    }
  }
  return result;
}

function positiveInteger(value, fallback, field, maximum = 2_147_483_647) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new AppError("CHAIN_INVALID_CONFIG", `${field} 必须是 1–${maximum} 的整数`, { status: 400 });
  }
  return value;
}

function nonNegativeNumber(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new AppError("CHAIN_INVALID_CONFIG", `${field} 必须是非负有限数`, { status: 400 });
  }
  return value;
}

function abortError() {
  const error = new AppError("CHAIN_CANCELLED", "链路执行已取消", { status: 499 });
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function errorRecord(error) {
  return {
    code: error?.code ?? "CHAIN_EXECUTOR_ERROR",
    message: String(error?.message ?? error),
    ...(error?.details !== undefined ? { details: clone(error.details) } : {}),
  };
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object") return {};
  const inputTokens = Number(value.inputTokens ?? value.promptTokens ?? value.tokens?.input ?? 0) || 0;
  const outputTokens = Number(value.outputTokens ?? value.completionTokens ?? value.tokens?.output ?? 0) || 0;
  const totalTokens = Number(value.totalTokens ?? value.tokens?.total ?? inputTokens + outputTokens) || 0;
  return {
    ...value,
    tokens: Number(value.tokens?.total ?? value.tokens ?? totalTokens) || totalTokens,
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd: Number(value.costUsd ?? value.cost ?? 0) || 0,
    durationMs: Number(value.durationMs ?? value.elapsedMs ?? 0) || 0,
  };
}

function addUsage(target, value) {
  const usage = normalizeUsage(value);
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.totalTokens += usage.totalTokens;
  target.costUsd += usage.costUsd;
  target.durationMs += usage.durationMs;
  return target;
}

function emptyUsage() {
  return { tokens: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0 };
}

function emit(context, event, payload) {
  if (typeof context?.emit !== "function") return;
  try {
    const result = context.emit(event, payload);
    if (result && typeof result.catch === "function") void result.catch(() => {});
  } catch {
    // Observability must not change execution semantics.
  }
}

async function withTimeout(operation, timeoutMs, signal, code = "CHAIN_ITEM_TIMEOUT") {
  throwIfAborted(signal);
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new AppError(code, `执行超时（${timeoutMs}ms）`, { status: 408 });
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

module.exports = {
  addUsage,
  clone,
  deepMerge,
  emit,
  emptyUsage,
  errorRecord,
  getPath,
  nodeConfig,
  nonNegativeNumber,
  normalizeUsage,
  pathParts,
  positiveInteger,
  resolvePath,
  resolveTemplate,
  setPath,
  throwIfAborted,
  withTimeout,
};
