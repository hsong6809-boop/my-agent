export const RUN_STATUSES = Object.freeze([
  "idle",
  "running",
  "paused",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
]);

export const NODE_STATUSES = Object.freeze([
  "pending",
  "running",
  "waiting_permission",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
  "skipped",
]);

export const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
export const TERMINAL_NODE_STATUSES = new Set(["succeeded", "failed", "cancelled", "skipped"]);

export function clone(value) {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

export function createId(prefix = "chain") {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${suffix}`;
}

export function isoNow() {
  return new Date().toISOString();
}

export function createChainDefinition({ id, title, goal, nodes, version = 1, createdAt, updatedAt }) {
  const now = isoNow();
  return {
    id: id ?? createId(),
    title,
    goal,
    version,
    nodes: clone(nodes),
    createdAt: createdAt ?? now,
    updatedAt: updatedAt ?? now,
  };
}

export function createNodeRun() {
  return {
    status: "pending",
    progress: 0,
    attempt: 1,
    executionId: null,
    logs: [],
    output: null,
    error: null,
    usage: { elapsedMs: 0, tokens: 0, costUsd: 0 },
    startedAt: null,
    finishedAt: null,
  };
}

export function createRunSnapshot(chain, input = {}) {
  const now = isoNow();
  return {
    id: createId("run"),
    chainId: chain.id,
    chainVersion: chain.version,
    chainSnapshot: clone(chain),
    input: clone(input),
    status: "idle",
    waitingNodeId: null,
    nodes: Object.fromEntries(chain.nodes.map((node) => [node.id, createNodeRun()])),
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
  };
}

export function isRunActive(status) {
  return status === "running" || status === "paused" || status === "waiting";
}
