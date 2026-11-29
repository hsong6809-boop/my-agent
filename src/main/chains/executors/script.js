const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { AppError } = require("../../lib/errors");
const { nodeConfig, positiveInteger, throwIfAborted } = require("./helpers");

class ScriptExecutor {
  async execute(node, input, context, signal) {
    throwIfAborted(signal);
    const config = nodeConfig(node);
    const runtime = String(config.runtime ?? "javascript").toLowerCase();
    if (!["javascript", "js", "node"].includes(runtime)) {
      throw new AppError("CHAIN_SCRIPT_RUNTIME_UNSUPPORTED", "Script 节点仅支持受限 JavaScript", { status: 400 });
    }
    const source = config.code ?? config.script?.code ?? config.script;
    if (typeof source !== "string" || !source.trim()) {
      throw new AppError("CHAIN_SCRIPT_REQUIRED", "Script 节点需要内联 code", { status: 400 });
    }
    if (Buffer.byteLength(source, "utf8") > 256 * 1024) {
      throw new AppError("CHAIN_SCRIPT_TOO_LARGE", "Script 代码超过 256KB 限制", { status: 413 });
    }
    const timeoutMs = positiveInteger(config.timeoutMs ?? config.timeout ?? node.timeout, 5000, "Script timeoutMs", 30_000);
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, "script-worker.js"), {
        workerData: {
          source,
          input,
          args: config.args ?? config.parameters ?? {},
          timeoutMs,
          nodeId: node.id,
          expression: config.expression,
        },
        resourceLimits: { maxOldGenerationSizeMb: 64, stackSizeMb: 4 },
        stdout: false,
        stderr: false,
      });
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        void worker.terminate().catch(() => {});
        if (error) reject(error);
        else resolve({ ...result, status: "succeeded" });
      };
      const onAbort = () => finish(new AppError("CHAIN_CANCELLED", "Script 执行已取消", { status: 499 }));
      const timer = setTimeout(() => {
        finish(new AppError("CHAIN_SCRIPT_TIMEOUT", `Script 执行超时（${timeoutMs}ms）`, { status: 408 }));
      }, timeoutMs + 1000);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      worker.once("message", (message) => {
        if (message?.ok) {
          finish(null, { output: message.output, logs: Array.isArray(message.logs) ? message.logs : [] });
          return;
        }
        const error = message?.error ?? {};
        if (error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          finish(new AppError("CHAIN_SCRIPT_TIMEOUT", `Script 执行超时（${timeoutMs}ms）`, { status: 408 }));
          return;
        }
        if (/Script 语法无效|Unexpected|Invalid or unexpected token|SyntaxError/.test(error.message ?? "") && !error.code) {
          finish(new AppError("CHAIN_SCRIPT_INVALID", `Script 语法无效: ${error.message}`, { status: 400 }));
          return;
        }
        finish(new AppError(error.code ?? "CHAIN_SCRIPT_FAILED", `Script 执行失败: ${error.message ?? "未知错误"}`, {
          status: error.code === "CHAIN_SCRIPT_TIMEOUT" ? 408 : 500,
          details: error.details,
        }));
      });
      worker.once("error", (error) => {
        finish(new AppError("CHAIN_SCRIPT_FAILED", `Script 工作线程失败: ${error.message}`, { status: 500 }));
      });
      worker.once("exit", (code) => {
        if (!settled && code !== 0) finish(new AppError("CHAIN_SCRIPT_FAILED", `Script 工作线程退出码 ${code}`, { status: 500 }));
      });
    });
  }
}

module.exports = { ScriptExecutor };
