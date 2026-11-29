const { randomUUID } = require("crypto");

const NODE_TYPES = Object.freeze([
  "agent",
  "script",
  "processor",
  "tool",
  "retrieval",
  "map",
  "input",
  "human",
  "subchain",
  "validator",
]);

const NODE_GROUPS = Object.freeze({
  intelligence: Object.freeze(["agent"]),
  deterministic: Object.freeze(["script", "processor", "tool", "retrieval", "validator"]),
  collaboration: Object.freeze(["input", "human", "subchain", "map"]),
});

const RUN_STATUSES = Object.freeze([
  "idle",
  "running",
  "paused",
  "waiting_input",
  "waiting_permission",
  "succeeded",
  "failed",
  "cancelled",
  "blocked",
]);

const NODE_STATUSES = Object.freeze([
  "pending",
  "running",
  "paused",
  "waiting_input",
  "waiting_permission",
  "succeeded",
  "failed",
  "cancelled",
  "skipped",
  "blocked",
]);

const PERMISSION_WHITELIST = Object.freeze([
  "fs.read",
  "fs.write",
  "network.fetch",
  "env.read",
  "process.spawn",
  "mcp.use",
  "skill.execute",
  "desktop.automate",
]);

const DEFAULT_USAGE = Object.freeze({
  tokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  toolCalls: 0,
});

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/** @param {Date | number | string} [value] */
function iso(value = new Date()) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeDefinition(definition = {}) {
  if (!isRecord(definition)) return clone(definition);
  const nodes = Array.isArray(definition.nodes)
    ? definition.nodes.map((node, index) => {
        if (!isRecord(node)) return clone(node);
        const id = node.id ?? `node-${index + 1}`;
        return {
          ...clone(node),
          id,
          name: node.name ?? id,
          type: node.type ?? "processor",
          config: node.config ?? {},
          inputSchema: node.inputSchema ?? { type: "object" },
          outputSchema: node.outputSchema ?? { type: "object" },
          dependsOn: node.dependsOn ?? [],
          timeout: node.timeout ?? 30_000,
          retries: node.retries ?? 0,
          permissions: node.permissions ?? [],
          position: node.position ?? { x: 0, y: 0 },
        };
      })
    : clone(definition.nodes);

  const edges = Array.isArray(definition.edges)
    ? definition.edges.map((edge, index) => {
        if (!isRecord(edge)) return clone(edge);
        return {
          ...clone(edge),
          id: edge.id ?? `edge-${index + 1}`,
          kind: edge.kind ?? "depends",
          condition: edge.condition ?? null,
          maxIterations: edge.maxIterations ?? null,
        };
      })
    : clone(definition.edges);

  if (Array.isArray(nodes) && Array.isArray(edges)) {
    const usedIds = new Set(edges.filter(isRecord).map((edge) => edge.id));
    for (const node of nodes) {
      if (!isRecord(node) || !Array.isArray(node.dependsOn)) continue;
      for (const from of node.dependsOn) {
        if (typeof from !== "string") continue;
        if (edges.some((edge) => isRecord(edge) && edge.from === from && edge.to === node.id && edge.kind !== "loop")) continue;
        let suffix = 1;
        let id = `depends-${from}-${node.id}`;
        while (usedIds.has(id)) id = `depends-${from}-${node.id}-${suffix++}`;
        usedIds.add(id);
        edges.push({ id, from, to: node.id, kind: "depends", condition: null, maxIterations: null });
      }
    }
  }

  return {
    ...clone(definition),
    name: definition.name ?? "未命名链路",
    description: definition.description ?? "",
    inputSchema: definition.inputSchema ?? { type: "object" },
    outputSchema: definition.outputSchema ?? { type: "object" },
    nodes,
    edges,
    tests: definition.tests ?? [],
    acceptance: definition.acceptance ?? { minPassRate: 1, minQualityScore: 0 },
    permissions: definition.permissions ?? [],
    maxParallel: definition.maxParallel ?? 4,
  };
}

function createDefinition(input = {}) {
  return normalizeDefinition(input);
}

function createAsset(input = {}) {
  const createdAt = iso(input.createdAt ?? new Date());
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    name: input.name ?? "未命名链路",
    description: input.description ?? "",
    status: input.status ?? "active",
    tags: clone(input.tags) ?? [],
    defaultVersionId: input.defaultVersionId ?? null,
    currentDraftId: input.currentDraftId ?? null,
    createdAt,
    updatedAt: iso(input.updatedAt ?? createdAt),
    archivedAt: input.archivedAt ?? null,
  };
}

function createDraft(input = {}) {
  const updatedAt = iso(input.updatedAt ?? new Date());
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    chainId: input.chainId ?? input.assetId ?? "",
    parentVersionId: input.parentVersionId ?? null,
    definition: createDefinition(input.definition ?? {}),
    conversationId: input.conversationId ?? null,
    sourceAgentSessionId: input.sourceAgentSessionId ?? null,
    sourceSkillId: input.sourceSkillId ?? null,
    messages: clone(input.messages) ?? [],
    testReports: clone(input.testReports) ?? [],
    validationReport: clone(input.validationReport) ?? null,
    architect: {
      repairRounds: 0,
      maxRepairRounds: 3,
      noImprovementRounds: 0,
      budget: {},
      usage: { tokens: 0, costUsd: 0, durationMs: 0 },
      stopReason: null,
      ...clone(input.architect ?? {}),
    },
    createdAt: iso(input.createdAt ?? updatedAt),
    updatedAt,
  };
}

function createVersion(input = {}) {
  const fixedAt = iso(input.fixedAt ?? new Date());
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    chainId: input.chainId ?? input.assetId ?? "",
    draftId: input.draftId ?? null,
    versionNo: input.versionNo ?? 1,
    definition: createDefinition(input.definition ?? {}),
    validationReport: clone(input.validationReport) ?? null,
    pinnedDependencies: {
      modelVersions: [],
      skillVersions: [],
      scriptVersions: [],
      toolVersions: [],
      executorVersions: [],
      ...clone(input.pinnedDependencies ?? {}),
    },
    fixedAt,
    fixedBy: input.fixedBy ?? null,
    parentVersionId: input.parentVersionId ?? null,
  };
}

function createNodeRun(input = {}) {
  const value = typeof input === "string" ? { nodeId: input } : input;
  return {
    ...clone(value),
    nodeId: value.nodeId ?? value.node?.id ?? "",
    status: value.status ?? "pending",
    attempt: value.attempt ?? 0,
    input: clone(value.input) ?? null,
    output: clone(value.output) ?? null,
    logs: clone(value.logs) ?? [],
    usage: { ...DEFAULT_USAGE, ...clone(value.usage ?? {}) },
    error: clone(value.error) ?? null,
    waiting: clone(value.waiting) ?? null,
    sessionId: value.sessionId ?? null,
    startedAt: value.startedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    updatedAt: iso(value.updatedAt ?? new Date()),
  };
}

function createRun(input = {}) {
  const definition = input.definitionSnapshot ?? input.definition ?? createDefinition();
  const nodes = Array.isArray(definition?.nodes) ? definition.nodes : [];
  const edges = Array.isArray(definition?.edges) ? definition.edges : [];
  const now = iso(input.createdAt ?? new Date());
  const nodeRuns = input.nodeRuns
    ? clone(input.nodeRuns)
    : Object.fromEntries(nodes.filter(isRecord).map((node) => [node.id, createNodeRun({ nodeId: node.id })]));
  const edgeRuns = input.edgeRuns
    ? clone(input.edgeRuns)
    : Object.fromEntries(edges.filter(isRecord).map((edge) => [edge.id, {
        edgeId: edge.id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind ?? "depends",
        status: "pending",
        conditionResult: null,
        iterations: 0,
        sourceAttempt: 0,
        evaluatedAt: null,
      }]));

  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    chainId: input.chainId ?? "",
    chainVersionId: input.chainVersionId ?? input.versionId ?? null,
    draftId: input.draftId ?? null,
    definitionSnapshot: clone(definition),
    input: clone(input.input) ?? {},
    mode: input.mode ?? "use",
    testCaseId: input.testCaseId ?? null,
    projectId: input.projectId ?? null,
    status: input.status ?? "idle",
    nodeRuns,
    edgeRuns,
    artifacts: clone(input.artifacts) ?? [],
    usage: { ...DEFAULT_USAGE, nodes: 0, ...clone(input.usage ?? {}) },
    output: clone(input.output) ?? null,
    error: clone(input.error) ?? null,
    loopCounts: clone(input.loopCounts) ?? Object.fromEntries(edges.filter(isRecord).map((edge) => [edge.id, 0])),
    waitingNodeId: input.waitingNodeId ?? null,
    approvals: clone(input.approvals) ?? {},
    resumeStatus: input.resumeStatus ?? null,
    blockedReason: clone(input.blockedReason) ?? null,
    retryCount: input.retryCount ?? 0,
    createdAt: now,
    startedAt: input.startedAt ?? null,
    finishedAt: input.finishedAt ?? null,
    updatedAt: iso(input.updatedAt ?? now),
  };
}

function createTestReport(input = {}) {
  const now = iso(input.createdAt ?? new Date());
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    chainId: input.chainId ?? "",
    draftId: input.draftId ?? null,
    versionId: input.versionId ?? null,
    runId: input.runId ?? null,
    testCaseId: input.testCaseId ?? null,
    name: input.name ?? "链路测试",
    status: input.status ?? "pending",
    input: clone(input.input) ?? {},
    expected: clone(input.expected) ?? null,
    qualityRules: clone(input.qualityRules) ?? [],
    repeatRuns: input.repeatRuns ?? 1,
    minPassRate: input.minPassRate ?? 1,
    requiresHumanReview: input.requiresHumanReview ?? false,
    enabled: input.enabled ?? true,
    runIds: clone(input.runIds) ?? [],
    qualityScore: input.qualityScore ?? null,
    issues: clone(input.issues) ?? [],
    createdAt: now,
    updatedAt: iso(input.updatedAt ?? now),
  };
}

function createAuditEntry(input = {}) {
  const at = iso(input.at ?? new Date());
  return {
    ...clone(input),
    id: input.id ?? randomUUID(),
    chainId: input.chainId ?? null,
    action: input.action ?? "updated",
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    actor: input.actor ?? "system",
    metadata: clone(input.metadata) ?? {},
    at,
  };
}

module.exports = {
  NODE_TYPES,
  NODE_GROUPS,
  RUN_STATUSES,
  NODE_STATUSES,
  PERMISSION_WHITELIST,
  DEFAULT_USAGE,
  createDefinition,
  createAsset,
  createDraft,
  createVersion,
  createRun,
  createNodeRun,
  createTestReport,
  createAuditEntry,
  normalizeDefinition,
  clone,
  iso,
};
