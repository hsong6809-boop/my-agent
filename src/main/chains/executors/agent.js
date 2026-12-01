const { AppError } = require("../../lib/errors");
const { emit, errorRecord, nodeConfig, normalizeUsage, resolveTemplate, throwIfAborted } = require("./helpers");

function parseAgentText(text) {
  const value = String(text ?? "").trim();
  if (!value) return { text: "" };
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(value);
  try { return JSON.parse(fenced ? fenced[1] : value); } catch { return { text: value }; }
}

function responseText(result) {
  if (typeof result === "string") return result;
  if (result && typeof result.text === "string") return result.text;
  if (result && typeof result.content === "string") return result.content;
  if (result && typeof result.output === "string") return result.output;
  return "";
}

async function boundSkills(config, services) {
  const requested = config.skills ?? nodeConfig({ config }).skills;
  if (!Array.isArray(requested) || !requested.length) return [];
  const store = services?.skills ?? services?.skillStore;
  const resolved = [];
  for (const item of requested) {
    const reference = typeof item === "string" ? { id: item } : item;
    if (!reference?.id) continue;
    let content;
    if (typeof store?.get === "function") {
      const skill = await store.get(reference.id, { version: reference.version, includeContent: true });
      content = skill?.content;
    } else if (typeof services?.loadSkill === "function") {
      const skill = await services.loadSkill(reference.id, { version: reference.version });
      content = typeof skill === "string" ? skill : skill?.content;
    }
    resolved.push({ id: reference.id, ...(reference.version ? { version: reference.version } : {}), ...(content ? { content } : {}) });
  }
  return resolved;
}

class AgentExecutor {
  async execute(node, input, context, signal) {
    throwIfAborted(signal);
    const config = nodeConfig(node);
    const engine = context?.services?.engine;
    if (!engine || typeof engine.createSession !== "function" || typeof engine.sendMessage !== "function") {
      throw new AppError("CHAIN_ENGINE_UNAVAILABLE", "Agent 节点需要 services.engine", { status: 503 });
    }
    const model = config.model ?? node.model ?? context.defaultModel;
    const agent = config.agent ?? node.agent;
    const projectId = context.projectId;
    const startedAt = Date.now();
    let sessionId;
    try {
      const skills = await boundSkills(config, context.services);
      const session = await engine.createSession({
        title: `Chain ${node.name ?? node.id}`,
        model,
        agent,
        skills,
        signal,
        projectId,
      });
      sessionId = session?.id ?? session?.sessionId ?? (typeof session === "string" ? session : undefined);
      if (!sessionId) throw new AppError("CHAIN_AGENT_SESSION_INVALID", "引擎未返回 Agent sessionId", { status: 502 });
      if (typeof context.registerNodeSession === "function") await context.registerNodeSession(sessionId);
      else if (typeof context.services.registerNodeSession === "function") {
        await context.services.registerNodeSession(context.runId, node.id, sessionId);
      }
      if (context.nodeRun && typeof context.nodeRun === "object") context.nodeRun.sessionId = sessionId;
      emit(context, "chain.agent.session", { nodeId: node.id, sessionId, runId: context.runId });
      const scope = Object.assign(Object.create(null), input && typeof input === "object" && !Array.isArray(input) ? input : {});
      scope.input = input;
      scope.args = config.args ?? {};
      scope.upstream = context.upstream ?? context.dependencies ?? {};
      const prompt = resolveTemplate(config.prompt ?? config.instructions ?? node.prompt ?? "{{input}}", scope);
      const skillText = skills.filter((skill) => skill.content).map((skill) => `<skill id="${skill.id}">\n${skill.content}\n</skill>`).join("\n");
      const result = await engine.sendMessage(sessionId, {
        text: skillText ? `${prompt}\n\n${skillText}` : prompt,
        model,
        agent,
        skills,
      }, {
        signal,
        projectId,
        ...(config.timeoutMs ?? node.timeoutMs ? { timeoutMs: config.timeoutMs ?? node.timeoutMs } : {}),
      });
      throwIfAborted(signal);
      const text = responseText(result);
      let usage = normalizeUsage(result?.usage);
      if (typeof engine.snapshot === "function") {
        const snapshot = engine.snapshot(sessionId);
        const assistant = (snapshot?.messages ?? []).filter((message) => message.role === "assistant");
        const total = assistant.reduce((sum, message) => {
          const tokens = message.tokens ?? {};
          return sum + (Number(tokens.total) || (Number(tokens.input) || 0) + (Number(tokens.output) || 0));
        }, 0);
        const cost = assistant.reduce((sum, message) => sum + (Number(message.cost) || 0), 0);
        usage = normalizeUsage({ ...usage, totalTokens: usage.totalTokens || total, costUsd: usage.costUsd || cost });
      }
      usage.durationMs = Date.now() - startedAt;
      const logs = [...(Array.isArray(result?.logs) ? result.logs : []), `agent:session:${sessionId}`];
      emit(context, "chain.agent.completed", { nodeId: node.id, sessionId, runId: context.runId, usage });
      return {
        output: parseAgentText(text),
        sessionId,
        artifacts: [{ type: "agent-session", sessionId }],
        logs,
        usage,
        status: "succeeded",
      };
    } catch (error) {
      if (sessionId && typeof engine.abortSession === "function") {
        try { await engine.abortSession(sessionId, { projectId, signal }); } catch { /* Preserve the execution error. */ }
      }
      throwIfAborted(signal);
      throw new AppError("CHAIN_AGENT_FAILED", `Agent 执行失败: ${error.message}`, {
        status: error?.status ?? 500,
        details: { ...errorRecord(error), sessionId },
      });
    }
  }
}

module.exports = { AgentExecutor, parseAgentText };
