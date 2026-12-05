import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefinition } from "../../src/main/chains/models";
import { ChainStore } from "../../src/main/chains/store";
import { TestService } from "../../src/main/chains/test-service";

const tempDirs = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function tempStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chain-test-service-"));
  tempDirs.push(directory);
  return new ChainStore({ filePath: path.join(directory, "chains.json"), logger: { error() {} } });
}

function node(id, dependsOn = [], overrides = {}) {
  return {
    id,
    name: id,
    type: "processor",
    config: { operation: "template", template: "{{input}}" },
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    dependsOn,
    timeout: 1_000,
    retries: 0,
    permissions: [],
    position: { x: 0, y: 0 },
    ...overrides,
  };
}

function definition(tests, overrides = {}) {
  return createDefinition({ name: "测试链路", nodes: [node("work")], edges: [], tests, ...overrides });
}

function testCase(id, overrides = {}) {
  return {
    id,
    name: id,
    input: { value: 1 },
    expected: { ok: true },
    repeatRuns: 1,
    minPassRate: 1,
    enabled: true,
    nodeIds: ["work"],
    ...overrides,
  };
}

function runnerFor(handler) {
  const calls = [];
  return {
    calls,
    async run(options) {
      calls.push(options);
      return handler(options, calls.length);
    },
  };
}

function succeeded(options, overrides = {}) {
  return {
    id: `run-${options.testCaseId}-${options.repeatIndex}`,
    status: "succeeded",
    output: { ok: true, value: 1 },
    durationMs: 12,
    cost: 0.02,
    usage: { costUsd: 0.02, durationMs: 12 },
    ...overrides,
  };
}

function failed(options, overrides = {}) {
  return {
    id: `run-${options.testCaseId}-${options.repeatIndex}`,
    status: "failed",
    output: null,
    durationMs: 8,
    cost: 0.01,
    usage: { costUsd: 0.01, durationMs: 8 },
    error: { code: "CHAIN_RUN_FAILED", message: "运行失败" },
    ...overrides,
  };
}

function issueCodes(issues) {
  return (issues ?? []).map((item) => item.code);
}

function stubArchitect(repairedDefinition, { changedNodeIds = ["work"], repairBudget = null, error = null } = {}) {
  return {
    repairBudget,
    async repair() {
      if (error) throw error;
      return { definition: repairedDefinition, changedNodeIds, usage: { costUsd: 0.01 } };
    },
  };
}

describe("TestService expectFailure cases", () => {
  it("passes only when the run actually fails", async () => {
    const store = tempStore();
    const draft = store.createDraft({
      definition: definition([testCase("bad", { expectFailure: true, expected: undefined, input: {} })]),
    });

    const failing = new TestService({ store, runner: runnerFor((options) => failed(options)) });
    const failedReport = await failing.runTests(draft.id);
    expect(failedReport.cases[0].passed).toBe(true);
    expect(failedReport.cases[0].passRate).toBe(1);

    const passing = new TestService({ store, runner: runnerFor((options) => succeeded(options)) });
    const passedReport = await passing.runTests(draft.id);
    expect(passedReport.cases[0].passed).toBe(false);
    expect(issueCodes(passedReport.cases[0].issues)).toContain("EXPECTED_FAILURE_NOT_OBSERVED");
  });
});

describe("TestService.runTests report", () => {
  it("keeps the legacy blocks and adds gates, cases, passRate and cost/duration metrics", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([testCase("case-1", { repeatRuns: 2 })]) });
    const runner = runnerFor((options) => succeeded(options));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id);

    expect(report).toMatchObject({
      draftId: draft.id,
      chainId: draft.chainId,
      fullRegression: false,
      fullCoverage: true,
      selectedTestCaseIds: ["case-1"],
      eligibleToFix: true,
      eligibleToPin: true,
    });
    expect(report.definitionHash).toMatch(/^[0-9a-f]{64}$/);

    expect(report.gates).toMatchObject({
      structure: { passed: true, issues: [] },
      contracts: { passed: true, issues: [] },
      realRun: { passed: true, issues: [] },
      standardCases: { passed: true, issues: [] },
    });
    for (const gate of Object.values(report.gates)) {
      expect(typeof gate.passed).toBe("boolean");
      expect(Array.isArray(gate.issues)).toBe(true);
    }

    expect(report.cases).toBe(report.standardCases.cases);
    expect(report.cases).toHaveLength(1);
    expect(report.cases[0]).toMatchObject({ testCaseId: "case-1", passed: true, passRate: 1, repeatRuns: 2, minPassRate: 1 });
    expect(report.cases[0].runs).toHaveLength(2);
    expect(report.cases[0].runs[0]).toMatchObject({ passed: true, costUsd: 0.02, durationMs: 12 });
    expect(report.cases[0].averageCostUsd).toBeCloseTo(0.02);
    expect(report.cases[0].worstDurationMs).toBe(12);

    expect(report.passRate).toBe(1);
    expect(report.averageCostUsd).toBeCloseTo(0.02);
    expect(report.worstDurationMs).toBe(12);
    expect(report.realRun).toMatchObject({ passed: true, totalRuns: 2, passedRuns: 2, passRate: 1 });
    expect(report.structure.passed).toBe(true);
    expect(report.contracts.passed).toBe(true);
    expect(report.standardCases).toMatchObject({ passed: true, total: 1, passedCount: 1 });
    expect(report.permissionRisks).toEqual([]);
    expect(report.permissionRiskDetails).toEqual([]);
  });

  it("computes per-case and overall pass rates across repeated runs", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([testCase("case-1", { repeatRuns: 3, minPassRate: 2 / 3 })]) });
    const runner = runnerFor((options, count) => (count === 3 ? failed(options) : succeeded(options)));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id);

    expect(runner.calls).toHaveLength(3);
    expect(report.cases[0].passRate).toBeCloseTo(2 / 3);
    expect(report.cases[0].passedRuns).toBe(2);
    expect(report.cases[0].passed).toBe(true);
    expect(report.passRate).toBeCloseTo(2 / 3);
    expect(report.realRun.passRate).toBeCloseTo(2 / 3);
    expect(report.realRun.passedRuns).toBe(2);
    expect(report.gates.realRun.passed).toBe(true);
    expect(report.gates.standardCases.passed).toBe(true);
  });

  it("surfaces failures through the gates and blocks confirmation", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([testCase("case-1")]) });
    const runner = runnerFor((options) => failed(options));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id);

    expect(report.gates.realRun.passed).toBe(false);
    expect(issueCodes(report.gates.realRun.issues)).toContain("REAL_RUN_FAILED");
    expect(report.gates.standardCases.passed).toBe(false);
    expect(issueCodes(report.gates.standardCases.issues)).toContain("TEST_CASE_FAILED");
    expect(report.passRate).toBe(0);
    expect(report.eligibleToFix).toBe(false);
    await expect(service.confirmFix(draft.id, { confirmedBy: "qa" }))
      .rejects.toMatchObject({ code: "CHAIN_NOT_ELIGIBLE_TO_FIX" });
    expect(store.listVersions(draft.chainId)).toHaveLength(0);
  });

  it("fails the structure gate and skips real runs for an unknown executor", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([testCase("case-1")], { nodes: [node("work", [], { type: "ghost" })] }) });
    const runner = runnerFor((options) => succeeded(options));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id);

    expect(report.gates.structure.passed).toBe(false);
    expect(issueCodes(report.gates.structure.issues)).toContain("INVALID_NODE_TYPE");
    expect(report.gates.realRun.passed).toBe(false);
    expect(issueCodes(report.gates.realRun.issues)).toContain("REAL_RUN_SKIPPED");
    expect(report.realRun.totalRuns).toBe(0);
    expect(report.eligibleToFix).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });

  it("fails the contracts gate when a producer misses a required field", async () => {
    const store = tempStore();
    const draft = store.createDraft({
      definition: createDefinition({
        name: "契约链路",
        nodes: [
          node("producer", [], { outputSchema: { type: "object", properties: { title: { type: "string" } } } }),
          node("consumer", ["producer"], { inputSchema: { type: "object", required: ["body"] } }),
        ],
        edges: [{ id: "edge-1", from: "producer", to: "consumer", kind: "depends" }],
        tests: [testCase("case-1", { nodeIds: ["consumer"] })],
      }),
    });
    const runner = runnerFor((options) => succeeded(options));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id);

    expect(report.gates.contracts.passed).toBe(false);
    expect(issueCodes(report.gates.contracts.issues)).toContain("CONTRACT_FIELD_MISSING");
    expect(report.gates.realRun.passed).toBe(false);
    expect(report.eligibleToFix).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });

  it("requires full coverage before a draft may be fixed", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([testCase("case-1"), testCase("case-2")]) });
    const runner = runnerFor((options) => succeeded(options));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id, { testCaseIds: ["case-1"] });

    expect(report.fullCoverage).toBe(false);
    expect(report.selectedTestCaseIds).toEqual(["case-1"]);
    expect(issueCodes(report.issues)).toContain("TEST_COVERAGE_PARTIAL");
    expect(report.eligibleToFix).toBe(false);
    await expect(service.confirmFix(draft.id, { confirmedBy: "qa" }))
      .rejects.toMatchObject({ code: "CHAIN_NOT_ELIGIBLE_TO_FIX" });
  });

  it("exposes permission risks as strings and keeps the raw details", async () => {
    const store = tempStore();
    const draft = store.createDraft({
      definition: definition([testCase("case-1")], {
        nodes: [node("work", [], { permissions: ["fs.read"] }), node("review", ["work"], { type: "script", config: { code: "return input" } })],
        edges: [{ id: "edge-1", from: "work", to: "review", kind: "depends" }],
        permissions: ["fs.read"],
      }),
    });
    const runner = runnerFor((options) => succeeded(options));
    const service = new TestService({ store, runner });

    const report = await service.runTests(draft.id);

    expect(report.gates.structure.passed).toBe(true);
    expect(report.permissionRisks).toEqual(expect.arrayContaining(["节点权限: fs.read", "Script 在受限 node:vm 环境执行"]));
    for (const risk of report.permissionRisks) expect(typeof risk).toBe("string");
    expect(report.permissionRiskDetails).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "work", severity: "medium", blocking: false }),
    ]));
  });

  it("pins a version once the full report is eligible", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([testCase("case-1")]) });
    const audits = [];
    const adapter = {
      getDraft: (id) => store.getDraft(id),
      updateDraft: (id, patch) => store.updateDraft(id, patch),
      createVersion: (input) => store.createVersion(input),
      updateAsset: (chainId, patch) => ({ ...store.getAsset(chainId), ...patch }),
      writeAudit: (entry) => { audits.push(entry); return entry; },
    };
    const service = new TestService({ store: adapter, runner: runnerFor((options) => succeeded(options)) });

    const report = await service.runTests(draft.id);
    const fixed = await service.confirmFix(draft.id, { confirmedBy: "qa" });

    expect(report.eligibleToFix).toBe(true);
    expect(fixed.versionId).toBe(fixed.version.id);
    expect(fixed.pinnedDependencies.executorVersions).toMatchObject({ processor: "1.0.0" });
    expect(audits.map((entry) => entry.action)).toContain("chain.confirm_fix");
    expect(store.listVersions(draft.chainId)).toHaveLength(1);
  });
});

describe("TestService.fixDraft", () => {
  function failingSetup() {
    const store = tempStore();
    const tests = [testCase("case-keep", { nodeIds: ["keep"] }), testCase("case-work", { nodeIds: ["work"] })];
    const draft = store.createDraft({ definition: definition(tests, { nodes: [node("keep"), node("work", ["keep"])] }) });
    const runner = runnerFor((options) => (options.testCaseId === "case-work" ? failed(options) : succeeded(options)));
    return { store, draft, runner, tests };
  }

  it("stores the architect budget snapshot and reruns the affected cases", async () => {
    const { store, draft, runner, tests } = failingSetup();
    const repairBudget = {
      repairRounds: 1,
      maxRepairRounds: 3,
      noImprovementRounds: 0,
      budget: { maxCostUsd: 3 },
      usage: { tokens: 120, costUsd: 0.04, durationMs: 900 },
      stopReason: null,
    };
    const repaired = definition(tests, { nodes: [node("keep"), node("work", ["keep"], { config: { operation: "format", format: "text" } })] });
    const architect = stubArchitect(repaired, { repairBudget });
    const service = new TestService({ store, runner, architect });

    const before = await service.runTests(draft.id);
    expect(before.gates.standardCases.passed).toBe(false);
    expect(runner.calls.map((call) => call.testCaseId)).toEqual(["case-keep", "case-work"]);

    const result = await service.fixDraft(draft.id);

    expect(result.rerunTestCaseIds).toEqual(["case-work"]);
    expect(runner.calls.slice(2).map((call) => call.testCaseId)).toEqual(["case-work"]);
    expect(result.report.selectedTestCaseIds).toEqual(["case-work"]);
    expect(result.report.fullCoverage).toBe(false);

    const saved = store.getDraft(draft.id);
    expect(saved.architect).toEqual(repairBudget);
    expect(saved.architect).not.toBe(repairBudget);
    expect(saved.definition.nodes.find((item) => item.id === "work").config).toMatchObject({ operation: "format", format: "text" });
    expect(result.architect).toEqual(repairBudget);
    expect(result.draft.architect).toEqual(repairBudget);
  });

  it("honours an explicit rerun list from the caller", async () => {
    const { store, draft, runner, tests } = failingSetup();
    const service = new TestService({
      store,
      runner,
      architect: stubArchitect(definition(tests), { repairBudget: { repairRounds: 1 } }),
    });

    await service.runTests(draft.id);
    const result = await service.fixDraft(draft.id, { testCaseIds: ["case-keep"] });

    expect(result.rerunTestCaseIds).toEqual(["case-keep"]);
    expect(result.report.selectedTestCaseIds).toEqual(["case-keep"]);
  });

  it("reruns everything for a full regression", async () => {
    const { store, draft, runner, tests } = failingSetup();
    const service = new TestService({
      store,
      runner,
      architect: stubArchitect(definition(tests), { repairBudget: { repairRounds: 1 } }),
    });

    await service.runTests(draft.id);
    const result = await service.fixDraft(draft.id, { fullRegression: true });

    expect(result.rerunTestCaseIds.sort()).toEqual(["case-keep", "case-work"]);
    expect(result.report.fullRegression).toBe(true);
  });

  it("keeps the draft untouched when the architect repair budget is exhausted", async () => {
    const { store, draft, runner } = failingSetup();
    const stopped = Object.assign(new Error("自动修复已停止: max_rounds"), { code: "ARCHITECT_REPAIR_STOPPED", status: 429 });
    const service = new TestService({
      store,
      runner,
      architect: stubArchitect(null, { error: stopped, repairBudget: { repairRounds: 3, stopReason: "max_rounds" } }),
    });

    const before = store.getDraft(draft.id);
    await service.runTests(draft.id);
    await expect(service.fixDraft(draft.id)).rejects.toMatchObject({ code: "ARCHITECT_REPAIR_STOPPED" });

    const after = store.getDraft(draft.id);
    expect(after.definition).toEqual(before.definition);
    expect(after.architect).toEqual(before.architect);
    expect(after.architect).toMatchObject({ repairRounds: 0, stopReason: null });
    expect(after.testReports).toHaveLength(1);
  });
});
