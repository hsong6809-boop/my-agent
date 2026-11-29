const { AppError } = require("../../lib/errors");
const { clone, nodeConfig, resolveTemplate, throwIfAborted } = require("./helpers");

class ToolExecutor {
  async execute(node, input, context, signal) {
    throwIfAborted(signal);
    if (typeof context?.invokeTool !== "function") throw new AppError("CHAIN_TOOL_UNAVAILABLE", "Tool 节点需要 context.invokeTool", { status: 503 });
    const config = nodeConfig(node);
    const name = config.toolName ?? config.tool ?? config.name;
    if (typeof name !== "string" || !name) throw new AppError("CHAIN_TOOL_NAME_REQUIRED", "Tool 节点需要工具名称", { status: 400 });
    const scope = { input, args: config.args ?? {} };
    const args = config.arguments !== undefined
      ? resolveTemplate(config.arguments, scope)
      : config.toolArgs !== undefined
        ? resolveTemplate(config.toolArgs, scope)
        : config.args !== undefined
          ? resolveTemplate(config.args, scope)
          : config.inputMapping !== undefined
            ? resolveTemplate(config.inputMapping, scope)
            : clone(input);
    let output;
    try {
      output = await context.invokeTool(name, args, {
        permissions: node.permissions ?? config.permissions ?? context.permissions,
        approved: context.approvals?.[node.id] === true,
        approve: config.approve ?? context.approve,
        mcpServerId: config.mcpServerId,
        signal,
        budget: config.budget ?? context.budget,
      });
    } catch (error) {
      if (error?.code === "CHAIN_APPROVAL_REQUIRED") {
        return {
          output: null,
          logs: [`tool:${name}:approval_required`],
          status: "waiting_permission",
          waiting: {
            kind: "permission",
            title: "等待工具调用审批",
            description: `节点「${node.name ?? node.id}」请求调用 ${name}。`,
            config: {
              approvalType: "tool",
              tool: name,
              args,
              permissions: node.permissions ?? config.permissions ?? context.permissions,
              risk: config.risk ?? "medium",
            },
          },
        };
      }
      throw error;
    }
    return { output, logs: [`tool:${name}`], status: "succeeded", ...(output?.usage ? { usage: output.usage } : {}) };
  }
}

module.exports = { ToolExecutor };
