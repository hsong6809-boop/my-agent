export const NODE_TYPES = Object.freeze([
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

export const EDGE_KINDS = Object.freeze(["dependency", "condition", "loop"]);

export const RUN_STATUSES = Object.freeze([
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

export const NODE_STATUSES = Object.freeze([
  "pending",
  "running",
  "waiting_input",
  "waiting_permission",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
  "blocked",
  "skipped",
]);

export const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
export const ACTIVE_RUN_STATUSES = new Set([
  "idle",
  "running",
  "paused",
  "waiting_input",
  "waiting_permission",
  "blocked",
]);
export const TERMINAL_NODE_STATUSES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "blocked",
  "skipped",
]);

export const DEFAULT_MAX_PARALLEL = 4;
export const DEFAULT_MAP_MAX_ITEMS = 20;
export const MAX_MAP_ITEMS = 20;
export const MAX_MAP_CONCURRENCY = 20;
export const MAX_MAP_TIMEOUT_MS = 300_000;
export const DEFAULT_NODE_TIMEOUT_MS = 30_000;

export function clone(value) {
  if (value === undefined || value === null || typeof value !== "object") return value;
  if (typeof structuredClone === "function") return structuredClone(value);
  if (Array.isArray(value)) return value.map(clone);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const item of Object.values(value)) deepFreeze(item, seen);
  return Object.freeze(value);
}

export function createId(prefix = "chain") {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${suffix}`;
}

export function isoNow() {
  return new Date().toISOString();
}

export function emptyUsage() {
  return { tokens: 0, costUsd: 0, toolCalls: 0, elapsedMs: 0 };
}

export class ChainAsset {
  constructor(input = {}) {
    const now = isoNow();
    this.id = input.id ?? createId("asset");
    this.name = input.name ?? "";
    this.description = input.description ?? "";
    this.status = input.status ?? "draft";
    this.tags = clone(input.tags ?? []);
    this.defaultVersionId = input.defaultVersionId ?? null;
    this.currentDraftId = input.currentDraftId ?? null;
    this.createdAt = input.createdAt ?? now;
    this.updatedAt = input.updatedAt ?? now;
    this.archivedAt = input.archivedAt ?? null;
  }
}

export class ChainDefinition {
  constructor(input = {}) {
    this.name = input.name ?? "";
    this.description = input.description ?? "";
    this.inputSchema = clone(input.inputSchema ?? { type: "object" });
    this.outputSchema = clone(input.outputSchema ?? { type: "object" });
    this.nodes = clone(input.nodes ?? []);
    this.edges = clone(input.edges ?? []);
    this.tests = clone(input.tests ?? []);
    this.acceptance = clone(input.acceptance ?? { minPassRate: 1 });
    this.permissions = clone(input.permissions ?? []);
    if (input.maxParallel !== undefined) this.maxParallel = input.maxParallel;
  }
}

export class ChainNode {
  constructor(input = {}) {
    this.id = input.id ?? createId("node");
    this.type = input.type ?? "agent";
    this.name = input.name ?? "";
    this.config = clone(input.config ?? {});
    this.inputSchema = clone(input.inputSchema ?? { type: "object" });
    this.outputSchema = clone(input.outputSchema ?? { type: "object" });
    this.dependsOn = clone(input.dependsOn ?? []);
    this.timeout = input.timeout ?? DEFAULT_NODE_TIMEOUT_MS;
    this.retries = input.retries ?? 0;
    this.permissions = clone(input.permissions ?? []);
  }
}

export class ChainEdge {
  constructor(input = {}) {
    this.id = input.id ?? createId("edge");
    this.from = input.from ?? "";
    this.to = input.to ?? "";
    this.kind = input.kind ?? "dependency";
    this.condition = clone(input.condition ?? null);
    this.maxIterations = input.maxIterations ?? null;
  }
}

export class ChainDraft {
  constructor(input = {}) {
    this.id = input.id ?? createId("draft");
    this.chainId = input.chainId ?? "";
    this.parentVersionId = input.parentVersionId ?? null;
    this.definition = clone(input.definition ?? new ChainDefinition());
    this.conversationId = input.conversationId ?? null;
    this.sourceAgentSessionId = input.sourceAgentSessionId ?? null;
    this.testReports = clone(input.testReports ?? []);
    this.validationReport = clone(input.validationReport ?? null);
    this.updatedAt = input.updatedAt ?? isoNow();
  }
}

export class ChainVersion {
  constructor(input = {}) {
    this.id = input.id ?? createId("version");
    this.chainId = input.chainId ?? "";
    this.versionNo = input.versionNo ?? 1;
    this.definition = clone(input.definition ?? new ChainDefinition());
    this.validationReport = clone(input.validationReport ?? null);
    this.pinnedDependencies = clone(input.pinnedDependencies ?? {
      modelVersions: {},
      skillVersions: {},
      scriptVersions: {},
      toolVersions: {},
      executorVersions: {},
    });
    this.fixedAt = input.fixedAt ?? isoNow();
    this.fixedBy = input.fixedBy ?? "";
    this.parentVersionId = input.parentVersionId ?? null;
  }
}

export class NodeRun {
  constructor(input = {}) {
    this.nodeId = input.nodeId ?? "";
    this.status = input.status ?? "pending";
    this.attempt = input.attempt ?? 0;
    this.executionId = input.executionId ?? null;
    this.input = clone(input.input ?? null);
    this.output = clone(input.output ?? null);
    this.artifacts = clone(input.artifacts ?? []);
    this.logs = clone(input.logs ?? []);
    this.usage = { ...emptyUsage(), ...clone(input.usage ?? {}) };
    this.error = clone(input.error ?? null);
    this.startedAt = input.startedAt ?? null;
    this.finishedAt = input.finishedAt ?? null;
    if (input.details !== undefined) this.details = clone(input.details);
    if (input.submittedInput !== undefined) this.submittedInput = clone(input.submittedInput);
  }
}

export class ChainRun {
  constructor(input = {}) {
    const now = isoNow();
    this.id = input.id ?? createId("run");
    this.chainId = input.chainId === undefined ? "" : input.chainId;
    this.chainVersionId = input.chainVersionId === undefined ? "" : input.chainVersionId;
    this.parentRunId = input.parentRunId ?? null;
    this.definition = clone(input.definition ?? new ChainDefinition());
    this.pinnedDependencies = clone(input.pinnedDependencies ?? {});
    this.input = clone(input.input ?? {});
    this.status = input.status ?? "idle";
    this.nodeRuns = clone(input.nodeRuns ?? {});
    this.artifacts = clone(input.artifacts ?? []);
    this.usage = { ...emptyUsage(), ...clone(input.usage ?? {}) };
    this.error = clone(input.error ?? null);
    this.executionMode = input.executionMode ?? "test";
    this.loopIterations = clone(input.loopIterations ?? {});
    this.output = clone(input.output ?? null);
    this.createdAt = input.createdAt ?? now;
    this.startedAt = input.startedAt ?? null;
    this.finishedAt = input.finishedAt ?? null;
    this.updatedAt = input.updatedAt ?? now;
  }
}

export class TestCase {
  constructor(input = {}) {
    this.id = input.id ?? createId("test");
    this.name = input.name ?? "";
    this.input = clone(input.input ?? {});
    this.expected = clone(input.expected ?? null);
    this.qualityRules = clone(input.qualityRules ?? []);
    this.repeatRuns = input.repeatRuns ?? 1;
    this.minPassRate = input.minPassRate ?? 1;
    this.requiresHumanReview = input.requiresHumanReview ?? false;
    this.enabled = input.enabled ?? true;
  }
}

export function createChainAsset(input) {
  return new ChainAsset(input);
}

export function createChainDefinition(input) {
  return new ChainDefinition(input);
}

export function createChainNode(input) {
  return new ChainNode(input);
}

export function createChainEdge(input) {
  return new ChainEdge(input);
}

export function createChainDraft(input) {
  return new ChainDraft(input);
}

export function createChainVersion(input) {
  return new ChainVersion(input);
}

export function createNodeRun(input) {
  return new NodeRun(input);
}

export function createChainRun(input) {
  return new ChainRun(input);
}

export function createTestCase(input) {
  return new TestCase(input);
}
