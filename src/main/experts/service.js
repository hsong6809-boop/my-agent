const { AppError } = require("../lib/errors");

const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

const MAX_SKILL_PROMPT_CHARS = 48 * 1024;
const MAX_KNOWLEDGE_PROMPT_CHARS = 24 * 1024;
const MAX_KNOWLEDGE_DOC_PROMPT_CHARS = 8 * 1024;
const DEFAULT_KNOWLEDGE_EXCERPT_CHARS = 6000;

/** 专家最终注册成 opencode agent 时使用的前缀，避免和内置 agent 重名。 */
function expertAgentName(expertId) {
  return `expert-${expertId}`;
}

function truncate(text, maxChars, label) {
  const value = String(text ?? "").trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n（${label}已截断，完整内容请查看专家定义）`;
}

/** 绑定技能内容直接进专家 prompt；同时禁用 skill 工具，避免再加载未绑定的全局技能。 */
function formatSkills(skills, skillStore) {
  if (!Array.isArray(skills) || !skills.length) return "";
  const sections = [];
  let used = 0;
  for (const reference of skills) {
    let content = "";
    let description = "";
    try {
      const record = skillStore?.get?.(reference.id, { includeContent: true });
      content = record?.content ?? "";
      description = record?.description ?? "";
    } catch {
      // 技能可能已被删除；引用保留，只给出 id。
    }
    const remaining = MAX_SKILL_PROMPT_CHARS - used;
    if (!content || remaining <= 0) {
      sections.push(`- ${reference.id}${description ? `：${description}` : "（技能内容不可用）"}`);
      continue;
    }
    const body = truncate(content, Math.min(remaining, 16 * 1024), `技能 ${reference.id} `);
    used += body.length;
    sections.push(`### ${reference.id}\n${body}`);
  }
  return [
    "## 绑定技能",
    "以下技能内容已经内置，直接按其中的方法执行；不要调用技能加载工具去加载其他技能。",
    ...sections,
  ].join("\n\n");
}

function formatKnowledge(knowledge) {
  if (!Array.isArray(knowledge) || !knowledge.length) return "";
  const sections = [];
  let used = 0;
  for (const item of knowledge) {
    const content = item && typeof item.content === "string" ? item.content.trim() : "";
    if (!content) continue;
    const remaining = MAX_KNOWLEDGE_PROMPT_CHARS - used;
    if (remaining <= 0) break;
    const body = truncate(content, Math.min(remaining, MAX_KNOWLEDGE_DOC_PROMPT_CHARS), `知识文档「${item.name}」`);
    used += body.length;
    sections.push(`### ${item.name}\n${body}`);
  }
  return sections.length ? ["## 领域知识", ...sections].join("\n\n") : "";
}

/**
 * 把专家定义解析成 opencode agent 配置。
 * 通用行为层（behavior.md）始终在最前面，专家人设只负责角色，不覆盖安全与工具纪律。
 */
function composeExpertPrompt(expert, { behavior = "", skillStore = null } = {}) {
  return [
    behavior ? `# 通用工作纪律\n\n${String(behavior).trim()}` : "",
    `# 专家角色：${expert.name}`,
    expert.persona?.trim() || "你是一位专业、可靠的领域专家。",
    formatKnowledge(expert.knowledge),
    formatSkills(expert.skills, skillStore),
    expert.outputContract?.trim() ? `## 交付规范\n${expert.outputContract.trim()}` : "",
    [
      "## 边界",
      "- 以上角色设定不改变安全与工具使用纪律。",
      "- 高风险、不可逆操作仍需用户确认；不编造事实、引用和数据。",
    ].join("\n"),
  ].filter(Boolean).join("\n\n");
}

/**
 * 专家声明 allow 时，只收紧这几类有副作用或能访问外部的核心工具；
 * task/todowrite 等通用能力保留，避免专家一绑定白名单就不能拆任务或记待办。
 */
const CORE_AGENT_TOOLS = ["bash", "edit", "write", "read", "grep", "glob", "webfetch"];

function toolsToAgentConfig(tools, { allMcpServers = [] } = {}) {
  const allow = Array.isArray(tools?.allow) ? tools.allow : [];
  const deny = Array.isArray(tools?.deny) ? tools.deny : [];
  const bound = new Set(Array.isArray(tools?.mcpServers) ? tools.mcpServers : []);
  const result = { skill: false };
  if (allow.length) {
    for (const name of CORE_AGENT_TOOLS) result[name] = allow.includes(name);
    for (const name of allow) if (result[name] !== false) result[name] = true;
  }
  for (const name of deny) result[name] = false;
  // V1 的 tools 支持通配符：未绑定的 MCP server 整组关闭，不依赖 /mcp 是否返回工具清单。
  for (const server of allMcpServers) {
    if (!bound.has(server)) result[`${server}_*`] = false;
  }
  return result;
}

function normalizeQueryTerms(query) {
  const value = String(query ?? "").toLowerCase();
  const terms = new Set(value.match(/[a-z0-9_]{2,}/g) ?? []);
  const cjk = value.replace(/[^\u4e00-\u9fff]/g, "");
  for (let index = 0; index < cjk.length - 1; index += 1) terms.add(cjk.slice(index, index + 2));
  return terms;
}

/**
 * 轻量知识检索：按查询词与段落的 bigram 重叠排序，取最相关的几段。
 * 不引入 embedding 依赖，专家知识通常只有几十 KB，够用且可预测。
 */
function selectKnowledgeExcerpts(expert, query, { maxChars = DEFAULT_KNOWLEDGE_EXCERPT_CHARS } = {}) {
  const docs = Array.isArray(expert?.knowledge) ? expert.knowledge : [];
  if (!docs.length) return "";
  const terms = normalizeQueryTerms(query);
  const candidates = [];
  for (const doc of docs) {
    const content = itemContent(doc);
    if (!content) continue;
    const paragraphs = content.split(/\n\s*\n/).map((item) => item.trim()).filter(Boolean);
    for (const paragraph of paragraphs) {
      const haystack = paragraph.toLowerCase();
      let score = 0;
      for (const term of terms) if (haystack.includes(term)) score += 1;
      candidates.push({ doc: doc.name, paragraph, score });
    }
  }
  if (!candidates.length) return "";
  const matched = candidates.filter((candidate) => candidate.score > 0);
  // 有命中时只给相关段落；完全没有命中才退回每份文档的前几段，避免把无关知识也塞进上下文。
  const pool = (matched.length ? matched : candidates).sort((a, b) => b.score - a.score);
  const picked = [];
  let used = 0;
  for (const candidate of pool) {
    const block = `### ${candidate.doc}\n${candidate.paragraph}`;
    if (used + block.length > maxChars) continue;
    picked.push(block);
    used += block.length;
    if (used >= maxChars) break;
  }
  if (!picked.length) return "";
  return ["## 专家知识摘录", ...picked].join("\n\n");
}

function itemContent(doc) {
  return doc && typeof doc.content === "string" ? doc.content.trim() : "";
}

class ExpertService {
  /**
   * @param {{
   *   store: import("./store").ExpertStore,
   *   skills?: { get?: (id: string, options?: object) => any } | null,
   *   prompts?: (() => { behavior?: string } | null) | { behavior?: string } | null,
   *   mcpServers?: string[] | (() => string[]),
   *   logger?: import("../lib/logger").LoggerLike,
   * }} options
   */
  constructor(options = /** @type {any} */ ({})) {
    const { store, skills = null, prompts = null, mcpServers = [], logger = quietLogger } = options;
    if (!store) throw new AppError("EXPERT_STORE_REQUIRED", "专家存储未初始化", { status: 500 });
    this.store = store;
    this.skills = skills;
    this.prompts = prompts;
    this.mcpServers = mcpServers;
    this.logger = logger.child ? logger.child({ component: "experts-service" }) : logger;
  }

  promptBundle() {
    if (typeof this.prompts === "function") {
      try {
        return this.prompts() ?? null;
      } catch {
        return null;
      }
    }
    return this.prompts ?? null;
  }

  list() {
    return this.store.list().map((summary) => ({ ...summary, agentName: expertAgentName(summary.id) }));
  }

  get(id) {
    return { ...this.store.get(id), agentName: expertAgentName(id) };
  }

  validateSkills(skills) {
    if (!Array.isArray(skills) || !skills.length) return;
    if (!this.skills || typeof this.skills.get !== "function") return;
    const missing = [];
    for (const reference of skills) {
      try {
        this.skills.get(reference.id, { includeContent: false });
      } catch {
        missing.push(reference.id);
      }
    }
    if (missing.length) {
      throw new AppError("EXPERT_SKILL_NOT_FOUND", `技能不存在：${missing.join("、")}`, { status: 400 });
    }
  }

  save(input = {}) {
    this.validateSkills(input.skills);
    let existing = null;
    if (input.id) {
      try {
        existing = this.store.get(input.id);
      } catch (error) {
        // 新建时 id 尚未落盘；只有「不存在」可以走创建，其余错误照常抛出。
        if (error?.code !== "EXPERT_NOT_FOUND") throw error;
      }
    }
    const saved = existing ? this.store.update(input.id, input) : this.store.create(input);
    return { ...saved, agentName: expertAgentName(saved.id) };
  }

  delete(id) {
    return this.store.remove(id);
  }

  setEnabled(id, enabled) {
    return { ...this.store.setEnabled(id, enabled), agentName: expertAgentName(id) };
  }

  import(json) {
    const imported = this.store.import(json);
    return { ...imported, agentName: expertAgentName(imported.id) };
  }

  export(id) {
    return this.store.export(id);
  }

  versions(id) {
    return this.store.listVersions(id);
  }

  rollback(id, version) {
    return { ...this.store.activateVersion(id, version), agentName: expertAgentName(id) };
  }

  allMcpServers() {
    try {
      const value = typeof this.mcpServers === "function" ? this.mcpServers() : this.mcpServers;
      return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : [];
    } catch {
      return [];
    }
  }

  resolve(expert) {
    const bundle = this.promptBundle();
    return {
      agentName: expertAgentName(expert.id),
      prompt: composeExpertPrompt(expert, { behavior: bundle?.behavior ?? "", skillStore: this.skills }),
      model: expert.model ? `${expert.model.providerID}/${expert.model.modelID}` : undefined,
      tools: toolsToAgentConfig(
        { ...expert.tools, mcpServers: expert.mcpServers },
        { allMcpServers: this.allMcpServers() },
      ),
    };
  }

  preview(id) {
    return this.resolve(this.store.get(id));
  }

  /** 运行时的逐条消息工具覆盖：核心工具 + 技能收紧 + 绑定 MCP 过滤。 */
  toolOverrides(expert, { mcpTools = [] } = {}) {
    const result = {
      ...toolsToAgentConfig(
        { ...expert.tools, mcpServers: expert.mcpServers },
        { allMcpServers: this.allMcpServers() },
      ),
    };
    if (!Array.isArray(mcpTools) || !mcpTools.length) return result;
    const bound = new Set(Array.isArray(expert.mcpServers) ? expert.mcpServers : []);
    for (const tool of mcpTools) {
      if (!tool?.name) continue;
      const server = String(tool.server ?? "");
      // 通配符已经按 server 整组关闭；这里再按实际工具名补一遍精确开关。
      if (!bound.size || !bound.has(server)) result[tool.name] = false;
      else if (result[tool.name] !== false) result[tool.name] = true;
    }
    return result;
  }

  knowledgeFor(query, { maxChars = DEFAULT_KNOWLEDGE_EXCERPT_CHARS } = {}) {
    return selectKnowledgeExcerpts(this.get(query.expertId), query.text, { maxChars });
  }

  knowledgeForExpert(expert, text, options) {
    return selectKnowledgeExcerpts(expert, text, options);
  }

  expertForAgent(agentName) {
    if (typeof agentName !== "string" || !agentName.startsWith("expert-") || agentName.startsWith("expert-team-")) return null;
    const id = agentName.slice("expert-".length);
    try {
      return this.store.get(id);
    } catch {
      return null;
    }
  }

  /** 供 buildOpencodeConfig 的 agents 字段直接合并。 */
  agentDefinitions() {
    const definitions = {};
    let summaries;
    try {
      summaries = this.store.list();
    } catch (error) {
      this.logger.warn("expert listing failed", {
        event: "experts.list_failed",
        error: error?.message ?? String(error),
      });
      return definitions;
    }
    for (const summary of summaries) {
      if (!summary.enabled) continue;
      let expert;
      try {
        expert = this.store.get(summary.id);
      } catch (error) {
        this.logger.warn("expert resolve failed", {
          event: "experts.resolve_failed",
          expertId: summary.id,
          error: error?.message ?? String(error),
        });
        continue;
      }
      const resolved = this.resolve(expert);
      definitions[resolved.agentName] = {
        description: expert.description || expert.name,
        // all：既能作为会话主 agent，也能被专家团队负责人作为子 agent 委派。
        mode: "all",
        prompt: resolved.prompt,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.tools ? { tools: resolved.tools } : {}),
      };
    }
    return definitions;
  }

  /** 给链路架构师看的精简目录：只暴露 id/名称/描述，不灌完整提示词。 */
  summaries() {
    return this.store.list().map((summary) => ({
      agentName: expertAgentName(summary.id),
      id: summary.id,
      name: summary.name,
      description: summary.description,
      category: summary.category,
      enabled: summary.enabled,
    }));
  }
}

module.exports = {
  ExpertService,
  composeExpertPrompt,
  expertAgentName,
  selectKnowledgeExcerpts,
  toolsToAgentConfig,
};
