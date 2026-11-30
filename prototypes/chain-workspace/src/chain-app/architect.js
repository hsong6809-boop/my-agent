const OBJECT_SCHEMA = {
  type: "object",
  required: ["summary"],
  properties: { summary: { type: "string" } },
  additionalProperties: true,
};

const REVIEW_SCHEMA = {
  type: "object",
  required: ["passed", "issues"],
  properties: {
    passed: { type: "boolean" },
    issues: { type: "array", items: { type: "string" } },
  },
  additionalProperties: true,
};

function agentNode(id, name, prompt, dependsOn = [], extra = {}) {
  return {
    id,
    type: "agent",
    name,
    dependsOn,
    timeout: 180,
    retries: 1,
    permissions: [],
    config: {
      prompt,
      model: "default",
      skills: [],
      ...extra,
    },
    inputSchema: OBJECT_SCHEMA,
    outputSchema: OBJECT_SCHEMA,
  };
}

function reviewLoop(from, to) {
  return {
    id: `loop-${from}`,
    from,
    to,
    kind: "loop",
    condition: { field: "passed", operator: "eq", value: true },
    maxIterations: 2,
  };
}

function validatorNode(id, name, dependsOn, reworkNode) {
  return {
    id,
    type: "validator",
    name,
    dependsOn,
    timeout: 60,
    retries: 0,
    permissions: [],
    config: { schema: REVIEW_SCHEMA, threshold: 80, reworkNode },
    inputSchema: OBJECT_SCHEMA,
    outputSchema: REVIEW_SCHEMA,
  };
}

export function createLocalDefinition(goal) {
  if (/漫剧|剧本|分集|角色/.test(goal)) {
    return {
      name: "对标漫剧剧本制作",
      description: "从需求分析到剧本验收的完整创作链路。",
      inputSchema: { type: "object", required: ["goal"], properties: { goal: { type: "string" } } },
      outputSchema: OBJECT_SCHEMA,
      nodes: [
        agentNode("brief", "需求与风格分析", `分析以下需求，明确受众、风格、篇幅和验收标准：{{input.goal}}`),
        agentNode("benchmark", "对标作品研究", "选择3部对标作品，提炼叙事结构、节奏、角色关系和视觉呈现方式。", ["brief"]),
        agentNode("bible", "角色与故事圣经", "基于需求和对标结果，建立角色小传、世界观、核心冲突和故事圣经。", ["brief", "benchmark"]),
        agentNode("outline", "分集与分场大纲", "把故事拆成分集结构，并完成关键分场的节拍表。", ["bible"]),
        agentNode("script", "完整剧本创作", "根据大纲创作完整剧本，包含场景、动作、台词和镜头提示。", ["outline"]),
        validatorNode("review", "一致性与质量验收", ["script"], "script"),
      ],
      edges: [reviewLoop("review", "script")],
      tests: [{ id: "standard", name: "标准漫剧用例", input: { goal: "制作一集3分钟的赛博修仙悬疑漫剧剧本" }, repeatRuns: 3, minPassRate: 0.67, requiresHumanReview: true }],
      acceptance: { minPassRate: 0.67, qualityThreshold: 80 },
      permissions: [],
    };
  }

  if (/代码|审查|修复|测试|重构/.test(goal)) {
    return {
      name: "代码审查与修复",
      description: "从变更审查、测试设计到修复验收的工程链路。",
      inputSchema: { type: "object", required: ["goal"], properties: { goal: { type: "string" } } },
      outputSchema: OBJECT_SCHEMA,
      nodes: [
        agentNode("scope", "审查范围规划", "明确变更范围、风险模块和验收命令。"),
        agentNode("audit", "实现与风险审查", "检查实现质量、边界条件、安全风险和兼容性。", ["scope"]),
        agentNode("tests", "测试覆盖检查", "检查关键路径覆盖，提出最小补充测试方案。", ["scope"]),
        agentNode("fix", "修复计划与实施", "合并审查和测试结果，按优先级修复问题。", ["audit", "tests"]),
        validatorNode("review", "回归验收", ["fix"], "fix"),
      ],
      edges: [reviewLoop("review", "fix")],
      tests: [{ id: "standard", name: "标准代码审查用例", input: { goal: "审查当前项目变更并补充关键测试" }, repeatRuns: 3, minPassRate: 0.67, requiresHumanReview: false }],
      acceptance: { minPassRate: 0.67, qualityThreshold: 80 },
      permissions: [],
    };
  }

  if (/文章|内容|写作|公众号|视频/.test(goal)) {
    return {
      name: "内容生产与验收",
      description: "从选题、素材、写作到质量验收的内容链路。",
      inputSchema: { type: "object", required: ["goal"], properties: { goal: { type: "string" } } },
      outputSchema: OBJECT_SCHEMA,
      nodes: [
        agentNode("strategy", "选题与受众分析", "明确目标读者、平台、主题角度和成功标准。"),
        agentNode("research", "素材与事实核查", "收集写作素材，标注事实来源和待核实项。", ["strategy"]),
        agentNode("outline", "结构与标题", "生成标题候选、内容提纲和每段核心论点。", ["strategy", "research"]),
        agentNode("draft", "完整内容创作", "根据结构完成初稿，保持信息密度和统一语气。", ["outline"]),
        validatorNode("review", "内容质量验收", ["draft"], "draft"),
      ],
      edges: [reviewLoop("review", "draft")],
      tests: [{ id: "standard", name: "标准内容用例", input: { goal: "写一篇关于高效知识管理的公众号文章" }, repeatRuns: 3, minPassRate: 0.67, requiresHumanReview: true }],
      acceptance: { minPassRate: 0.67, qualityThreshold: 80 },
      permissions: [],
    };
  }

  return {
    name: "通用任务工作流",
    description: "由架构师根据目标生成的通用处理链路。",
    inputSchema: { type: "object", required: ["goal"], properties: { goal: { type: "string" } } },
    outputSchema: OBJECT_SCHEMA,
    nodes: [
      agentNode("plan", "目标与方案规划", "分析目标、约束、交付物和验收标准。"),
      agentNode("execute", "任务执行", "按照规划完成任务，并记录关键决策与证据。", ["plan"]),
      agentNode("review", "结果验收", "检查目标覆盖、结果质量和验证证据。", ["execute"]),
      validatorNode("validate", "结构化验收", ["review"], "execute"),
    ],
    edges: [reviewLoop("validate", "execute")],
    tests: [{ id: "standard", name: "标准任务用例", input: { goal }, repeatRuns: 3, minPassRate: 0.67, requiresHumanReview: false }],
    acceptance: { minPassRate: 0.67, qualityThreshold: 80 },
    permissions: [],
  };
}

function parseJsonResult(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") throw new Error("架构师没有返回结构化结果");
  const cleaned = value.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error("架构师结果不是合法 JSON");
  }
}

function extractTaskResult(task) {
  const results = (task.plan?.steps ?? [])
    .map((step) => step.result)
    .filter(Boolean);
  return parseJsonResult(results.at(-1) ?? task.result ?? task.summary);
}

async function runArchitectTask(bridge, prompt, signal) {
  if (!bridge?.createTask || !bridge?.listTasks) throw new Error("主程序架构师桥接不可用");
  const meta = await bridge.meta();
  if (!meta.projectId) throw new Error("当前项目不可用");
  const task = await bridge.createTask({
    projectId: meta.projectId,
    title: "链路架构师",
    goal: prompt,
    budget: { maxCost: 2, maxDurationMs: 180_000, maxSteps: 8 },
  });
  while (!signal?.aborted) {
    const tasks = await bridge.listTasks();
    const current = tasks.find((item) => item.id === task.id);
    if (current && ["succeeded", "failed", "cancelled"].includes(current.status)) {
      if (current.status !== "succeeded") throw new Error(current.error?.message ?? `架构师任务${current.status}`);
      return extractTaskResult(current);
    }
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
  throw new Error("架构师任务已停止");
}

function remotePrompt(goal) {
  return `你是链路架构师。请把以下“制作链路的需求”转成结构化工作流定义。节点数量不固定，可以使用agent/script/processor/tool/retrieval/map/input/human/subchain/validator。当前MVP优先agent/script/processor/human/validator。禁止普通环，Loop边必须有maxIterations和退出条件。\n\n需求：${goal}\n\n只返回JSON：{"name":"...","description":"...","inputSchema":{},"outputSchema":{},"nodes":[{"id":"...","type":"agent","name":"...","dependsOn":[],"timeout":180,"retries":1,"permissions":[],"config":{"prompt":"...","model":"default","skills":[]},"inputSchema":{},"outputSchema":{}}],"edges":[],"tests":[{"id":"standard","name":"标准用例","input":{"goal":"..."},"repeatRuns":3,"minPassRate":0.67,"requiresHumanReview":true}],"acceptance":{"minPassRate":0.67,"qualityThreshold":80},"permissions":[]}`;
}

export async function generateDefinition(goal, { bridge = null, signal } = {}) {
  if (bridge) {
    try {
      const definition = await runArchitectTask(bridge, remotePrompt(goal), signal);
      if (!Array.isArray(definition.nodes) || !definition.nodes.length) throw new Error("架构师没有生成节点");
      return { definition, source: "agent", changes: [`生成 ${definition.nodes.length} 个节点`, "已建立输入输出契约", "已加入标准测试用例"] };
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const definition = createLocalDefinition(goal);
  return { definition, source: "local", changes: [`生成 ${definition.nodes.length} 个节点`, "已建立串并行依赖", "已加入验收节点"] };
}

export async function sedimentDefinition(messages, goal, { bridge = null, signal } = {}) {
  const transcript = messages.slice(-12).map((message) => `${message.role}: ${message.content}`).join("\n").slice(0, 12000);
  if (bridge) {
    try {
      const prompt = `${remotePrompt(goal || "从历史会话沉淀工作流")}\n\n参考会话：\n${transcript}`;
      const definition = await runArchitectTask(bridge, prompt, signal);
      return { definition, source: "agent", changes: ["识别会话中的重复步骤", "提取人工决策点", "生成测试用例"] };
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const definition = createLocalDefinition(goal || messages.at(-1)?.content || "通用工作流");
  return { definition, source: "local", changes: ["已从会话提炼目标", "生成可编辑节点", "加入验收与测试"] };
}

export async function modifyDefinition(definition, instruction, { bridge = null, signal } = {}) {
  if (bridge) {
    try {
      const prompt = `根据用户指令修改链路定义。只返回修改后的完整JSON，不要解释。\n\n指令：${instruction}\n\n当前定义：\n${JSON.stringify(definition)}`;
      const changed = await runArchitectTask(bridge, prompt, signal);
      return { definition: changed, source: "agent", changes: ["已应用自然语言修改", "已重新校验节点与依赖"] };
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  const next = structuredClone(definition);
  const changes = [];
  if (/验收|校验|检查/.test(instruction) && !next.nodes.some((node) => node.type === "validator")) {
    const last = next.nodes.at(-1);
    next.nodes.push(validatorNode("validator-extra", "补充验收", [last.id], last.id));
    changes.push("新增验收节点");
  }
  if (/人工|确认|审核/.test(instruction) && !next.nodes.some((node) => node.type === "human")) {
    const last = next.nodes.at(-1);
    next.nodes.splice(-1, 0, {
      id: "human-extra",
      type: "human",
      name: "人工确认",
      dependsOn: [last.id],
      timeout: 300,
      retries: 0,
      permissions: [],
      config: { description: "请确认当前结果是否满足要求。", fields: [{ name: "decision", label: "确认结果", type: "text", required: true }] },
      inputSchema: OBJECT_SCHEMA,
      outputSchema: OBJECT_SCHEMA,
    });
    const validator = next.nodes.find((node) => node.type === "validator");
    if (validator) validator.dependsOn = ["human-extra"];
    changes.push("新增人工确认节点");
  }
  if (/并行|同时/.test(instruction) && next.nodes.length > 2) {
    const first = next.nodes[1];
    const second = next.nodes[2];
    if (second) second.dependsOn = [...new Set([...first.dependsOn, ...second.dependsOn])];
    changes.push("调整并行依赖");
  }
  if (!changes.length) {
    const last = next.nodes.at(-1);
    next.nodes.splice(-1, 0, agentNode(`extra-${Date.now()}`, "补充处理", `根据以下要求补充处理：{{input.goal}}\n补充要求：${instruction}`, last.dependsOn));
    const validator = next.nodes.find((node) => node.type === "validator");
    if (validator) validator.dependsOn = [next.nodes.at(-2).id];
    changes.push("新增补充处理节点");
  }
  return { definition: next, source: "local", changes };
}
