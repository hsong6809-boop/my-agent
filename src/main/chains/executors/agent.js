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

function isUnknownAgent(error) {
  return /agent not found|unknown agent|agent 不存在/i.test(String(error?.message ?? ""));
}

/** 链路节点引用专家/团队时，按同一套白名单收紧工具；MCP 工具名在链路上下文里无法枚举，保持默认。 */
function expertToolOverrides(agentName, services) {
  if (typeof agentName !== "string" || !agentName.startsWith("expert-")) return undefined;
  try {
    const team = services?.expertTeams?.resolveAgent?.(agentName);
    const expert = team?.leader ?? services?.experts?.expertForAgent?.(agentName);
    return expert ? services.experts.toolOverrides(expert) : undefined;
  } catch {
    return undefined;
  }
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
    const requestedAgent = config.agent ?? node.agent;
    const projectId = context.projectId;
    const startedAt = Date.now();
    const skills = await boundSkills(config, context.services);
    const skillText = skills.filter((skill) => skill.content).map((skill) => `<skill id="${skill.id}">\n${skill.content}\n</skill>`).join("\n");
    let sessionId;
    let usedAgent = requestedAgent || undefined;
    let fallbackFrom = null;

    const runOnce = async (agent) => {
      const tools = expertToolOverrides(agent, context.services);
      const session = await engine.createSession({
        title: `Chain ${node.name ?? node.id}`,
        model,
        agent,
        skills,
        signal,
        projectId,
      });
      const currentSessionId = session?.id ?? session?.sessionId ?? (typeof session === "string" ? session : undefined);
      if (!currentSessionId) throw new AppError("CHAIN_AGENT_SESSION_INVALID", "引擎未返回 Agent sessionId", { status: 502 });
      sessionId = currentSessionId;
      if (typeof context.registerNodeSession === "function") await context.registerNodeSession(currentSessionId);
      else if (typeof context.services.registerNodeSession === "function") {
        await context.services.registerNodeSession(context.runId, node.id, currentSessionId);
      }
      if (context.nodeRun && typeof context.nodeRun === "object") context.nodeRun.sessionId = currentSessionId;
      emit(context, "chain.agent.session", { nodeId: node.id, sessionId: currentSessionId, runId: context.runId, agent });
      const scope = Object.assign(Object.create(null), input && typeof input === "object" && !Array.isArray(input) ? input : {});
      scope.input = input;
      scope.args = config.args ?? {};
      scope.upstream = context.upstream ?? context.dependencies ?? {};
      // Map/Fan-out 子流程里 Agent 需要用 {{item.xxx}} 引用当前条目。
      if (context.item !== undefined) scope.item = context.item;
      if (context.index !== undefined) scope.index = context.index;
      if (context.mapResults !== undefined) scope.mapResults = context.mapResults;
      const prompt = resolveTemplate(config.prompt ?? config.instructions ?? node.prompt ?? "{{input}}", scope);
      const result = await engine.sendMessage(currentSessionId, {
        text: skillText ? `${prompt}\n\n${skillText}` : prompt,
        model,
        agent,
        skills,
        ...(tools ? { tools } : {}),
      }, {
        signal,
        projectId,
        ...(config.timeoutMs ?? node.timeoutMs ? { timeoutMs: config.timeoutMs ?? node.timeoutMs } : {}),
      });
      return result;
    };

    try {
      let result;
      try {
        result = await runOnce(usedAgent);
      } catch (error) {
        if (!usedAgent || !isUnknownAgent(error)) throw error;
        // 模型常会编造 Agent 模板名；未知模板不应拖垮整个节点，退回默认 Agent 继续执行。
        fallbackFrom = usedAgent;
        usedAgent = undefined;
        if (sessionId && typeof engine.abortSession === "function") {
          try { await engine.abortSession(sessionId, { projectId, signal }); } catch { /* 忽略清理失败 */ }
        }
        sessionId = undefined;
        result = await runOnce(undefined);
      }
      throwIfAborted(signal);
      const text = responseText(result);
      let usage = normalizeUsage(result?.usage);
      if (typeof engine.snapshot === "function" && sessionId) {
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
      if (fallbackFrom) logs.push(`agent:fallback:${fallbackFrom}->default`);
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
