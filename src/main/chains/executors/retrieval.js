const { AppError } = require("../../lib/errors");
const { clone, nodeConfig, resolvePath, resolveTemplate, throwIfAborted } = require("./helpers");

class RetrievalExecutor {
  async execute(node, input, context, signal) {
    throwIfAborted(signal);
    if (typeof context?.searchMemory !== "function") throw new AppError("CHAIN_RETRIEVAL_UNAVAILABLE", "Retrieval 节点需要 context.searchMemory", { status: 503 });
    const config = nodeConfig(node);
    const scope = { input, args: config.args ?? {} };
    if (context.item !== undefined) scope.item = context.item;
    if (context.index !== undefined) scope.index = context.index;
    const query = config.query !== undefined
      ? resolveTemplate(config.query, scope)
      : resolvePath(scope, config.queryFrom ?? "query", input);
    if (typeof query !== "string" || !query.trim()) throw new AppError("CHAIN_RETRIEVAL_QUERY_REQUIRED", "Retrieval 节点需要查询文本", { status: 400 });
    const topK = config.topK ?? config.limit ?? 5;
    const response = await context.searchMemory({
      query,
      topK,
      projectId: config.projectId ?? context.projectId,
      filters: clone(config.filters),
      minScore: config.minScore,
      source: config.source,
    }, {
      permissions: node.permissions ?? config.permissions ?? context.permissions,
      signal,
    });
    const results = Array.isArray(response) ? response : response?.results ?? response?.matches ?? response?.output ?? [];
    return {
      output: { query, results },
      logs: [`retrieval:${results.length}`],
      status: "succeeded",
      ...(response?.usage ? { usage: response.usage } : {}),
    };
  }
}

module.exports = { RetrievalExecutor };
