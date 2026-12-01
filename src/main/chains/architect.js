const { AppError } = require("../lib/errors");
const { createDefinition, PERMISSION_WHITELIST } = require("./models");
const { clone, deepMerge, normalizeUsage } = require("./executors/helpers");

const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

const FENCED_BLOCK = /```(?:json)?\s*([\s\S]*?)```/gi;

function firstBalancedObjectSlice(text) {
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') { inString = true; continue; }
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, index + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return text.slice(start, index + 1);
        } catch {
          // Not a complete object; keep scanning from the next brace.
        }
        break;
      }
    }
  }
  return null;
}

function jsonCandidates(text) {
  const candidates = [text];
  for (const match of text.matchAll(FENCED_BLOCK)) candidates.push(match[1].trim());
  const balanced = firstBalancedObjectSlice(text);
  if (balanced) candidates.push(balanced);
  return candidates.filter(Boolean);
}

function parseJsonObject(value) {
  let candidate = value;
  for (let depth = 0; depth < 4 && candidate && typeof candidate === "object" && !Array.isArray(candidate); depth += 1) {
    if (candidate.definition && typeof candidate.definition === "object") candidate = candidate.definition;
    else if (typeof candidate.text === "string") candidate = candidate.text;
    else if (typeof candidate.output === "string") candidate = candidate.output;
    else if (typeof candidate.raw === "string") candidate = candidate.raw;
    else return clone(candidate);
  }
  if (typeof candidate !== "string") throw new AppError("ARCHITECT_INVALID_JSON", "架构师必须返回 JSON 对象", { status: 502 });
  let lastError = "未找到 JSON 对象";
  for (const slice of jsonCandidates(candidate.trim())) {
    try {
      const parsed = JSON.parse(slice);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        lastError = "JSON 顶层必须是对象";
        continue;
      }
      return parsed;
    } catch (error) {
      lastError = error.message;
    }
  }
  throw new AppError("ARCHITECT_INVALID_JSON", `架构师 JSON 解析失败: ${lastError}`, { status: 502 });
}

function normalizeSchema(value, fallback) {
  const schema = value === undefined ? clone(fallback) : value;
  if (schema === undefined || schema === null || schema === "") return undefined;
  if (typeof schema === "string") {
    try { return JSON.parse(schema); } catch (error) {
      throw new AppError("ARCHITECT_SCHEMA_INVALID", `Schema 不是合法 JSON: ${error.message}`, { status: 400 });
    }
  }
  if (typeof schema !== "object" || Array.isArray(schema)) throw new AppError("ARCHITECT_SCHEMA_INVALID", "Schema 必须是 JSON 对象", { status: 400 });
  return clone(schema);
}

/**
 * 权限在链路内部统一用 token 数组表示，但前端会把它们归一化成布尔对象。
 * 两条路径都必须接受，否则"修改已有链路"时回传的对象会直接令架构师失败。
 */
function normalizePermissions(value, fallback) {
  const permissions = clone(value === undefined ? fallback : value) ?? [];
  if (Array.isArray(permissions)) return permissions;
  if (permissions && typeof permissions === "object") {
    const tokens = [];
    for (const [key, granted] of Object.entries(permissions)) {
      if (key === "tools") {
        // tools 是工具名列表，不是权限 token；有工具授权即折算为 mcp.use，
        // 直接展开会把 "bash" 之类当成权限名而误报白名单错误。
        if (Array.isArray(granted) && granted.filter((item) => typeof item === "string" && item.trim()).length > 0) {
          tokens.push("mcp.use");
        }
        continue;
      }
      if (granted === true) tokens.push(key);
    }
    return tokens;
  }
  throw new AppError("ARCHITECT_PERMISSIONS_INVALID", "permissions 必须是数组或权限对象", { status: 400 });
}

function normalizeNode(raw, current) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
    throw new AppError("ARCHITECT_NODE_INVALID", "架构师输出了无效节点", { status: 400 });
  }
  if (raw.config !== undefined && (!raw.config || typeof raw.config !== "object" || Array.isArray(raw.config))) {
    throw new AppError("ARCHITECT_NODE_INVALID", `节点 ${raw.id} 的 config 必须是对象`, { status: 400 });
  }
  const config = raw.config === undefined
    ? clone(current?.config ?? {})
    : deepMerge(current?.config ?? {}, raw.config);
  const normalized = {
    ...clone(current ?? {}),
    id: raw.id,
    type: String(raw.type ?? current?.type ?? "agent").toLowerCase(),
    name: raw.name ?? current?.name ?? raw.id,
    config,
    ...(normalizeSchema(raw.inputSchema, current?.inputSchema) !== undefined ? { inputSchema: normalizeSchema(raw.inputSchema, current?.inputSchema) } : {}),
    ...(normalizeSchema(raw.outputSchema, current?.outputSchema) !== undefined ? { outputSchema: normalizeSchema(raw.outputSchema, current?.outputSchema) } : {}),
    // 根节点通常不带 dependsOn，这里必须兜底成空数组：下面的 Array.isArray 校验
    // 会把"字段缺失"直接判为非法，导致架构师输出的合法链路整条失败。
    dependsOn: clone(raw.dependsOn ?? current?.dependsOn ?? []),
    permissions: normalizePermissions(raw.permissions, current?.permissions),
  };
  if (!Array.isArray(normalized.dependsOn)) throw new AppError("ARCHITECT_NODE_INVALID", `节点 ${raw.id} 的 dependsOn 必须是数组`, { status: 400 });
  for (const field of ["timeout", "retries"]) {
    if (raw[field] !== undefined) normalized[field] = raw[field];
  }
  return normalized;
}

function edgeKey(edge) {
  return `${edge.from}\u0000${edge.to}\u0000${edge.kind ?? "depends"}`;
}

function normalizeEdge(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AppError("ARCHITECT_EDGE_INVALID", "架构师输出了无效边", { status: 400 });
  const from = raw.from ?? raw.source;
  const to = raw.to ?? raw.target;
  if (typeof from !== "string" || typeof to !== "string" || !from || !to) {
    throw new AppError("ARCHITECT_EDGE_INVALID", "边需要 from/to 节点", { status: 400 });
  }
  return {
    ...clone(raw),
    id: raw.id ?? `edge-${index + 1}-${from}-${to}`,
    from,
    to,
    kind: raw.kind ?? "depends",
  };
}

function currentEdges(definition) {
  if (Array.isArray(definition?.edges)) return definition.edges.map(normalizeEdge);
  return (definition?.nodes ?? []).flatMap((node) => (node.dependsOn ?? []).map((from, index) => ({
    id: `${node.id}-depends-${index}`,
    from,
    to: node.id,
    kind: "depends",
  })));
}

function mergeNodes(rawNodes, currentNodes, deletedIds) {
  const previous = new Map(currentNodes.map((node) => [node.id, node]));
  const merged = new Map();
  const changed = new Set();
  for (const raw of rawNodes) {
    const existing = previous.get(raw.id);
    const node = normalizeNode(raw, existing);
    if (node.delete === true || node.removed === true || deletedIds.has(node.id)) continue;
    delete node.delete;
    delete node.removed;
    merged.set(node.id, node);
    previous.delete(node.id);
    changed.add(node.id);
  }
  for (const node of previous.values()) {
    if (!deletedIds.has(node.id)) merged.set(node.id, clone(node));
  }
  return { nodes: [...merged.values()], changed };
}

function mergeEdges(rawDefinition, definition, currentDefinition, changedNodeIds) {
  const nodeIds = new Set(definition.nodes.map((node) => node.id));
  let edges = currentEdges(currentDefinition);
  const generatedEdges = Array.isArray(rawDefinition.edges)
    ? rawDefinition.edges.map(normalizeEdge)
    : (rawDefinition.nodes ?? []).flatMap((node) => Array.isArray(node.dependsOn)
      ? node.dependsOn.map((from, index) => ({ id: `${node.id}-depends-${index}`, from, to: node.id, kind: "default" }))
      : []);
  if (Array.isArray(rawDefinition.edges) || generatedEdges.length) {
    const generatedKeys = new Set(generatedEdges.map(edgeKey));
    const generatedIds = new Set(generatedEdges.map((edge) => edge.id));
    const replacedInputs = new Set();
    if (!Array.isArray(rawDefinition.edges)) {
      for (const raw of rawDefinition.nodes ?? []) {
        if (Array.isArray(raw.dependsOn) && changedNodeIds.has(raw.id)) replacedInputs.add(raw.id);
      }
    }
    edges = edges.filter((edge) => !generatedIds.has(edge.id) && !generatedKeys.has(edgeKey(edge))
      && !(edge.kind !== "loop" && replacedInputs.has(edge.to)));
    edges.push(...generatedEdges);
  }
  const unique = new Map();
  for (const edge of edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
    if (edge.from === edge.to && edge.kind !== "loop") continue;
    unique.set(edgeKey(edge), edge);
  }
  return [...unique.values()];
}

function normalizeDefinition(raw, currentDefinition, maxNodes) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AppError("ARCHITECT_DEFINITION_INVALID", "架构师定义必须是对象", { status: 400 });
  const current = currentDefinition && typeof currentDefinition === "object" ? currentDefinition : {};
  const rawNodes = raw.nodes ?? [];
  if (!Array.isArray(raw.nodes) && currentDefinition) {
    // A modification response may describe only changed nodes.
  } else if (!Array.isArray(rawNodes)) {
    throw new AppError("ARCHITECT_NODES_INVALID", "nodes 必须是数组", { status: 400 });
  }
  const deletedIds = new Set(Array.isArray(raw.deletedNodeIds) ? raw.deletedNodeIds : []);
  const { nodes, changed } = mergeNodes(rawNodes, Array.isArray(current.nodes) ? current.nodes : [], deletedIds);
  if (!nodes.length) throw new AppError("ARCHITECT_NODES_REQUIRED", "链路至少需要一个节点", { status: 400 });
  if (nodes.length > maxNodes) throw new AppError("ARCHITECT_NODE_LIMIT", `链路节点数 ${nodes.length} 超过上限 ${maxNodes}`, { status: 400 });
  for (const id of raw.changedNodeIds ?? []) changed.add(id);
  const edges = mergeEdges(raw, { nodes }, current, changed);
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) if (edge.kind !== "loop") incoming.get(edge.to)?.push(edge.from);
  for (const node of nodes) {
    if (changed.has(node.id) && (raw.nodes ?? []).some((item) => item.id === node.id && item.dependsOn !== undefined)) {
      node.dependsOn = [...new Set(incoming.get(node.id) ?? [])];
    }
  }
  const maxParallel = raw.maxParallel ?? current.maxParallel ?? 4;
  if (!Number.isSafeInteger(maxParallel) || maxParallel < 1 || maxParallel > 16) {
    throw new AppError("ARCHITECT_PARALLEL_INVALID", "maxParallel 必须是 1–16 的整数", { status: 400 });
  }
  return createDefinition({
    ...clone(current),
    name: raw.name ?? current.name ?? "未命名链路",
    description: raw.description ?? current.description ?? "",
    inputSchema: normalizeSchema(raw.inputSchema, current.inputSchema) ?? { type: "object" },
    outputSchema: normalizeSchema(raw.outputSchema, current.outputSchema) ?? { type: "object" },
    nodes,
    edges,
    tests: clone(raw.tests ?? current.tests ?? []),
    acceptance: clone(raw.acceptance ?? current.acceptance ?? {}),
    permissions: normalizePermissions(raw.permissions, current.permissions),
    maxParallel,
    summary: raw.summary ?? current.summary ?? raw.description ?? current.description ?? "",
    changedNodeIds: [...changed],
  });
}

function sourceText(source) {
  if (!source) return "";
  if (source.type === "session") {
    const messages = Array.isArray(source.messages) ? source.messages.slice(-60) : [];
    return JSON.stringify({ type: "session", id: source.id, messages }).slice(0, 100_000);
  }
  if (source.type === "skill") return JSON.stringify({ type: "skill", id: source.id, content: String(source.content ?? "") }).slice(0, 100_000);
  return JSON.stringify(source).slice(0, 100_000);
}

function normalizeBudget(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return { maxCostUsd: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value.budget && typeof value.budget === "object" && !Array.isArray(value.budget) ? value.budget : value;
  const maxCostUsd = source.maxCostUsd ?? source.maxCost;
  return {
    ...(Number.isFinite(source.maxTokens) ? { maxTokens: source.maxTokens } : {}),
    ...(Number.isFinite(maxCostUsd) ? { maxCostUsd } : {}),
    ...(Number.isFinite(source.maxDurationMs) ? { maxDurationMs: source.maxDurationMs } : {}),
  };
}

function normalizeRounds(options, fallback) {
  const candidate = options && typeof options === "object"
    ? options.maxRepairRounds ?? options.maxRounds
    : undefined;
  if (Number.isSafeInteger(candidate) && candidate >= 1) return candidate;
  return Number.isSafeInteger(fallback) && fallback >= 1 ? fallback : 3;
}

class ArchitectService {
  constructor(options = {}) {
    const { engine, defaultModel, store, logger = quietLogger, generate, generator, maxRepairRounds = 3, repairBudget = 3 } = options;
    const adapter = typeof generator === "function" ? generator : typeof generate === "function" ? generate : null;
    if (!adapter && (!engine || typeof engine.createSession !== "function" || typeof engine.sendMessage !== "function")) {
      throw new AppError("ARCHITECT_ENGINE_REQUIRED", "ArchitectService 需要 engine 或 generate", { status: 400 });
    }
    this.engine = engine;
    this.defaultModel = defaultModel;
    this.store = store;
    this.logger = logger.child ? logger.child({ component: "chain-architect" }) : logger;
    this.generator = adapter;
    this.repairBudget = {
      repairRounds: 0,
      maxRepairRounds: normalizeRounds(repairBudget, maxRepairRounds),
      noImprovementRounds: 0,
      budget: normalizeBudget(repairBudget),
      usage: { tokens: 0, costUsd: 0, durationMs: 0 },
      stopReason: null,
    };
  }

  async _generateWithEngine(prompt, options) {
    const startedAt = Date.now();
    let sessionId;
    try {
      const session = await this.engine.createSession({
        title: "Chain architect",
        model: options.model ?? this.defaultModel,
        signal: options.signal,
        projectId: options.projectId,
      });
      sessionId = session?.id ?? session?.sessionId;
      if (!sessionId) throw new AppError("ARCHITECT_SESSION_INVALID", "架构师会话缺少 sessionId", { status: 502 });
      const result = await this.engine.sendMessage(sessionId, { text: prompt, model: options.model ?? this.defaultModel }, {
        signal: options.signal,
        projectId: options.projectId,
        timeoutMs: options.timeoutMs,
      });
      return { raw: result?.text ?? result?.output ?? result, usage: normalizeUsage(result?.usage), sessionId };
    } catch (error) {
      if (sessionId && typeof this.engine.abortSession === "function") {
        try { await this.engine.abortSession(sessionId, { signal: options.signal }); } catch { /* Preserve the architect error. */ }
      }
      throw error;
    } finally {
      const usage = normalizeUsage(options.usage);
      this.repairBudget.usage.durationMs += usage.durationMs || Date.now() - startedAt;
    }
  }

  async generate(options = {}) {
    const { requirement, currentDefinition, source, maxNodes = 50, model, signal, projectId, timeoutMs } = options;
    if (typeof requirement !== "string" || !requirement.trim()) throw new AppError("ARCHITECT_REQUIREMENT_REQUIRED", "架构师需要需求描述", { status: 400 });
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 200) throw new AppError("ARCHITECT_NODE_LIMIT", "maxNodes 必须是 1–200 的整数", { status: 400 });
    const prompt = [
      "你是链路架构师。只返回一个 JSON 对象，不要 Markdown 或解释。",
      "JSON 字段: name,description,inputSchema,outputSchema,nodes,edges,tests,acceptance,permissions,maxParallel,summary,changedNodeIds。",
      "nodes 每项包含 id,type,name,config,inputSchema,outputSchema,dependsOn,permissions,timeout,retries。",
      "edges 每项包含 id,from,to,kind,condition,maxIterations。类型仅限 agent/script/processor/tool/retrieval/map/input/human/subchain/validator。",
      "修改现有链路时，未提及的节点、测试和权限必须保留；不得删除未提及节点，不得运行时生成拓扑。",
      `节点总数不得超过 ${maxNodes}，默认 maxParallel 为 4。权限提升必须显式列出。`,
      `permissions 只能使用以下标准值，不要写中文或其它别名: ${PERMISSION_WHITELIST.join(", ")}。节点权限必须包含在链路级 permissions 中。`,
      `需求:\n${requirement}`,
      currentDefinition ? `现有定义:\n${JSON.stringify(currentDefinition)}` : "",
      sourceText(source) ? `来源材料:\n${sourceText(source)}` : "",
    ].filter(Boolean).join("\n\n");
    let generated;
    if (typeof this.generator === "function") {
      generated = await this.generator(prompt, { requirement, currentDefinition, source, maxNodes, model, signal, projectId });
    } else {
      generated = await this._generateWithEngine(prompt, { model, signal, projectId, timeoutMs });
    }
    const raw = parseJsonObject(generated?.raw ?? generated);
    const definition = normalizeDefinition(raw, currentDefinition, maxNodes);
    this.logger.info("architect definition generated", { nodeCount: definition.nodes.length, changedNodeIds: definition.changedNodeIds });
    return {
      definition,
      summary: definition.summary,
      changedNodeIds: definition.changedNodeIds,
      usage: generated?.usage ?? {},
      sessionId: generated?.sessionId,
    };
  }

  get repairStopped() {
    return Boolean(this.repairBudget.stopReason);
  }

  resetRepairBudget() {
    this.repairBudget.repairRounds = 0;
    this.repairBudget.noImprovementRounds = 0;
    this.repairBudget.usage = { tokens: 0, costUsd: 0, durationMs: 0 };
    this.repairBudget.stopReason = null;
    delete this.repairBudget.lastScore;
    return clone(this.repairBudget);
  }

  restoreRepairBudget(state) {
    if (!state || typeof state !== "object") return this.resetRepairBudget();
    this.repairBudget.repairRounds = Number.isSafeInteger(state.repairRounds) ? state.repairRounds : 0;
    this.repairBudget.maxRepairRounds = Number.isSafeInteger(state.maxRepairRounds) && state.maxRepairRounds > 0
      ? state.maxRepairRounds
      : this.repairBudget.maxRepairRounds;
    this.repairBudget.noImprovementRounds = Number.isSafeInteger(state.noImprovementRounds) ? state.noImprovementRounds : 0;
    this.repairBudget.budget = normalizeBudget(state.budget);
    this.repairBudget.usage = {
      tokens: Number(state.usage?.tokens) || 0,
      costUsd: Number(state.usage?.costUsd) || 0,
      durationMs: Number(state.usage?.durationMs) || 0,
    };
    this.repairBudget.stopReason = state.stopReason ?? null;
    if (Number.isFinite(state.lastScore)) this.repairBudget.lastScore = state.lastScore;
    else delete this.repairBudget.lastScore;
    return clone(this.repairBudget);
  }

  snapshotRepairBudget() {
    return clone(this.repairBudget);
  }

  canRepair() {
    return !this.repairBudget.stopReason;
  }

  budgetExceeded() {
    const { budget, usage } = this.repairBudget;
    return (Number.isFinite(budget.maxTokens) && usage.tokens > budget.maxTokens)
      || (Number.isFinite(budget.maxCostUsd) && usage.costUsd > budget.maxCostUsd)
      || (Number.isFinite(budget.maxDurationMs) && usage.durationMs > budget.maxDurationMs);
  }

  recordRepairOutcome(outcome = {}) {
    const state = this.repairBudget;
    const usage = normalizeUsage(outcome.usage ?? {});
    state.usage.tokens += usage.totalTokens;
    state.usage.costUsd += usage.costUsd;
    state.usage.durationMs += usage.durationMs;
    const score = typeof outcome.score === "number" && Number.isFinite(outcome.score) ? outcome.score : undefined;
    const improved = outcome.improved ?? (score !== undefined && typeof state.lastScore === "number" ? score > state.lastScore : undefined);
    if (score !== undefined) state.lastScore = score;
    if (improved === true) state.noImprovementRounds = 0;
    else if (improved === false) state.noImprovementRounds += 1;
    if (state.noImprovementRounds >= 2) state.stopReason = "no_improvement";
    else if (state.repairRounds >= state.maxRepairRounds) state.stopReason = "max_rounds";
    else if (this.budgetExceeded()) state.stopReason = "budget_exceeded";
    return !state.stopReason;
  }

  async repair(options = {}) {
    const { currentDefinition, feedback, requirement = "根据测试报告修复链路", source, maxNodes = 50, signal, previousScore, projectId } = options;
    if (!this.canRepair()) throw new AppError("ARCHITECT_REPAIR_STOPPED", `自动修复已停止: ${this.repairBudget.stopReason}`, { status: 429 });
    const result = await this.generate({
      requirement: `${requirement}\n\n测试反馈:\n${typeof feedback === "string" ? feedback : JSON.stringify(feedback ?? {})}`,
      currentDefinition,
      source,
      maxNodes,
      signal,
      projectId,
    });
    this.repairBudget.repairRounds += 1;
    if (typeof previousScore === "number" && Number.isFinite(previousScore)) this.repairBudget.lastScore = previousScore;
    const usage = normalizeUsage(result.usage ?? {});
    this.repairBudget.usage.tokens += usage.totalTokens;
    this.repairBudget.usage.costUsd += usage.costUsd;
    this.repairBudget.usage.durationMs += usage.durationMs;
    if (this.repairBudget.repairRounds >= this.repairBudget.maxRepairRounds) {
      this.repairBudget.stopReason = "max_rounds";
    } else if (this.budgetExceeded()) {
      this.repairBudget.stopReason = "budget_exceeded";
    }
    return result;
  }
}

module.exports = { ArchitectService, normalizeDefinition, parseJsonObject };
