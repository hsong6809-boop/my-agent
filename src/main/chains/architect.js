const { AppError } = require("../lib/errors");
const { createDefinition, PERMISSION_WHITELIST, NODE_TYPES } = require("./models");
const { repairDefinition } = require("./repair");
const { clone, deepMerge, normalizeUsage } = require("./executors/helpers");

const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

/**
 * 执行器实际读取的 config 字段。模型看不到执行器实现，没有这份说明只能猜，
 * 猜出来的 config 能通过保存校验、却会在运行期报字段缺失，所以必须显式给出。
 */
const NODE_CONFIG_SPEC = [
  "## 节点类型与 config（缺必填字段会保存成功但运行失败）",
  "- agent：config.prompt 必填；可选 config.agent、config.model、config.skills[]、config.instructions。",
  "- script：config.script 或 config.code 或 config.expression 必填其一；可选 config.runtime、config.args、config.timeoutMs。",
  "- processor：config.operation 必填，只能取 map、filter、merge、template、format。",
  "    map：config.itemsFrom + 映射规则（config.template 或 config.mapping）；",
  "    filter：config.conditions 或 config.rules 数组，每项 {path,operator,value}；",
  "    merge：config.sources[] + config.mergeRule=concat|deep；",
  "    template：config.template；",
  "    format：config.format=json|text|upper|lower + config.source。",
  "    filter 的 operator 取值：eq,neq,gt,gte,lt,lte,in,not-in,contains,not-contains,exists,truthy,falsy,matches。",
  "- tool：config.toolName（或 config.tool / config.name）必填；可选 config.toolArgs、config.mcpServerId、config.risk、config.approve。",
  "- retrieval：config.source 必填；可选 config.query 或 config.queryFrom、config.topK、config.minScore、config.filters。",
  "- map：config.itemsFrom 必填，config.subflow（或 config.steps）必填，内容是子节点数组；",
  "    另需 config.maxItems（1–100，默认 20）、config.concurrency（1–16）、config.failureStrategy（fail|skip|collect）、config.itemTimeoutMs。",
  "- input 与 human：config.fields[]（或 config.form.fields[]），每项 {name,label,type,required,default}，",
  "    type 常用 text、number、select、boolean；human 可加 config.actions[]（如 approve/reject）。",
  "- subchain：config.chainId 必填；可选 config.versionId、config.inputMapping、config.outputMapping、config.maxDepth。",
  "- validator：config.schema（或 config.inputSchema）必填，是 JSON Schema 对象；可选 config.rules、config.minScore。",
].join("\n");

const EDGE_SPEC = [
  "## 边语义",
  "- kind 只能取 depends、condition、loop。",
  "- condition 边用 {path,operator,value} 描述分支，operator 取值：eq,neq,gt,gte,lt,lte,in,not_in,exists,truthy。",
  "- loop 边必须给 maxIterations；普通依赖不得成环，回边必须显式标成 loop。",
  "- 节点的 dependsOn 与 depends 边表达同一件事，请保持两者一致。",
].join("\n");

/** 一份可运行的最小示例，比纯字段描述更能定住 config 的写法。 */
const FEWSHOT_SPEC = [
  "## 示例（input → agent → validator，注意 config 写法）",
  '{"name":"示例链路","description":"生成并验收一段文案","permissions":["fs.read"],"maxParallel":2,',
  '"nodes":[',
  '{"id":"start","type":"input","name":"收集需求","config":{"fields":[{"name":"topic","label":"主题","type":"text","required":true}]},"dependsOn":[]},',
  '{"id":"write","type":"agent","name":"撰写","config":{"prompt":"围绕 {{topic}} 写一段介绍"},"dependsOn":["start"]},',
  '{"id":"check","type":"validator","name":"验收","config":{"schema":{"type":"object","required":["text"],"properties":{"text":{"type":"string"}}}},"dependsOn":["write"]}],',
  '"edges":[{"id":"e1","from":"start","to":"write","kind":"depends"},{"id":"e2","from":"write","to":"check","kind":"depends"}],',
  '"tests":[],"acceptance":{}}',
].join("\n");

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

function formatHistory(history) {
  if (!Array.isArray(history) || !history.length) return "";
  return history.slice(-6).map((message) => {
    const role = message?.role === "user" ? "用户" : message?.role === "architect" ? "架构师" : "系统";
    const content = typeof message?.content === "string" ? message.content.slice(0, 800) : String(message?.content ?? "");
    return `${role}：${content}`;
  }).join("\n").slice(0, 6_000);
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

  async _createSession(options) {
    const session = await this.engine.createSession({
      title: "Chain architect",
      model: options.model ?? this.defaultModel,
      signal: options.signal,
      projectId: options.projectId,
    });
    const sessionId = session?.id ?? session?.sessionId;
    if (!sessionId) throw new AppError("ARCHITECT_SESSION_INVALID", "架构师会话缺少 sessionId", { status: 502 });
    return sessionId;
  }

  async _generateWithEngine(prompt, options) {
    const startedAt = Date.now();
    let sessionId = options.sessionId || null;
    let created = false;
    const send = (targetSessionId, text) => this.engine.sendMessage(targetSessionId, { text, model: options.model ?? this.defaultModel }, {
      signal: options.signal,
      projectId: options.projectId,
      timeoutMs: options.timeoutMs,
    });
    try {
      if (!sessionId) {
        sessionId = await this._createSession(options);
        created = true;
      }
      const result = await send(sessionId, prompt);
      return { raw: result?.text ?? result?.output ?? result, usage: normalizeUsage(result?.usage), sessionId };
    } catch (error) {
      if (sessionId && !created) {
        // 复用的会话可能已被删除或失效：带上有界对话历史新建一次，避免用户被迫从头再说一遍。
        try {
          const fallbackSessionId = await this._createSession(options);
          const context = options.historyText ? `\n\n## 之前的对话\n${options.historyText}` : "";
          const result = await send(fallbackSessionId, `${prompt}${context}`);
          return { raw: result?.text ?? result?.output ?? result, usage: normalizeUsage(result?.usage), sessionId: fallbackSessionId };
        } catch (fallbackError) {
          this.logger.warn("architect session fallback failed", { error: fallbackError.message });
        }
      }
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
    const { requirement, currentDefinition, source, maxNodes = 50, model, signal, projectId, timeoutMs, sessionId, experts = [] } = options;
    const historyText = formatHistory(options.history);
    if (options.history !== undefined && options.history !== null && !Array.isArray(options.history)) {
      throw new AppError("ARCHITECT_HISTORY_INVALID", "history 必须是消息数组", { status: 400 });
    }
    if (typeof requirement !== "string" || !requirement.trim()) throw new AppError("ARCHITECT_REQUIREMENT_REQUIRED", "架构师需要需求描述", { status: 400 });
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 200) throw new AppError("ARCHITECT_NODE_LIMIT", "maxNodes 必须是 1–200 的整数", { status: 400 });
    const prompt = [
      "你是链路架构师。只返回一个 JSON 对象，不要 Markdown、不要解释、不要代码围栏。",
      "",
      "## 输出结构",
      "顶层字段：name,description,inputSchema,outputSchema,nodes,edges,tests,acceptance,permissions,maxParallel,summary,changedNodeIds。",
      "node 字段：id,type,name,config,inputSchema,outputSchema,dependsOn,permissions,timeout,retries。",
      "edge 字段：id,from,to,kind,condition,maxIterations。",
      `node.type 只能取：${NODE_TYPES.join("、")}。`,
      "",
      NODE_CONFIG_SPEC,
      "",
      EDGE_SPEC,
      "",
      "## 权限",
      `链路级与节点级都只能使用标准 token：${PERMISSION_WHITELIST.join("、")}。`,
      "不要写中文、缩写或自定义权限名；节点权限必须是链路级权限的子集。",
      "常见映射：访问行情/新闻/网页数据用 network.fetch；调用 MCP 或外部工具用 mcp.use；读文件用 fs.read；写文件用 fs.write。",
      "禁止发明 market_data.read、news.read、llm.inference 这类名字。",
      "",
      "## 条件边与拓扑（必须遵守）",
      "条件边必须写成 {\"field\":\"result.approved\",\"op\":\"eq\",\"value\":true}。",
      `op 只能是：${["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "exists", "truthy"].join("、")}；不能写 path、operator。`,
      "普通依赖不能形成环；回边必须使用 kind:\"loop\"，并提供 condition 与 maxIterations。",
      "validate 节点不得再指回 finalize 或更早的生成节点；必须至少有一个入口和一个出口节点。",
      "节点数控制在 3–10 个；确实需要更多时再说明理由。",
      Array.isArray(experts) && experts.length
        ? [
          "config.agent 只能填写下列专家 id（expert-xxx），或留空使用默认 Agent；不要发明其他名字。",
          "## 可用专家",
          ...experts.map((item) => `- ${item.agentName}：${item.name}${item.description ? ` — ${item.description}` : ""}`),
        ].join("\n")
        : "config.agent 默认留空；不要发明 research-architect、report-writer 这类 Agent 模板名。",
      "Retrieval 只检索本地记忆/知识库，不是联网搜索；需要联网或抓网页请使用 tool 节点（如 browser / web）。",
      "Map 的 itemsFrom 使用上游输出的直接字段路径（如 researchQuestions），不要写节点 id 或 result 前缀；子流程内引用当前条目用 {{item.xxx}}。",
      "tests 必须带 id；expected 只写完整的期望输出；不要写 {valid:true}、{error:true} 这类元断言，不确定就省略 expected。",
      "",
      "## 硬性约束",
      `节点总数不得超过 ${maxNodes}；maxParallel 默认 4。`,
      "修改现有链路时，未提及的节点、测试与权限必须保留，不得删除未提及的节点。",
      "不得在运行时生成新拓扑；需要按列表展开请使用 map 节点。",
      "",
      FEWSHOT_SPEC,
      "",
      `## 需求\n${requirement}`,
      currentDefinition ? `## 现有定义\n${JSON.stringify(currentDefinition)}` : "",
      sourceText(source) ? `## 来源材料\n${sourceText(source)}` : "",
      historyText && !sessionId ? `## 之前的对话\n${historyText}` : "",
    ].filter(Boolean).join("\n");
    let generated;
    if (typeof this.generator === "function") {
      generated = await this.generator(prompt, { requirement, currentDefinition, source, maxNodes, model, signal, projectId });
    } else {
      generated = await this._generateWithEngine(prompt, { model, signal, projectId, timeoutMs, sessionId, historyText });
    }
    const raw = parseJsonObject(generated?.raw ?? generated);
    const definition = normalizeDefinition(raw, currentDefinition, maxNodes);
    const repaired = repairDefinition(definition);
    this.logger.info("architect definition generated", {
      nodeCount: repaired.definition.nodes.length,
      changedNodeIds: repaired.definition.changedNodeIds,
      repairWarnings: repaired.warnings.length,
    });
    if (repaired.warnings.length) {
      this.logger.warn?.("architect output repaired", { warnings: repaired.warnings.slice(0, 20) });
    }
    return {
      definition: repaired.definition,
      warnings: repaired.warnings,
      summary: repaired.definition.summary,
      changedNodeIds: repaired.definition.changedNodeIds,
      usage: generated?.usage ?? {},
      sessionId: generated?.sessionId ?? sessionId,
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
