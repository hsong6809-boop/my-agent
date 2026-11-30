import { TestCase, clone, createId, isoNow } from "../core/chain-model.js";
import { evaluateCondition, validateValue } from "../core/chain-validation.js";

function equal(left, right) {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => equal(item, right[index]));
  }
  if (typeof left === "object") {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]));
  }
  return false;
}

function diff(expected, actual, path = "$") {
  if (equal(expected, actual)) return [];
  if (expected === null || actual === null || typeof expected !== "object" || typeof actual !== "object") {
    return [{ path, expected: clone(expected), actual: clone(actual) }];
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) return [{ path, expected: clone(expected), actual: clone(actual) }];
    const differences = [];
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length; index += 1) differences.push(...diff(expected[index], actual[index], `${path}.${index}`));
    return differences;
  }
  const differences = [];
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    differences.push(...diff(expected[key], actual[key], `${path}.${key}`));
  }
  return differences;
}

function abortError() {
  const error = new Error("执行已取消");
  error.name = "AbortError";
  return error;
}

function wait(duration, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, duration);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export class MockExecutor {
  constructor({ delayMs = 0, outputs = {}, failNodes = [], failOnceNodes = [], costPerRun = 0, tokensPerRun = 0 } = {}) {
    this.delayMs = delayMs;
    this.outputs = outputs;
    this.failNodes = new Set(failNodes);
    this.failOnceNodes = new Set(failOnceNodes);
    this.costPerRun = costPerRun;
    this.tokensPerRun = tokensPerRun;
    this.calls = [];
    this.executionMode = "mock";
  }

  setFailNodes(nodeIds) {
    this.failNodes = new Set(nodeIds);
  }

  reset() {
    this.calls = [];
    this.failNodes.clear();
    this.failOnceNodes.clear();
  }

  async execute(node, input, context, signal) {
    this.calls.push({ nodeId: node.id, input: clone(input), runId: context.runId, executionId: context.executionId });
    context.emit?.({ type: "log", text: `Mock 执行 ${node.name}` });
    await wait(this.delayMs, signal);
    if (this.failNodes.has(node.id) || this.failOnceNodes.delete(node.id)) {
      const error = new Error(`Mock 执行失败: ${node.name}`);
      error.code = "MOCK_EXECUTION_FAILED";
      throw error;
    }
    const configured = this.outputs[node.id];
    const output = typeof configured === "function" ? configured(node, input, context) : clone(configured);
    if (output !== undefined) {
      return {
        output,
        usage: { tokens: this.tokensPerRun, costUsd: this.costPerRun, toolCalls: 0 },
      };
    }
    if (node.type === "validator") return { output: { passed: true, score: 1, issues: [] } };
    if (node.type === "retrieval") return { output: { matches: [], citations: [] } };
    if (node.type === "script") return { output: { stdout: "", exitCode: 0 } };
    if (node.type === "processor") return { output: { input } };
    return {
      output: { nodeId: node.id, input },
      artifacts: [`${node.id}.json`],
      logs: [`${node.name} 已完成`],
      usage: { tokens: this.tokensPerRun, costUsd: this.costPerRun, toolCalls: 0 },
    };
  }
}

function qualityChecks(rules, output) {
  const issues = [];
  const scores = [];
  for (const [index, rule] of (rules ?? []).entries()) {
    if (rule.type === "schema") {
      const errors = validateValue(output, rule.schema);
      if (errors.length) issues.push({ ruleIndex: index, code: "QUALITY_SCHEMA_FAILED", errors });
      else scores.push(1);
      continue;
    }
    if (rule.type === "score" || rule.minScore !== undefined) {
      const value = rule.path === "$" ? output : rule.path.split(".").reduce((current, key) => current?.[key], output);
      const minimum = rule.minScore ?? 0;
      if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
        issues.push({ ruleIndex: index, code: "QUALITY_SCORE_FAILED", path: rule.path ?? "$", minimum, actual: value });
      } else scores.push(Math.max(0, Math.min(1, value)));
      continue;
    }
    let passed = false;
    try {
      passed = evaluateCondition(rule, { output });
    } catch (error) {
      issues.push({ ruleIndex: index, code: "INVALID_QUALITY_RULE", message: error.message });
      continue;
    }
    if (!passed) issues.push({ ruleIndex: index, code: "QUALITY_RULE_FAILED", rule: clone(rule) });
    else scores.push(1);
  }
  return {
    issues,
    score: scores.length ? scores.reduce((total, score) => total + score, 0) / scores.length : 1,
  };
}

export class TestRunner {
  constructor({ engine, repeatRuns = 1, minPassRate = 1, requiresHumanReview = false, reviewer = null, now = isoNow, idFactory = createId } = {}) {
    if (!engine || typeof engine.execute !== "function") throw new Error("TestRunner 需要 ChainEngine");
    this.engine = engine;
    this.registry = engine.registry;
    this.repeatRuns = repeatRuns;
    this.minPassRate = minPassRate;
    this.requiresHumanReview = requiresHumanReview;
    this.reviewer = reviewer;
    this.now = now;
    this.idFactory = idFactory;
  }

  async runTestCase(testCase, options = {}) {
    const test = testCase instanceof TestCase ? testCase : new TestCase(testCase);
    const repeatRuns = options.repeatRuns ?? testCase.repeatRuns ?? this.repeatRuns;
    const minPassRate = options.minPassRate ?? testCase.minPassRate ?? this.minPassRate;
    const requiresHumanReview = options.requiresHumanReview ?? testCase.requiresHumanReview ?? this.requiresHumanReview;
    if (!Number.isInteger(repeatRuns) || repeatRuns < 1 || repeatRuns > 100) throw new Error("repeatRuns 必须是 1～100 的整数");
    if (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1) throw new Error("minPassRate 必须是 0～1 的数值");
    const runs = [];
    for (let index = 0; index < repeatRuns; index += 1) {
      const input = clone(options.input ?? test.input);
      const run = options.definition
        ? await this.engine.executeDefinition(options.definition, input, {
          chainId: options.chainId ?? null,
          executionMode: options.executionMode ?? "test",
        })
        : await this.engine.execute(options.chainVersionId ?? options.chainId, input, {
          versionId: options.chainVersionId,
          executionMode: options.executionMode ?? this.engine.executionMode,
        });
      const differences = test.expected === null ? [] : diff(test.expected, run.output);
      const quality = qualityChecks(test.qualityRules, run.output);
      let humanReview = { required: requiresHumanReview, approved: !requiresHumanReview, pending: false };
      if (requiresHumanReview) {
        const reviewer = options.reviewer ?? this.reviewer;
        const result = reviewer ? await reviewer(run, test) : null;
        humanReview = result === null || result === undefined
          ? { required: true, approved: false, pending: true }
          : { required: true, approved: result.approved === true, pending: false, notes: result.notes ?? null, reviewer: result.reviewer ?? null };
      }
      const passed = run.status === "succeeded"
        && differences.length === 0
        && quality.issues.length === 0
        && humanReview.approved;
      runs.push({
        index,
        runId: run.id,
        chainVersionId: run.chainVersionId,
        status: run.status,
        passed,
        input,
        output: clone(run.output),
        differences,
        quality,
        humanReview,
        costUsd: run.usage.costUsd ?? 0,
        durationMs: run.usage.elapsedMs ?? 0,
        usage: clone(run.usage),
        nodeRuns: clone(run.nodeRuns),
        executionMode: run.executionMode,
        error: clone(run.error),
      });
    }
    const passedRuns = runs.filter((run) => run.passed).length;
    const passRate = passedRuns / runs.length;
    const pendingHumanReview = runs.some((run) => run.humanReview.pending);
    const executionModes = [...new Set(runs.map((run) => run.executionMode))];
    const report = {
      id: this.idFactory("report"),
      testCaseId: test.id,
      name: test.name,
      input: clone(test.input),
      expected: clone(test.expected),
      repeatRuns,
      passedRuns,
      totalRuns: runs.length,
      passRate,
      minPassRate,
      passed: passRate >= minPassRate && !pendingHumanReview,
      pendingHumanReview,
      requiresHumanReview,
      totalCostUsd: runs.reduce((total, run) => total + run.costUsd, 0),
      averageCostUsd: runs.reduce((total, run) => total + run.costUsd, 0) / runs.length,
      worstDurationMs: Math.max(...runs.map((run) => run.durationMs)),
      differences: [
        ...runs.flatMap((run) => run.differences.map((item) => ({ kind: "expected", runId: run.runId, ...item }))),
        ...runs.slice(1).flatMap((run) => diff(runs[0].output, run.output).map((item) => ({ kind: "variation", runId: run.runId, baselineRunId: runs[0].runId, ...item }))),
      ],
      executionMode: executionModes.length === 1 ? executionModes[0] : executionModes,
      executionModes,
      canFix: passRate >= minPassRate && !pendingHumanReview
        && executionModes.every((mode) => mode !== "mock")
        && !this.engine.isMockExecution?.(),
      runs,
      createdAt: this.now(),
    };
    if (options.draftId) this.registry.addTestReport(options.draftId, report);
    return report;
  }

  async runSuite(chainOrVersionId, testCases, options = {}) {
    const tests = (testCases ?? []).filter((test) => test.enabled !== false);
    const reports = [];
    for (const test of tests) {
      reports.push(await this.runTestCase(test, {
        ...options,
        chainId: options.chainId ?? chainOrVersionId,
      }));
    }
    const totalRuns = reports.reduce((total, report) => total + report.totalRuns, 0);
    const passedRuns = reports.reduce((total, report) => total + report.passedRuns, 0);
    const executionModes = [...new Set(reports.flatMap((report) => report.executionModes))];
    return {
      id: this.idFactory("suite"),
      passed: reports.length > 0 && reports.every((report) => report.passed),
      passRate: totalRuns ? passedRuns / totalRuns : 0,
      passedRuns,
      totalRuns,
      totalCostUsd: reports.reduce((total, report) => total + report.totalCostUsd, 0),
      averageCostUsd: totalRuns ? reports.reduce((total, report) => total + report.totalCostUsd, 0) / totalRuns : 0,
      worstDurationMs: Math.max(0, ...reports.map((report) => report.worstDurationMs)),
      differences: reports.flatMap((report) => report.differences.map((item) => ({ ...item, testCaseId: report.testCaseId }))),
      pendingHumanReview: reports.some((report) => report.pendingHumanReview),
      executionMode: executionModes.length === 1 ? executionModes[0] : executionModes,
      executionModes,
      canFix: reports.length > 0 && reports.every((report) => report.canFix),
      reports,
      createdAt: this.now(),
    };
  }
}

export function createTestRunner(options) {
  return new TestRunner(options);
}

export { TestRunner as ChainTestRunner };
