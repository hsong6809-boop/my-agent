export const STAGE_META = {
  plan: { label: "规划", order: 1 },
  execute: { label: "并行执行", order: 2 },
  merge: { label: "汇总", order: 3 },
  review: { label: "验收", order: 4 },
  deliver: { label: "交付", order: 5 },
  custom: { label: "自定义", order: 6 },
};

export const ROLES = {
  planner: {
    label: "总控规划",
    tone: "blue",
    description: "理解目标，确定范围、分工和验收标准",
    model: "gpt-5.2-codex",
    tools: ["read", "search"],
  },
  researcher: {
    label: "调研分析",
    tone: "teal",
    description: "收集证据，输出事实、结论和来源",
    model: "gpt-5.2",
    tools: ["search", "fetch"],
  },
  writer: {
    label: "内容策划",
    tone: "violet",
    description: "把方案转成可执行的内容或开发任务",
    model: "gpt-5.2",
    tools: ["read", "write"],
  },
  auditor: {
    label: "代码审查",
    tone: "teal",
    description: "检查实现质量、风险与遗漏",
    model: "gpt-5.2-codex",
    tools: ["read", "grep", "bash"],
  },
  tester: {
    label: "测试设计",
    tone: "amber",
    description: "设计覆盖关键路径的验证方案",
    model: "gpt-5.2-codex",
    tools: ["read", "bash"],
  },
  synthesizer: {
    label: "方案汇总",
    tone: "blue",
    description: "合并上游结果，消除冲突并形成交付物",
    model: "gpt-5.2",
    tools: ["read", "write"],
  },
  reviewer: {
    label: "质量验收",
    tone: "green",
    description: "按明确标准验收，失败时给出可执行反馈",
    model: "gpt-5.2",
    tools: ["read", "bash"],
  },
  delivery: {
    label: "交付整理",
    tone: "slate",
    description: "整理最终结果、文件和执行摘要",
    model: "gpt-5.2",
    tools: ["read", "write"],
  },
};

const PRODUCT_NODES = [
  {
    id: "goal",
    stage: "plan",
    role: "planner",
    title: "确定发布目标与边界",
    prompt: "你是发布总控。根据目标确定产品定位、目标用户、发布渠道和验收标准。只输出可执行计划，不展开具体执行。",
    dependsOn: [],
    outputSchema: '{\n  "goals": ["..."],\n  "audience": "...",\n  "acceptance": ["..."]\n}',
  },
  {
    id: "market",
    stage: "execute",
    role: "researcher",
    title: "市场与竞品调研",
    prompt: "基于总控目标，调研同类产品的定位、定价、主要卖点和用户反馈。输出 5 条可验证结论，并标注来源。",
    dependsOn: ["goal"],
    outputSchema: '{\n  "findings": [{"claim": "...", "source": "..."}],\n  "opportunities": ["..."]\n}',
  },
  {
    id: "content",
    stage: "execute",
    role: "writer",
    title: "内容与页面策划",
    prompt: "根据总控目标准备发布内容结构：官网页面、应用商店文案、公告和社媒提纲。每项给出负责人建议和完成标准。",
    dependsOn: ["goal"],
    outputSchema: '{\n  "artifacts": [{"type": "...", "outline": ["..."]}],\n  "owners": ["..."]\n}',
  },
  {
    id: "merge",
    stage: "merge",
    role: "synthesizer",
    title: "整合发布方案",
    prompt: "合并市场调研和内容策划。消除冲突，按优先级排出发布任务，明确依赖关系和风险。",
    dependsOn: ["market", "content"],
    outputSchema: '{\n  "tasks": [{"title": "...", "priority": "P0", "dependsOn": []}],\n  "risks": ["..."]\n}',
  },
  {
    id: "review",
    stage: "review",
    role: "reviewer",
    title: "验收发布清单",
    prompt: "验收整合后的发布方案。检查目标覆盖、渠道完整、任务可执行、风险有应对。未通过时列出具体问题和返工节点。",
    dependsOn: ["merge"],
    outputSchema: '{\n  "passed": true,\n  "issues": [],\n  "reworkNode": null\n}',
  },
  {
    id: "deliver",
    stage: "deliver",
    role: "delivery",
    title: "生成发布执行包",
    prompt: "将验收通过的方案整理成最终执行包，包含任务清单、时间顺序、负责人、验收口径和风险预案。",
    dependsOn: ["review"],
    outputSchema: '{\n  "summary": "...",\n  "files": ["..."],\n  "nextActions": ["..."]\n}',
  },
];

const CODE_NODES = [
  {
    id: "goal",
    stage: "plan",
    role: "planner",
    title: "确定审查范围",
    prompt: "阅读项目目标和变更范围，确定需要审查的模块、风险等级和验收命令。",
    dependsOn: [],
    outputSchema: '{"scope": ["..."], "acceptance": ["..."]}',
  },
  {
    id: "audit",
    stage: "execute",
    role: "auditor",
    title: "实现与风险审查",
    prompt: "审查变更实现，重点检查错误处理、边界条件、安全风险和兼容性。输出按严重程度排序的问题。",
    dependsOn: ["goal"],
    outputSchema: '{"issues": [{"severity": "high", "file": "...", "fix": "..."}]}',
  },
  {
    id: "tests",
    stage: "execute",
    role: "tester",
    title: "测试覆盖检查",
    prompt: "检查关键路径的测试覆盖，指出缺失用例，并给出最小补充测试方案。",
    dependsOn: ["goal"],
    outputSchema: '{"coverage": ["..."], "missingTests": ["..."]}',
  },
  {
    id: "merge",
    stage: "merge",
    role: "synthesizer",
    title: "合并修复计划",
    prompt: "合并代码审查和测试检查，生成按优先级排序的修复计划，避免重复修改。",
    dependsOn: ["audit", "tests"],
    outputSchema: '{"fixes": [{"priority": "P0", "action": "..."}]}',
  },
  {
    id: "review",
    stage: "review",
    role: "reviewer",
    title: "验证修复结果",
    prompt: "执行约定的验证命令，检查修复是否引入回归。输出通过状态和证据。",
    dependsOn: ["merge"],
    outputSchema: '{"passed": true, "commands": ["..."], "evidence": "..."}',
  },
  {
    id: "deliver",
    stage: "deliver",
    role: "delivery",
    title: "整理审查报告",
    prompt: "整理最终审查报告，包含问题、修复、验证证据和剩余风险。",
    dependsOn: ["review"],
    outputSchema: '{"summary": "...", "files": ["..."], "risks": ["..."]}',
  },
];

const CONTENT_NODES = [
  {
    id: "goal",
    stage: "plan",
    role: "planner",
    title: "确定内容目标",
    prompt: "明确目标读者、发布平台、内容形式和成功标准。",
    dependsOn: [],
    outputSchema: '{"audience": "...", "platforms": ["..."], "success": ["..."]}',
  },
  {
    id: "research",
    stage: "execute",
    role: "researcher",
    title: "素材与事实核查",
    prompt: "收集写作所需素材，标记事实来源和需要核实的表述。",
    dependsOn: ["goal"],
    outputSchema: '{"facts": [{"claim": "...", "source": "..."}]}',
  },
  {
    id: "draft",
    stage: "execute",
    role: "writer",
    title: "结构与初稿",
    prompt: "根据目标输出内容结构、标题候选和初稿。保持信息密度，避免空话。",
    dependsOn: ["goal"],
    outputSchema: '{"titles": ["..."], "outline": ["..."], "draft": "..."}',
  },
  {
    id: "merge",
    stage: "merge",
    role: "synthesizer",
    title: "编辑整合",
    prompt: "合并素材和初稿，统一语气，删重复，补齐来源。",
    dependsOn: ["research", "draft"],
    outputSchema: '{"finalDraft": "...", "sources": ["..."]}',
  },
  {
    id: "review",
    stage: "review",
    role: "reviewer",
    title: "内容验收",
    prompt: "检查目标覆盖、事实准确、结构清晰和平台适配。未通过时给出具体修改点。",
    dependsOn: ["merge"],
    outputSchema: '{"passed": true, "issues": [], "reworkNode": null}',
  },
  {
    id: "deliver",
    stage: "deliver",
    role: "delivery",
    title: "整理发布包",
    prompt: "输出最终正文、标题、摘要、配图建议和发布检查清单。",
    dependsOn: ["review"],
    outputSchema: '{"title": "...", "body": "...", "checklist": ["..."]}',
  },
];

export const PRESETS = {
  product: {
    label: "产品发布",
    goal: "为一款新的 AI 笔记应用制定发布计划，完成内容、页面和验收。",
    nodes: PRODUCT_NODES,
  },
  code: {
    label: "代码审查",
    goal: "审查当前项目的最新改动，检查实现风险并补充关键测试。",
    nodes: CODE_NODES,
  },
  content: {
    label: "内容生产",
    goal: "为一篇关于高效知识管理的文章完成调研、写作和验收。",
    nodes: CONTENT_NODES,
  },
};

export function pickPreset(goal = "") {
  if (/代码|审查|开发|测试|重构/.test(goal)) return "code";
  if (/内容|文章|写作|视频|脚本|公众号/.test(goal)) return "content";
  return "product";
}

export function createNodes(presetKey, _goal) {
  const preset = PRESETS[presetKey] ?? PRESETS.product;
  return preset.nodes.map((node) => ({
    ...node,
    title: node.title,
    prompt: node.prompt,
    model: ROLES[node.role].model,
    tools: [...ROLES[node.role].tools],
    timeout: 180,
    retries: 1,
  }));
}

function emptyRunNode() {
  return {
    status: "pending",
    progress: 0,
    attempt: 1,
    logs: [],
    elapsed: 0,
  };
}

export function createRun(nodes) {
  return {
    status: "idle",
    nodes: Object.fromEntries(nodes.map((node) => [node.id, emptyRunNode()])),
  };
}

export function createDemoRun(nodes) {
  const run = createRun(nodes);
  const plan = run.nodes.goal;
  plan.status = "succeeded";
  plan.progress = 100;
  plan.elapsed = 18;
  plan.logs = [
    { time: "14:32:01", text: "已读取目标与项目上下文" },
    { time: "14:32:06", text: "确定 3 个发布目标和 5 条验收标准" },
    { time: "14:32:18", text: "规划完成，派发 2 个并行任务" },
  ];

  for (const id of ["market", "content"]) {
    const node = run.nodes[id];
    node.status = "running";
    node.progress = id === "market" ? 46 : 28;
    node.elapsed = id === "market" ? 24 : 15;
    node.logs = [
      { time: "14:32:20", text: "任务已启动，正在读取上游输出" },
      {
        time: "14:32:26",
        text: id === "market" ? "正在整理竞品定位与定价信息" : "正在生成官网页面与发布文案提纲",
      },
    ];
  }
  run.status = "running";
  return run;
}

export const CHAIN_PRESETS = [
  { id: "launch", title: "产品发布筹备", preset: "product", updated: "刚刚" },
  { id: "review", title: "代码变更审查", preset: "code", updated: "昨天" },
  { id: "article", title: "公众号文章生产", preset: "content", updated: "3 天前" },
];
