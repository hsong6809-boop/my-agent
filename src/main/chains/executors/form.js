const { clone, getPath, nodeConfig } = require("./helpers");

function normalizeForm(node, kind) {
  const config = nodeConfig(node);
  const source = Array.isArray(config.form) ? { fields: config.form } : (config.form ?? {});
  const fields = Array.isArray(source.fields) ? source.fields : Array.isArray(config.fields) ? config.fields : [];
  return {
    version: 1,
    title: source.title ?? config.title ?? node.name ?? (kind === "human" ? "人工审核" : "补充输入"),
    description: source.description ?? config.description ?? "",
    fields: fields.map((field, index) => ({
      type: field?.type ?? "text",
      name: field?.name ?? field?.id ?? `field${index + 1}`,
      label: field?.label ?? field?.name ?? `字段 ${index + 1}`,
      required: field?.required === true,
      ...clone(field ?? {}),
    })),
    ...(source.actions ?? config.actions ? { actions: clone(source.actions ?? config.actions) } : {}),
    submitLabel: source.submitLabel ?? config.submitLabel ?? "提交",
  };
}

function waitingResult(node, input, kind) {
  const config = nodeConfig(node);
  const responsePath = config.responsePath ?? (kind === "human" ? "humanResponse" : "inputResponse");
  const response = getPath(input, responsePath);
  if (response !== undefined) {
    return { output: clone(response), logs: [`${kind}:submitted`], status: "succeeded" };
  }
  const form = normalizeForm(node, kind);
  return {
    output: clone(input),
    status: "waiting_input",
    waiting: {
      type: kind,
      nodeId: node.id,
      form,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    },
    logs: [`${kind}:waiting_input`],
  };
}

class HumanExecutor {
  async execute(node, input) {
    return waitingResult(node, input, "human");
  }
}

class InputExecutor {
  async execute(node, input) {
    return waitingResult(node, input, "input");
  }
}

module.exports = { HumanExecutor, InputExecutor, normalizeForm };
