const { AppError } = require("../../lib/errors");
const {
  addUsage,
  clone,
  deepMerge,
  emit,
  emptyUsage,
  errorRecord,
  getPath,
  nodeConfig,
  positiveInteger,
  resolvePath,
  resolveTemplate,
  throwIfAborted,
} = require("./helpers");

function predefinedSteps(config, context) {
  const source = Array.isArray(config.subflow) ? config.subflow : config.subflow?.steps ?? config.steps;
  if (!Array.isArray(source) || !source.length) {
    throw new AppError("CHAIN_MAP_SUBFLOW_INVALID", "Map 节点需要非空预定义 subflow 步骤", { status: 400 });
  }
  const available = context?.definition?.nodes ?? context?.nodes;
  const steps = source.map((step) => {
    if (typeof step === "string") {
      const found = Array.isArray(available) ? available.find((node) => node.id === step) : available?.[step];
      if (!found) throw new AppError("CHAIN_MAP_SUBFLOW_INVALID", `Map 子流程步骤不存在: ${step}`, { status: 400 });
      return found;
    }
    return step;
  });
  const ids = new Set();
  for (const step of steps) {
    if (!step || typeof step !== "object" || typeof step.id !== "string" || !step.id || typeof step.type !== "string") {
      throw new AppError("CHAIN_MAP_SUBFLOW_INVALID", "Map 子流程步骤需要 id/type", { status: 400 });
    }
    if (ids.has(step.id)) throw new AppError("CHAIN_MAP_SUBFLOW_INVALID", `Map 子流程步骤重复: ${step.id}`, { status: 400 });
    ids.add(step.id);
    if (Array.isArray(step.dependsOn) && step.dependsOn.some((id) => !ids.has(id))) {
      throw new AppError("CHAIN_MAP_SUBFLOW_INVALID", "Map subflow 必须按依赖顺序静态定义", { status: 400 });
    }
  }
  return steps;
}

function mergeOutputs(outputs, config) {
  const rule = typeof config.mergeRule === "object" ? config.mergeRule.type ?? "array" : config.mergeRule ?? "array";
  switch (rule) {
    case "array":
    case "collect":
    case "list": return outputs;
    case "object": return { items: outputs };
    case "keyed": {
      const key = config.mergeKey ?? config.mergeRule?.key ?? "id";
      return outputs.reduce((result, output) => {
        const value = getPath(output, key);
        if (value !== undefined) result[String(value)] = output;
        return result;
      }, {});
    }
    case "concat":
    case "flatten": return outputs.flat();
    case "merge":
    case "deep": return deepMerge(...outputs);
    case "first": return outputs[0];
    case "last": return outputs.at(-1);
    default: throw new AppError("CHAIN_MAP_MERGE_RULE_INVALID", `不支持的 Map mergeRule: ${rule}`, { status: 400 });
  }
}

async function executeItem(item, index, steps, config, context, signal) {
  const initialInput = config.itemInput !== undefined
    ? resolveTemplate(config.itemInput, { input: context.mapInput, item, index })
    : clone(item);
  let previous = initialInput;
  const results = {};
  const artifacts = [];
  const logs = [];
  const usage = emptyUsage();
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
    throwIfAborted(signal);
    const step = steps[stepIndex];
    const stepInput = config.stepInputMapping !== undefined
      ? resolveTemplate(config.stepInputMapping, { input: previous, item, index, previous, results })
      : previous;
    const result = await context.executeNode(step, stepInput, {
      ...context,
      item,
      index,
      mapNodeId: context.mapNodeId,
      mapResults: results,
    }, signal);
    if (result?.status && !["succeeded", "success", "completed"].includes(result.status)) {
      throw Object.assign(new Error(result?.error?.message ?? `Map 步骤 ${step.id} 状态为 ${result.status}`), {
        code: result?.error?.code ?? "CHAIN_MAP_STEP_FAILED",
        details: { nodeId: step.id, result: result?.error },
      });
    }
    previous = result?.output;
    results[step.id] = clone(previous);
    if (Array.isArray(result?.artifacts)) artifacts.push(...result.artifacts);
    if (Array.isArray(result?.logs)) logs.push(...result.logs);
    addUsage(usage, result?.usage);
  }
  return { output: previous, artifacts, logs, usage };
}

class MapExecutor {
  async execute(node, input, context, signal) {
    throwIfAborted(signal);
    if (typeof context?.executeNode !== "function") throw new AppError("CHAIN_MAP_EXECUTE_UNAVAILABLE", "Map 节点需要 context.executeNode", { status: 503 });
    const config = nodeConfig(node);
    const itemsPath = config.itemsFrom ?? "items";
    const items = Array.isArray(input)
      ? input
      : resolvePath(input, itemsPath, undefined) ?? resolvePath(context.outputs, itemsPath, undefined);
    if (!Array.isArray(items)) throw new AppError("CHAIN_MAP_ITEMS_INVALID", `Map itemsFrom 必须解析为数组: ${itemsPath}`, { status: 400 });
    const maxItems = positiveInteger(config.maxItems, 20, "Map maxItems", 100);
    const concurrency = positiveInteger(config.concurrency ?? config.maxConcurrency, 4, "Map concurrency", 16);
    const itemTimeoutMs = positiveInteger(config.itemTimeoutMs ?? config.itemTimeout ?? config.timeout, 30_000, "Map itemTimeoutMs", 300_000);
    const strategy = config.failureStrategy ?? "fail_fast";
    if (!["fail-fast", "fail_fast", "fail", "continue", "skip", "collect"].includes(strategy)) {
      throw new AppError("CHAIN_MAP_FAILURE_STRATEGY_INVALID", `不支持的 Map failureStrategy: ${strategy}`, { status: 400 });
    }
    mergeOutputs([], config);
    const steps = predefinedSteps(config, context);
    const selected = items.slice(0, maxItems);
    const outputs = new Array(selected.length);
    const failures = [];
    const active = new Set();
    const usage = emptyUsage();
    const logs = [];
    const artifacts = [];
    let cursor = 0;
    let stopped = false;
    let succeededCount = 0;
    let failedCount = 0;

    const runWithTimeout = async (item, index) => {
      const controller = new AbortController();
      active.add(controller);
      const onAbort = () => controller.abort(signal.reason);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new AppError("CHAIN_MAP_ITEM_TIMEOUT", `Map 条目 ${index} 执行超时（${itemTimeoutMs}ms）`, { status: 408 });
          controller.abort(error);
          reject(error);
        }, itemTimeoutMs);
      });
      try {
        return await Promise.race([
          executeItem(item, index, steps, config, { ...context, mapInput: input }, controller.signal),
          timeout,
        ]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        active.delete(controller);
      }
    };

    const worker = async () => {
      while (!stopped) {
        throwIfAborted(signal);
        const index = cursor;
        cursor += 1;
        if (index >= selected.length) return;
        try {
          const result = await runWithTimeout(selected[index], index);
          outputs[index] = result.output;
          artifacts.push(...result.artifacts);
          logs.push(...result.logs);
          addUsage(usage, result.usage);
          succeededCount += 1;
          context.appendLog?.(`map:completed:${succeededCount}`);
          emit(context, "chain.map.item", { nodeId: node.id, index, status: "succeeded", runId: context.runId });
        } catch (error) {
          throwIfAborted(signal);
          const failure = { index, item: clone(selected[index]), ...errorRecord(error) };
          failures.push(failure);
          failedCount += 1;
          logs.push(`map:item:${index}:failed:${failure.code}`);
          context.appendLog?.(`map:failed:${failedCount}`);
          emit(context, "chain.map.item", { nodeId: node.id, index, status: "failed", error: failure, runId: context.runId });
          if (["fail-fast", "fail_fast", "fail"].includes(strategy)) {
            stopped = true;
            for (const controller of active) controller.abort(error);
          }
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
    throwIfAborted(signal);
    failures.sort((left, right) => left.index - right.index);
    const failedIndexes = new Set(failures.map((failure) => failure.index));
    const completed = outputs.filter((_, index) => !failedIndexes.has(index));
    const failed = ["fail-fast", "fail_fast", "fail"].includes(strategy) && failures.length > 0;
    if (selected.length < items.length) logs.push(`map:truncated:${items.length - selected.length}`);
    return {
      output: mergeOutputs(completed, config),
      artifacts,
      logs: [...logs, `map:completed:${completed.length}`, `map:failed:${failures.length}`],
      usage,
      failures,
      ...(failed ? { status: "failed", error: failures[0] } : { status: "succeeded" }),
    };
  }
}

module.exports = { MapExecutor };
