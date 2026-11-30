import Ajv from "ajv";

const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
  });
}

function getPath(value, path) {
  if (!path) return value;
  return path.replace(/^\$\.?/, "").split(".").reduce((current, key) => current?.[key], value);
}

function stringify(value) {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

export function compileNodePrompt(prompt, input = {}, upstream = {}) {
  return String(prompt ?? "").replace(/{{\s*([^{}]+?)\s*}}/g, (match, raw) => {
    const name = raw.trim();
    if (name === "input.goal") return stringify(input.goal);
    if (name === "upstream.output") return stringify(upstream.output ?? upstream);
    const upstreamMatch = /^upstream\.([A-Za-z0-9_-]+)\.output$/.exec(name);
    if (upstreamMatch) return stringify(upstream[upstreamMatch[1]]);
    return match;
  });
}

function parseResult(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return { summary: "任务已完成" };
  const cleaned = value.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try { return JSON.parse(cleaned); } catch { return { summary: cleaned }; }
}

function taskResult(task) {
  const results = (task.plan?.steps ?? []).map((step) => step.result).filter(Boolean);
  return parseResult(results.at(-1) ?? task.result ?? task.summary ?? "任务已完成");
}

export class AgentExecutor {
  constructor({ bridge = null, fallbackDelayMs = 900 } = {}) {
    this.bridge = bridge;
    this.fallbackDelayMs = fallbackDelayMs;
  }

  async execute({ node, input, context = {}, signal, onEvent }) {
    const prompt = compileNodePrompt(node.config?.prompt, input, context.upstream);
    onEvent?.({ type: "log", text: this.bridge ? "正在通过主程序Agent执行" : "正在使用本地Mock执行" });

    if (!this.bridge?.createTask || !this.bridge?.listTasks) {
      for (let step = 1; step <= 4; step += 1) {
        await wait(this.fallbackDelayMs / 4, signal);
        onEvent?.({ type: "progress", progress: step * 25 });
        onEvent?.({ type: "log", text: `Mock处理步骤 ${step}/4` });
      }
      return {
        status: "succeeded",
        output: { summary: `${node.name}已完成（Mock）`, promptPreview: prompt.slice(0, 240) },
        artifacts: [],
        usage: { tokens: 0, costUsd: 0, elapsedMs: this.fallbackDelayMs },
        details: { progress: 100, executionMode: "mock" },
      };
    }

    const meta = await this.bridge.meta();
    if (!meta.projectId) throw new Error("当前项目不可用，无法启动Agent节点");
    const task = await this.bridge.createTask({
      projectId: meta.projectId,
      title: `链路节点 · ${node.name}`,
      goal: prompt,
      budget: { maxCost: 1, maxDurationMs: (node.timeout ?? 180) * 1000, maxSteps: 6 },
    });

    const abort = async () => {
      await this.bridge.cancelTask?.(task.id).catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });

    try {
      while (!signal?.aborted) {
        const tasks = await this.bridge.listTasks();
        const current = tasks.find((item) => item.id === task.id);
        if (current) {
          const steps = current.plan?.steps ?? [];
          const completed = steps.filter((step) => step.status === "completed" || step.status === "succeeded").length;
          const progress = steps.length ? Math.round((completed / steps.length) * 100) : 12;
          onEvent?.({ type: "progress", progress });
          onEvent?.({ type: "log", text: `Agent任务状态：${current.status}，已完成 ${completed}/${steps.length || 1} 步` });
          if (["succeeded", "failed", "cancelled"].includes(current.status)) {
            if (current.status !== "succeeded") {
              const error = new Error(current.error?.message ?? `Agent任务${current.status}`);
              error.code = current.error?.code ?? "AGENT_NODE_FAILED";
              throw error;
            }
            return {
              status: "succeeded",
              output: taskResult(current),
              artifacts: [],
              usage: {
                tokens: current.usage?.tokens ?? 0,
                costUsd: current.usage?.cost ?? 0,
                elapsedMs: current.usage?.durationMs ?? 0,
              },
              details: { progress: 100, executionMode: "real", taskId: task.id, sessionId: current.sessionId },
            };
          }
        }
        await wait(800, signal);
      }
      throw new DOMException("Aborted", "AbortError");
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}

export class ProcessorExecutor {
  async execute({ node, input, onEvent }) {
    const config = node.config ?? {};
    let output;
    if (config.operation === "merge") {
      output = { ...(input.upstream ?? {}), summary: "已合并上游结果" };
    } else if (config.operation === "filter") {
      const rules = config.rules ?? {};
      const items = getPath(input, rules.source ?? "items") ?? [];
      output = { items: Array.isArray(items) ? items.filter((item) => item?.[rules.field] === rules.equals) : items };
    } else if (config.operation === "template") {
      const template = config.rules?.template ?? "{{summary}}";
      output = { summary: template.replace(/{{\s*([\w.]+)\s*}}/g, (_, key) => stringify(getPath(input, key))) };
    } else {
      const rules = config.rules ?? {};
      output = Object.fromEntries(Object.entries(rules).map(([key, path]) => [key, getPath(input, path)]));
    }
    onEvent?.({ type: "log", text: `已完成${config.operation ?? "map"}处理` });
    return { status: "succeeded", output, artifacts: [], usage: { tokens: 0, costUsd: 0, elapsedMs: 1 }, details: { progress: 100 } };
  }
}

export class ScriptExecutor {
  async execute({ node, input, onEvent }) {
    const ref = node.config?.scriptRef ?? "";
    let output;
    if (ref === "builtin:text-stats") {
      const text = stringify(input.goal ?? input.summary ?? input);
      output = { characters: text.length, lines: text.split("\n").length, summary: "文本统计完成" };
    } else if (ref === "builtin:markdown-check") {
      const text = stringify(input.summary ?? input);
      const issues = [];
      if (!text.trim()) issues.push("内容为空");
      if (text.includes("TODO")) issues.push("包含未完成标记 TODO");
      output = { passed: issues.length === 0, issues, summary: "Markdown检查完成" };
    } else if (ref === "builtin:json-transform" || ref === "builtin:noop") {
      output = { ...input, summary: "JSON转换完成" };
    } else {
      throw new Error(`不支持的受控脚本: ${ref}`);
    }
    onEvent?.({ type: "log", text: `脚本 ${ref} 执行完成` });
    return { status: "succeeded", output, artifacts: [], usage: { tokens: 0, costUsd: 0, elapsedMs: 1 }, details: { progress: 100 } };
  }
}

export class ValidatorExecutor {
  async execute({ node, input, onEvent }) {
    const config = node.config ?? {};
    const target = input.output ?? input;
    let validate;
    try {
      validate = ajv.compile(typeof config.schema === "string" ? JSON.parse(config.schema) : config.schema ?? { type: "object" });
    } catch (error) {
      throw new Error(`验收契约无效: ${error.message}`);
    }
    const valid = validate(target);
    const issues = valid ? [] : (validate.errors ?? []).map((item) => `${item.instancePath || "/"} ${item.message}`);
    const output = { passed: valid, issues, score: valid ? 100 : 60, summary: valid ? "验收通过" : "验收未通过" };
    onEvent?.({ type: "log", text: valid ? "输出契约校验通过" : `发现 ${issues.length} 个验收问题` });
    return {
      status: "succeeded",
      output,
      artifacts: [],
      usage: { tokens: 0, costUsd: 0, elapsedMs: 1 },
      details: { progress: 100, validation: output },
    };
  }
}

export class RetrievalExecutor {
  constructor({ bridge = null } = {}) {
    this.bridge = bridge;
  }

  async execute({ node, input, onEvent }) {
    const query = node.config?.query ?? input.goal ?? input.summary ?? "";
    let results = [];
    if (this.bridge?.searchMemories) {
      const memories = await this.bridge.searchMemories(String(query), { topK: node.config?.topK ?? 5 });
      results = memories.map((memory) => ({ id: memory.id, title: memory.source ?? "项目记忆", content: memory.content, score: memory.score }));
    } else {
      results = [{ id: "local-note", title: "本地知识占位", content: `与“${String(query).slice(0, 80)}”相关的项目资料`, score: 0.5 }];
    }
    onEvent?.({ type: "log", text: `检索到 ${results.length} 条结果` });
    return { status: "succeeded", output: { results, summary: `检索完成，共 ${results.length} 条` }, artifacts: [], usage: { tokens: 0, costUsd: 0, elapsedMs: 1 }, details: { progress: 100 } };
  }
}

export class ToolExecutor {
  async execute({ node, input, onEvent }) {
    const tool = node.config?.toolName ?? "";
    if (tool === "builtin:json-stringify") {
      return { status: "succeeded", output: { summary: stringify(input) }, artifacts: [], usage: { elapsedMs: 1 }, details: { progress: 100 } };
    }
    if (tool === "builtin:noop") {
      return { status: "succeeded", output: { summary: "工具调用完成", input }, artifacts: [], usage: { elapsedMs: 1 }, details: { progress: 100 } };
    }
    throw new Error(`当前版本未接入工具: ${tool}`);
  }
}

export function createExecutorRegistry(bridge = null) {
  return {
    agent: new AgentExecutor({ bridge }),
    processor: new ProcessorExecutor(),
    script: new ScriptExecutor(),
    validator: new ValidatorExecutor(),
    retrieval: new RetrievalExecutor({ bridge }),
    tool: new ToolExecutor(),
  };
}
