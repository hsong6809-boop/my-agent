const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  WorkflowError,
  affectedWorkflowNodes,
  assertWorkflowRunSnapshot,
  buildNodeInputSnapshot,
  createWorkflowDefinition,
  createWorkflowRun,
  getJsonPath,
  hashJson,
  parseJsonPath,
  readJsonPath,
  readyWorkflowNodes,
  transitionWorkflowNode,
  transitionWorkflowRun,
  validateOutputSchema,
  verifyWorkflowRun,
  workflowDefinitionHash,
} = require("../../src/main/workflows/models");
const { WorkflowStore } = require("../../src/main/workflows/store");

const tempDirs = [];
const NOW = "2026-01-02T03:04:05.000Z";

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-models-"));
  tempDirs.push(dir);
  return dir;
}

function node(id, dependsOn = [], extra = {}) {
  return {
    id,
    title: id,
    agentName: "reviewer",
    prompt: `Review ${id}`,
    dependsOn,
    inputFrom: [],
    retry: { maxAttempts: 1, backoffMs: 0, maxBackoffMs: 0 },
    timeoutMs: 60_000,
    budget: { maxSteps: 5, maxTokens: 500, maxCostUsd: 5 },
    idempotencyKey: `${id}-key`,
    ...extra,
  };
}

function definitionInput(nodes = [node("one")], extra = {}) {
  return {
    id: "workflow-1",
    projectId: "project-1",
    name: "Review workflow",
    description: "review",
    version: 1,
    status: "active",
    nodes,
    budget: { maxSteps: 20, maxDurationMs: 120_000, maxTokens: 2000, maxCostUsd: 20, maxParallel: 2 },
    maxInputBytes: 64 * 1024,
    failFast: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function makeStore(recentEventLimit) {
  const filePath = path.join(tempDir(), "workflows.json");
  const options = { filePath };
  if (recentEventLimit !== undefined) options.recentEventLimit = recentEventLimit;
  return { store: new WorkflowStore(options), filePath };
}

function succeededNode(nodeId, rawResult = { value: nodeId }, extra = {}) {
  const inputSnapshot = { workflowInput: {}, inputs: {}, sources: {}, dependencies: {} };
  return {
    nodeId,
    status: "succeeded",
    attempt: 1,
    launchKey: `run-1:${nodeId}:1`,
    childTaskId: `task-${nodeId}`,
    childSessionId: `session-${nodeId}`,
    inputSnapshot,
    inputHash: hashJson(inputSnapshot),
    rawResult,
    output: null,
    resultHash: hashJson(rawResult),
    validation: { validated: false },
    usage: { steps: 1, totalTokens: 10 },
    startedAt: NOW,
    finishedAt: NOW,
    ...extra,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Workflow models", () => {
  it("normalizes definitions without mutating input and hashes semantic content deterministically", () => {
    const input = definitionInput([node("one")]);
    const first = createWorkflowDefinition(input);
    const second = createWorkflowDefinition({
      ...input,
      version: 9,
      nodes: [{ budget: node("one").budget, idempotencyKey: "one-key", timeoutMs: 60_000, retry: node("one").retry, inputFrom: [], dependsOn: [], prompt: "Review one", agentName: "reviewer", title: "one", id: "one" }],
    });
    expect(first.nodes[0].idempotent).toBe(true);
    expect(first.nodes[0].retry.maxAttempts).toBe(1);
    expect(workflowDefinitionHash(first)).toBe(workflowDefinitionHash(second));
    first.nodes[0].prompt = "changed";
    expect(input.nodes[0].prompt).toBe("Review one");
  });

  it.each([
    ["empty nodes", []],
    ["duplicate ids", [node("one"), node("one")]],
    ["unknown dependency", [node("one", ["missing"])]],
    ["self dependency", [node("one", ["one"])]],
    ["cycle", [node("one", ["two"]), node("two", ["one"])]],
    ["indirect input reference", [node("one"), node("two", ["one"], { inputFrom: [{ stepId: "one", path: "$.value", alias: "value" }] }), node("three", ["two"], { inputFrom: [{ stepId: "one", path: "$.value", alias: "value" }] })]],
    ["invalid budget", [node("one")], { budget: { maxSteps: 0, maxDurationMs: 1000, maxTokens: 100, maxCostUsd: 1, maxParallel: 1 } }],
  ])("rejects %s", (_name, nodes, extra) => {
    expect(() => createWorkflowDefinition(definitionInput(nodes, extra))).toThrow(WorkflowError);
  });

  it("parses only field and array-index JSON paths and safely reports missing values", () => {
    const value = { items: [{ name: "first" }], nested: { value: 3 } };
    expect(parseJsonPath("$.items[0].name")).toEqual(["items", 0, "name"]);
    expect(parseJsonPath("nested.value")).toEqual(["nested", "value"]);
    expect(parseJsonPath("$")).toEqual([]);
    expect(readJsonPath(value, "$.items[1].name")).toEqual({ found: false, value: undefined });
    expect(getJsonPath(value, "$.items[0].name")).toBe("first");
    for (const invalid of ["$..items", "$.items[-1]", "$.items[0:2]", "$.constructor", "$[foo]", "$.items[0]name"]) {
      expect(() => parseJsonPath(invalid), invalid).toThrow(WorkflowError);
    }
  });

  it("accepts local output schemas and rejects malformed or remote schemas", () => {
    const schema = { type: "object", required: ["value"], properties: { value: { $ref: "#/$defs/value" } }, $defs: { value: { type: "string" } } };
    expect(validateOutputSchema(schema)).toEqual(schema);
    expect(() => validateOutputSchema({ $ref: "https://example.invalid/schema.json" })).toThrow(/远程/);
    expect(() => validateOutputSchema({ type: "not-a-type" })).toThrow(WorkflowError);
  });

  it("builds auditable downstream snapshots from direct dependency results", () => {
    const upstream = node("upstream", [], { outputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } } });
    const downstream = node("downstream", ["upstream"], { inputFrom: [{ stepId: "upstream", path: "$.value", alias: "text" }] });
    const run = createWorkflowRun({ id: "run-1", definition: createWorkflowDefinition(definitionInput([upstream, downstream])), input: { request: "review" } });
    run.nodes[0] = succeededNode("upstream", { value: "ready" }, { output: { value: "ready" }, validation: { validated: true, valid: true } });
    const built = buildNodeInputSnapshot(run, run.definitionSnapshot.nodes[1]);
    expect(built.snapshot.inputs).toEqual({ text: "ready" });
    expect(built.snapshot.sources.text).toEqual({ stepId: "upstream", path: "$.value", source: "output", resultHash: hashJson({ value: "ready" }) });
    expect(built.snapshot.dependencies.upstream.rawResult).toEqual({ value: "ready" });
    expect(built.hash).toBe(hashJson(built.snapshot));
    built.snapshot.workflowInput.request = "changed";
    expect(run.input).toEqual({ request: "review" });
  });

  it("rejects oversized UTF-8 node input instead of truncating it", () => {
    const run = createWorkflowRun({
      id: "run-1",
      definition: createWorkflowDefinition(definitionInput([node("one")], { maxInputBytes: 8 })),
      input: { value: "汉" },
    });
    expect(() => buildNodeInputSnapshot(run, run.definitionSnapshot.nodes[0])).toThrow(/输入超过/);
    try {
      buildNodeInputSnapshot(run, run.definitionSnapshot.nodes[0]);
    } catch (error) {
      expect(error.code).toBe("WORKFLOW_INPUT_TOO_LARGE");
      expect(error.details.bytes).toBeGreaterThan(8);
    }
  });

  it("enforces run/node state transitions and expected-status CAS", () => {
    const run = createWorkflowRun({ id: "run-1", definition: createWorkflowDefinition(definitionInput()) });
    const running = transitionWorkflowRun(run, "running", { expectedStatus: "queued", at: NOW });
    expect(running.status).toBe("running");
    expect(run.status).toBe("queued");
    expect(() => transitionWorkflowRun(running, "queued", { expectedStatus: "queued" })).toThrow(/状态不匹配/);
    expect(() => transitionWorkflowRun(running, "queued")).toThrow(/不能/);
    const failed = { ...run.nodes[0], status: "failed" };
    expect(transitionWorkflowNode(failed, "pending").status).toBe("pending");
    expect(transitionWorkflowNode({ ...failed, status: "cancelled" }, "pending").status).toBe("pending");
  });

  it("returns ready nodes in definition order and never retries before dependencies succeed", () => {
    const definition = createWorkflowDefinition(definitionInput([
      node("merge", ["left", "right"]),
      node("right"),
      node("left"),
    ]));
    const run = createWorkflowRun({ id: "run-1", definition });
    expect(readyWorkflowNodes(run, Date.parse(NOW)).map((item) => item.id)).toEqual(["right", "left"]);
    run.nodes.find((item) => item.nodeId === "right").status = "succeeded";
    run.nodes.find((item) => item.nodeId === "left").status = "retrying";
    run.nodes.find((item) => item.nodeId === "left").nextRetryAt = "2026-01-02T03:04:06.000Z";
    expect(readyWorkflowNodes(run, Date.parse(NOW))).toEqual([]);
    expect(readyWorkflowNodes(run, Date.parse("2026-01-02T03:04:06.000Z")).map((item) => item.id)).toEqual(["left"]);
    run.nodes.find((item) => item.nodeId === "left").status = "succeeded";
    expect(readyWorkflowNodes(run, Date.parse(NOW)).map((item) => item.id)).toEqual(["merge"]);
  });

  it("selects failed nodes and all descendants for manual retry", () => {
    const definition = createWorkflowDefinition(definitionInput([
      node("root"),
      node("failed", ["root"]),
      node("child", ["failed"]),
      node("merge", ["child", "root"]),
      node("independent"),
    ]));
    expect([...affectedWorkflowNodes(definition, ["failed"])]).toEqual(["failed", "child", "merge"]);
    expect([...affectedWorkflowNodes(definition, ["root"])]).toEqual(["root", "failed", "child", "merge"]);
  });

  it("rejects runs that exceed definition budgets or mismatch the snapshot project", () => {
    const definition = createWorkflowDefinition(definitionInput());
    expect(() => createWorkflowRun({ id: "run-1", definition, budget: { ...definition.budget, maxSteps: 21 } })).toThrow(/不能超过/);
    expect(() => createWorkflowRun({ id: "run-1", definition, projectId: "project-2" })).toThrow(/项目或 ID/);
  });

  it("detects tampered definition, input and successful-result hashes", () => {
    const definition = createWorkflowDefinition(definitionInput([node("one", [], { outputSchema: { type: "object", required: ["value"] } })]));
    const run = createWorkflowRun({ id: "run-1", definition });
    run.nodes[0] = succeededNode("one", { value: "ok" }, { output: { value: "ok" }, validation: { validated: true, valid: true } });
    assertWorkflowRunSnapshot(run);
    const inputTamper = structuredClone(run);
    inputTamper.nodes[0].inputSnapshot.workflowInput = { changed: true };
    expect(verifyWorkflowRun(inputTamper).valid).toBe(false);
    const resultTamper = structuredClone(run);
    resultTamper.nodes[0].rawResult.value = "changed";
    expect(verifyWorkflowRun(resultTamper).errors.join(" ")).toMatch(/结果哈希/);
    const definitionTamper = structuredClone(run);
    definitionTamper.definitionSnapshot.nodes[0].prompt = "changed";
    expect(verifyWorkflowRun(definitionTamper).errors.join(" ")).toMatch(/definitionHash/);
  });
});

describe("WorkflowStore", () => {
  it("persists immutable run snapshots and definition versions across reloads", () => {
    const { store, filePath } = makeStore();
    const definition = store.createDefinition(definitionInput());
    const run = store.createRun({ id: "run-1", definitionId: definition.id, input: { value: 1 } });
    store.updateDefinition(definition.id, { name: "Updated" }, { expectedVersion: 1, expectedStatus: "active" });
    const reloaded = new WorkflowStore({ filePath });
    expect(reloaded.getDefinitionVersion(definition.id, 1).name).toBe("Review workflow");
    expect(reloaded.getDefinition(definition.id).version).toBe(2);
    expect(reloaded.getRun(run.id).definitionVersion).toBe(1);
    expect(reloaded.getRun(run.id).definitionSnapshot.name).toBe("Review workflow");
    expect(reloaded.getRun(run.id).definitionHash).toBe(workflowDefinitionHash(definition));
    expect(() => store.updateDefinition(definition.id, { name: "Stale" }, { expectedVersion: 1 })).toThrow(/版本不匹配/);
    expect(store.getDefinition(definition.id).name).toBe("Updated");
  });

  it("uses eventSeq as an atomic CAS token and emits complete ordered snapshots", () => {
    const { store } = makeStore();
    store.createDefinition(definitionInput());
    const run = store.createRun({ id: "run-1", definitionId: "workflow-1" });
    const first = store.transitionRun(run.id, "running", { expectedStatus: "queued", expectedEventSeq: run.eventSeq, at: NOW });
    expect(first.eventSeq).toBe(run.eventSeq + 1);
    expect(() => store.transitionRun(run.id, "succeeded", { expectedEventSeq: run.eventSeq })).toThrow(/事件序号不匹配/);
    const second = store.appendEvent(run.id, "workflow.test", { nodeId: "one" }, { expectedEventSeq: first.eventSeq, at: "2026-01-02T03:04:07.000Z" });
    const events = store.listEvents(run.id);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1].run.status).toBe("running");
    expect(events[2]).toMatchObject({ runId: run.id, projectId: "project-1", type: "workflow.test", node: { nodeId: "one" } });
    expect(events[2].run.eventSeq).toBe(second.eventSeq);
    expect(store.listEvents(run.id, { afterSeq: 1, limit: 1 }).map((event) => event.seq)).toEqual([2]);
    expect(store.getRun(run.id).eventSeq).toBe(3);
  });

  it("sorts and deduplicates replayed events during catch-up without changing run state", () => {
    const { store } = makeStore();
    store.createDefinition(definitionInput());
    const run = store.createRun({ id: "run-1", definitionId: "workflow-1" });
    store.appendEvent(run.id, "workflow.test.2", { at: "2026-01-02T03:04:07.000Z" });
    store.appendEvent(run.id, "workflow.test.3", { at: "2026-01-02T03:04:06.000Z" });
    store.storage.update((document) => {
      const events = document.events.filter((event) => event.runId === run.id);
      document.events = [events[2], events[0], structuredClone(events[2]), events[1]];
      return document;
    });
    expect(store.listEvents(run.id).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(store.listEvents(run.id, { afterSeq: 2 }).map((event) => event.seq)).toEqual([3]);
    expect(store.getRun(run.id).status).toBe("queued");
    expect(store.getRun(run.id).eventSeq).toBe(3);
  });

  it("bounds recent events and records recovery actions", () => {
    const { store } = makeStore(2);
    store.createDefinition(definitionInput());
    const run = store.createRun({ id: "run-1", definitionId: "workflow-1" });
    store.appendEvent(run.id, "workflow.test.1");
    store.appendEvent(run.id, "workflow.test.2");
    expect(store.listEvents(run.id).map((event) => event.seq)).toEqual([2, 3]);
    store.recordRecovery(run.id, { action: "launch_unknown", nodeId: "one" });
    expect(store.listRecoveryLog(run.id)).toEqual([expect.objectContaining({ runId: run.id, action: "launch_unknown", nodeId: "one" })]);
  });

  it("returns clones so callers cannot mutate persisted definitions or runs", () => {
    const { store } = makeStore();
    const definition = store.createDefinition(definitionInput());
    const run = store.createRun({ id: "run-1", definitionId: definition.id });
    definition.nodes[0].prompt = "mutated";
    run.input = { mutated: true };
    expect(store.getDefinition(definition.id).nodes[0].prompt).toBe("Review one");
    expect(store.getRun(run.id).input).toEqual({});
  });
});
