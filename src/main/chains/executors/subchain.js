const { AppError } = require("../../lib/errors");
const { clone, errorRecord, nodeConfig, positiveInteger, resolveTemplate, throwIfAborted } = require("./helpers");

async function waitForSubchain(started) {
  let current = await started;
  if (current && typeof current.wait === "function") current = await current.wait();
  else if (current?.promise && typeof current.promise.then === "function") current = await current.promise;
  else if (current?.result && typeof current.result.then === "function") current = await current.result;
  if (current?.status === "running" || current?.status === "queued" || current?.status === "waiting_input") {
    throw new AppError("CHAIN_SUBCHAIN_NOT_WAITED", "startSubchain 必须等待子链路结束", { status: 502 });
  }
  return current;
}

class SubchainExecutor {
  async execute(node, input, context, signal) {
    throwIfAborted(signal);
    if (typeof context?.startSubchain !== "function") throw new AppError("CHAIN_SUBCHAIN_UNAVAILABLE", "Subchain 节点需要 context.startSubchain", { status: 503 });
    const config = nodeConfig(node);
    const reference = config.subchain ?? config.reference ?? {};
    const chainId = config.chainId ?? reference.chainId ?? reference.id;
    const versionId = config.versionId ?? reference.versionId;
    if (typeof chainId !== "string" || !chainId) throw new AppError("CHAIN_SUBCHAIN_ID_REQUIRED", "Subchain 节点需要 chainId", { status: 400 });
    const depth = Number(context.subchainDepth ?? context.depth ?? 0);
    const maxDepth = positiveInteger(config.maxDepth ?? context.maxSubchainDepth, 5, "Subchain maxDepth", 20);
    if (depth >= maxDepth) throw new AppError("CHAIN_SUBCHAIN_DEPTH_EXCEEDED", `子链路深度超过上限 ${maxDepth}`, { status: 400 });
    const mappedInput = config.inputMapping !== undefined
      ? resolveTemplate(config.inputMapping, { input, args: config.args ?? {} })
      : clone(input);
    let result;
    try {
      result = await waitForSubchain(context.startSubchain({
        chainId,
        versionId,
        input: mappedInput,
        parentRunId: context.runId,
        parentChainId: context.chainId,
        depth: depth + 1,
        maxDepth,
        permissions: node.permissions ?? config.permissions ?? context.permissions,
        signal,
      }));
    } catch (error) {
      throw new AppError("CHAIN_SUBCHAIN_FAILED", `子链路执行失败: ${error.message}`, { status: error?.status ?? 500, details: errorRecord(error) });
    }
    const childRunId = result?.runId ?? result?.id;
    const childOutput = result?.output ?? result?.result ?? result;
    const output = config.outputMapping !== undefined
      ? resolveTemplate(config.outputMapping, { input: childOutput, output: childOutput, subchain: result })
      : clone(childOutput);
    const failed = result?.status === "failed" || result?.status === "cancelled" || result?.error;
    return {
      output,
      ...(childRunId ? { artifacts: [{ type: "subchain-run", runId: childRunId }] } : {}),
      logs: [`subchain:${chainId}:${childRunId ?? "completed"}`],
      ...(result?.usage ? { usage: result.usage } : {}),
      status: failed ? "failed" : "succeeded",
      ...(failed ? { error: result.error ?? { code: "SUBCHAIN_FAILED", message: "子链路未成功完成" } } : {}),
    };
  }
}

module.exports = { SubchainExecutor };
