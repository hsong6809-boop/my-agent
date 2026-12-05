const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const Ajv = require("ajv").default;
const { AppError } = require("../lib/errors");
const { EXECUTOR_VERSIONS } = require("./executors/executor-registry");
const { clone, getPath, normalizeUsage } = require("./executors/helpers");
const { validateDefinition } = require("./validation");
const { repairTests } = require("./repair");

function definitionHash(definition) {
  return crypto.createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

function issue(code, message, path) {
  return { code, message, ...(path ? { path } : {}) };
}

function validateStructure(definition) {
  const validated = validateDefinition(definition, { executors: new Set(Object.keys(EXECUTOR_VERSIONS)) });
  if (!validated.valid) return { passed: false, issues: validated.errors, warnings: validated.warnings };
  const issues = [];
  if (!definition || typeof definition !== "object" || !Array.isArray(definition.nodes) || !definition.nodes.length) {
    return { passed: false, issues: [issue("STRUCTURE_NODES_REQUIRED", "链路需要非空 nodes 数组")] };
  }
  if (definition.nodes.length > 200) issues.push(issue("STRUCTURE_NODE_LIMIT", "节点数超过 200"));
  const nodes = new Map();
  for (const node of definition.nodes) {
    if (!node || typeof node !== "object" || typeof node.id !== "string" || !node.id) {
      issues.push(issue("STRUCTURE_NODE_INVALID", "节点需要非空 id"));
      continue;
    }
    if (nodes.has(node.id)) issues.push(issue("STRUCTURE_NODE_DUPLICATE", `节点 id 重复: ${node.id}`, node.id));
    nodes.set(node.id, node);
    if (!EXECUTOR_VERSIONS[node.type]) issues.push(issue("STRUCTURE_EXECUTOR_UNKNOWN", `未知执行器: ${node.type}`, node.id));
    if (node.config !== undefined && (!node.config || typeof node.config !== "object" || Array.isArray(node.config))) {
      issues.push(issue("STRUCTURE_CONFIG_INVALID", "node.config 必须是对象", node.id));
    }
    if (node.dependsOn !== undefined && !Array.isArray(node.dependsOn)) issues.push(issue("STRUCTURE_DEPENDENCIES_INVALID", "dependsOn 必须是数组", node.id));
    for (const dependency of node.dependsOn ?? []) {
      if (!nodes.has(dependency) && !definition.nodes.some((item) => item?.id === dependency)) {
        issues.push(issue("STRUCTURE_DEPENDENCY_MISSING", `依赖节点不存在: ${dependency}`, node.id));
      }
    }
    if (node.permissions !== undefined && !Array.isArray(node.permissions) && typeof node.permissions !== "object") {
      issues.push(issue("STRUCTURE_PERMISSIONS_INVALID", "permissions 格式无效", node.id));
    }
    if (node.type === "map") {
      const config = node.config ?? {};
      const steps = Array.isArray(config.subflow) ? config.subflow : config.subflow?.steps ?? config.steps;
      if (!Array.isArray(steps) || !steps.length) issues.push(issue("STRUCTURE_MAP_SUBFLOW", "Map 需要预定义 subflow", node.id));
      for (const field of ["maxItems", "concurrency", "itemTimeoutMs"]) {
        if (config[field] !== undefined && (!Number.isSafeInteger(config[field]) || config[field] < 1)) {
          issues.push(issue("STRUCTURE_MAP_LIMIT", `Map ${field} 必须是正整数`, node.id));
        }
      }
    }
  }
  const edges = Array.isArray(definition.edges) ? definition.edges : [];
  const outgoing = new Map([...nodes.keys()].map((id) => [id, []]));
  const edgeKeys = new Set();
  for (const edge of edges) {
    if (!edge || typeof edge !== "object") {
      issues.push(issue("STRUCTURE_EDGE_INVALID", "边必须是对象"));
      continue;
    }
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
      issues.push(issue("STRUCTURE_EDGE_REFERENCE", `边引用不存在的节点: ${edge.from} -> ${edge.to}`));
      continue;
    }
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind ?? "default"}`;
    if (edgeKeys.has(key)) issues.push(issue("STRUCTURE_EDGE_DUPLICATE", `边重复: ${edge.from} -> ${edge.to}`));
    edgeKeys.add(key);
    if (edge.kind !== "loop") outgoing.get(edge.from)?.push(edge.to);
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) {
      issues.push(issue("STRUCTURE_CYCLE", `普通依赖成环: ${id}`, id));
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const target of outgoing.get(id) ?? []) visit(target);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of nodes.keys()) visit(id);
  const maxParallel = definition.maxParallel ?? 4;
  if (!Number.isSafeInteger(maxParallel) || maxParallel < 1 || maxParallel > 64) issues.push(issue("STRUCTURE_PARALLEL_INVALID", "maxParallel 必须是 1–64 的整数"));
  return { passed: issues.length === 0, issues, warnings: validated.warnings };
}

function schemaObject(schema, label, issues) {
  if (schema === undefined || schema === null || schema === "") return null;
  let value = schema;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch (error) {
      issues.push(issue("CONTRACT_SCHEMA_INVALID", `${label} Schema 不是合法 JSON: ${error.message}`, label));
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || value.$async === true) {
    issues.push(issue("CONTRACT_SCHEMA_INVALID", `${label} Schema 必须是同步 JSON Schema 对象`, label));
    return null;
  }
  return value;
}

function validateContracts(definition, ajv) {
  const issues = [];
  const schemas = new Map();
  const compile = (schema, label) => {
    if (!schema) return null;
    try { return ajv.compile(schema); } catch (error) {
      issues.push(issue("CONTRACT_SCHEMA_COMPILE", `${label} Schema 编译失败: ${error.message}`, label));
      return null;
    }
  };
  compile(schemaObject(definition.inputSchema, "definition.inputSchema", issues), "definition.inputSchema");
  compile(schemaObject(definition.outputSchema, "definition.outputSchema", issues), "definition.outputSchema");
  for (const node of definition.nodes ?? []) {
    const input = schemaObject(node.inputSchema, `${node.id}.inputSchema`, issues);
    const output = schemaObject(node.outputSchema, `${node.id}.outputSchema`, issues);
    schemas.set(node.id, { input, output });
    compile(input, `${node.id}.inputSchema`);
    compile(output, `${node.id}.outputSchema`);
  }
  const edges = Array.isArray(definition.edges) ? definition.edges : [];
  for (const edge of edges) {
    const producer = schemas.get(edge.from)?.output;
    const consumer = schemas.get(edge.to)?.input;
    if (!producer?.properties || !consumer?.required) continue;
    for (const field of consumer.required) {
      if (!Object.prototype.hasOwnProperty.call(producer.properties, field) && producer.additionalProperties !== true) {
        issues.push(issue("CONTRACT_FIELD_MISSING", `${edge.from} 输出缺少 ${edge.to} 必填字段 ${field}`, `${edge.from}->${edge.to}`));
      }
    }
  }
  return { passed: issues.length === 0, issues };
}

function subsetMatches(actual, expected, path = "") {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length
      && expected.every((value, index) => subsetMatches(actual[index], value, `${path}[${index}]`));
  }
  if (expected && typeof expected === "object") {
    return Boolean(actual && typeof actual === "object" && !Array.isArray(actual))
      && Object.entries(expected).every(([key, value]) => subsetMatches(actual[key], value, path ? `${path}.${key}` : key));
  }
  return isDeepStrictEqual(actual, expected);
}

function expectedSchema(testCase) {
  if (testCase.expectedSchema !== undefined) return testCase.expectedSchema;
  if (testCase.expected?.schema !== undefined) return testCase.expected.schema;
  if (testCase.expected?.jsonSchema !== undefined) return testCase.expected.jsonSchema;
  if (testCase.expected?.$schema !== undefined) return testCase.expected;
  if (testCase.expected && typeof testCase.expected === "object" && testCase.expected.type
    && (testCase.expected.properties || testCase.expected.required || testCase.expected.items || testCase.expected.enum)) {
    return testCase.expected;
  }
  return null;
}

function normalizedRules(testCase) {
  const rules = [];
  const source = testCase.qualityRules ?? testCase.rules ?? testCase.expectations ?? {};
  if (Array.isArray(source)) rules.push(...source);
  else if (source && typeof source === "object") {
    for (const [type, value] of Object.entries(source)) {
      if (["contains", "not-contains", "notContains", "min-score", "minScore", "max-duration-ms", "maxDurationMs", "max-cost", "maxCost"].includes(type)) {
        rules.push(...(Array.isArray(value) ? value.map((item) => ({ type, value: item })) : [{ type, value }]));
      }
    }
  }
  for (const type of ["contains", "notContains", "minScore", "maxDurationMs", "maxCost"]) {
    if (testCase[type] !== undefined) rules.push({ type, value: testCase[type] });
  }
  return rules;
}

function textOf(value) {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function evaluateRun(run, testCase, ajv) {
  const issues = [];
  const output = run?.output ?? run?.result ?? run?.artifacts;
  const schema = expectedSchema(testCase);
  if (schema) {
    try {
      const validate = ajv.compile(schema);
      if (!validate(output)) issues.push(issue("EXPECTED_SCHEMA", `输出不符合 JSON Schema: ${ajv.errorsText(validate.errors)}`));
    } catch (error) {
      issues.push(issue("EXPECTED_SCHEMA_INVALID", `expected Schema 无效: ${error.message}`));
    }
  } else if (testCase.expected !== undefined && !subsetMatches(output, testCase.expected)) {
    issues.push(issue("EXPECTED_SUBSET", "输出不符合 expected 子集"));
  }
  for (const rule of normalizedRules(testCase)) {
    const type = String(rule.type ?? rule.operator ?? "").toLowerCase();
    const threshold = rule.value ?? rule.threshold ?? rule.min ?? rule.max;
    const value = getPath(output, rule.path ?? rule.field);
    let passed = true;
    switch (type) {
      case "contains": passed = textOf(value).includes(String(threshold)); break;
      case "not-contains":
      case "notcontains": passed = !textOf(value).includes(String(threshold)); break;
      case "min-score":
      case "minscore": {
        const score = value ?? output?.score ?? output?.qualityScore ?? output?.quality?.score ?? run?.qualityScore;
        passed = typeof score === "number" && score >= Number(threshold);
        break;
      }
      case "max-duration-ms":
      case "maxdurationms": passed = Number(run?.durationMs ?? run?.usage?.durationMs ?? 0) <= Number(threshold); break;
      case "max-cost":
      case "maxcost": passed = Number(run?.cost ?? run?.usage?.costUsd ?? run?.usage?.cost ?? 0) <= Number(threshold); break;
      default: issues.push(issue("QUALITY_RULE_UNKNOWN", `未知验收规则: ${type}`)); continue;
    }
    if (!passed) issues.push(issue(`QUALITY_${type.replaceAll("-", "_").toUpperCase()}`, rule.message ?? `验收规则未通过: ${type}`, rule.path));
  }
  const status = String(run?.status ?? "succeeded").toLowerCase();
  const executionPassed = !run?.error && ["succeeded", "success", "completed"].includes(status);
  if (!executionPassed) issues.push(issue("REAL_RUN_FAILED", run?.error?.message ?? `运行状态为 ${status}`));
  return { passed: executionPassed && issues.length === 0, issues, output };
}

function humanApproval(draft, testCase) {
  const candidates = [
    draft.humanReviewApprovals?.[testCase.id],
    draft.humanReviews?.[testCase.id],
    testCase.humanReview,
    ...(draft.definition?.tests?.length === 1 ? [draft.humanReview] : []),
  ];
  return candidates.find((item) => item?.approved === true) ?? null;
}

function permissionRisks(definition) {
  const risks = [];
  for (const node of definition.nodes ?? []) {
    const permissions = node.permissions ?? node.config?.permissions ?? [];
    if (Array.isArray(permissions) && permissions.length) {
      risks.push({ nodeId: node.id, severity: "medium", blocking: false, message: `节点权限: ${permissions.join(", ")}` });
    }
    if (node.type === "script") risks.push({ nodeId: node.id, severity: "low", blocking: false, message: "Script 在受限 node:vm 环境执行" });
    if (node.type === "tool" && ["high", "critical"].includes(node.config?.risk)) {
      risks.push({ nodeId: node.id, severity: "high", blocking: false, tool: node.config.tool ?? node.config.name, message: "高风险工具必须由权限服务审批" });
    }
  }
  return risks;
}

class TestService {
  constructor(options = {}) {
    const { store, runner, architect, ajv = new Ajv({ allErrors: true, strict: false }), maxWaitMs = 15 * 60_000 } = options;
    if (!store || typeof store.getDraft !== "function") throw new AppError("CHAIN_TEST_STORE_REQUIRED", "TestService 需要 store.getDraft", { status: 400 });
    this.store = store;
    this.runner = runner;
    this.architect = architect;
    this.ajv = ajv;
    this.maxWaitMs = maxWaitMs;
    this.ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  }

  _draft(draftId) {
    const draft = this.store.getDraft(draftId);
    if (!draft) throw new AppError("CHAIN_DRAFT_NOT_FOUND", `链路草稿不存在: ${draftId}`, { status: 404 });
    return draft;
  }

  _latestReport(draft) {
    if (typeof this.store.getLatestTestReport === "function") {
      const report = this.store.getLatestTestReport(draft.id);
      if (report) return report;
    }
    if (typeof this.store.getTestReports === "function") {
      const value = this.store.getTestReports(draft.id);
      const reports = Array.isArray(value) ? value : value?.reports ?? [];
      return reports.slice().sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))[0];
    }
    return (draft.testReports ?? []).slice().sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))[0];
  }

  async _persistDraft(draft, patch) {
    if (typeof this.store.updateDraft === "function") return this.store.updateDraft(draft.id, patch);
    if (typeof this.store.saveDraft === "function") return this.store.saveDraft({ ...draft, ...patch });
    throw new AppError("CHAIN_TEST_STORE_READONLY", "Store 不支持保存草稿", { status: 500 });
  }

  async _saveReport(draft, report) {
    if (typeof this.store.saveTestReport === "function") {
      await this.store.saveTestReport(draft.id, report);
      return;
    }
    await this._persistDraft(draft, { testReports: [...(draft.testReports ?? []), report] });
  }

  async _waitForRun(run) {
    if (typeof this.runner.wait === "function") return this.runner.wait(run.runId ?? run.id);
    const runId = run.runId ?? run.id;
    const terminal = new Set(["succeeded", "failed", "cancelled", "waiting_input", "waiting_permission", "paused", "blocked"]);
    const deadline = Date.now() + this.maxWaitMs;
    while (!terminal.has(run.status)) {
      if (Date.now() > deadline) throw new AppError("CHAIN_TEST_RUN_TIMEOUT", `测试运行等待超时: ${runId}`, { status: 408 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      run = this.runner.getRun(runId);
      if (!run) throw new AppError("CHAIN_TEST_RUN_NOT_FOUND", `测试运行不存在: ${runId}`, { status: 404 });
    }
    return run;
  }

  async _runOnce(draft, testCase, input, repeatIndex) {
    if (!this.runner || (typeof this.runner.run !== "function" && typeof this.runner.start !== "function")) {
      throw new AppError("CHAIN_TEST_RUNNER_REQUIRED", "TestService 需要 runner.run 或 runner.start", { status: 503 });
    }
    const startedAt = Date.now();
    const options = {
      draftId: draft.id,
      chainId: draft.chainId,
      input: clone(input),
      projectId: draft.projectId,
      testCaseId: testCase.id,
      repeatIndex,
      mode: "test",
      responses: clone(testCase.responses ?? {}),
      metadata: { source: "chain-test", draftId: draft.id, testCaseId: testCase.id, repeatIndex },
    };
    let result;
    if (typeof this.runner.run === "function") result = await this.runner.run(options);
    else {
      const started = await this.runner.start(options);
      result = await this._waitForRun(started);
    }
    const run = result?.run ?? result ?? {};
    const usage = normalizeUsage(run.usage ?? result?.usage);
    const elapsed = run.startedAt && run.finishedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : Date.now() - startedAt;
    return {
      ...run,
      runId: run.runId ?? run.id ?? `test-${draft.id}-${testCase.id}-${repeatIndex + 1}-${startedAt}`,
      durationMs: Number(run.durationMs ?? usage.durationMs ?? elapsed) || 0,
      cost: Number(run.cost ?? usage.costUsd) || 0,
      usage,
    };
  }

  async runTests(draftId, options = {}) {
    const { testCaseIds, fullRegression = false, input } = options;
    const draft = this._draft(draftId);
    const definition = draft.definition;
    const structure = validateStructure(definition);
    const contracts = validateContracts(definition, this.ajv);
    const allTests = repairTests(Array.isArray(definition.tests) ? definition.tests : [], [])
      .filter((testCase) => testCase.enabled !== false);
    const requested = Array.isArray(testCaseIds) ? new Set(testCaseIds) : null;
    const selected = requested ? allTests.filter((testCase) => requested.has(testCase.id)) : allTests;
    const unknown = requested ? [...requested].filter((id) => !allTests.some((testCase) => testCase.id === id)) : [];
    const fullCoverage = !requested || (selected.length === allTests.length && unknown.length === 0);
    const risks = permissionRisks(definition);
    const cases = [];
    const allRuns = [];
    const minQualityScore = Number(definition.acceptance?.minQualityScore ?? 0);
    for (const testCase of selected) {
      const expectFailure = testCase.expectFailure === true;
      const agentHeavy = testCase.agentHeavy === true || (definition.nodes ?? []).some((node) => node.type === "agent");
      const repeatRuns = expectFailure ? 1 : Number(testCase.repeatRuns ?? (agentHeavy ? 3 : 1));
      const minPassRate = Number(testCase.minPassRate ?? (agentHeavy ? 2 / 3 : 1));
      if (!Number.isSafeInteger(repeatRuns) || repeatRuns < 1 || repeatRuns > 10) throw new AppError("CHAIN_TEST_REPEAT_INVALID", `用例 ${testCase.id} repeatRuns 必须是 1–10`, { status: 400 });
      if (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1) throw new AppError("CHAIN_TEST_PASS_RATE_INVALID", `用例 ${testCase.id} minPassRate 必须在 0–1`, { status: 400 });
      const caseInput = input === undefined ? clone(testCase.input ?? {}) : testCase.input && typeof testCase.input === "object" && !Array.isArray(testCase.input)
        ? { ...clone(testCase.input), ...clone(input) } : clone(input);
      const runs = [];
      const caseStartedAt = Date.now();
      if (structure.passed && contracts.passed) {
        for (let index = 0; index < repeatRuns; index += 1) {
          let run;
          try {
            run = await this._runOnce(draft, testCase, caseInput, index);
          } catch (error) {
            run = {
              runId: error?.details?.runId ?? `test-${draft.id}-${testCase.id}-${index + 1}-${Date.now()}`,
              status: "failed",
              output: null,
              durationMs: Date.now() - caseStartedAt,
              cost: 0,
              usage: normalizeUsage({}),
              timedOut: error?.code === "CHAIN_TEST_RUN_TIMEOUT",
              cancelled: error?.details?.cancelled === true,
              error: { code: error?.code ?? "CHAIN_TEST_RUN_FAILED", message: String(error?.message ?? error) },
            };
          }
          const evaluation = expectFailure
            ? { passed: false, issues: [], output: run.output }
            : evaluateRun(run, testCase, this.ajv);
          if (expectFailure) {
            const observedFailure = run.status === "failed" || run.status === "cancelled" || Boolean(run.error);
            evaluation.passed = observedFailure;
            if (!observedFailure) evaluation.issues.push(issue("EXPECTED_FAILURE_NOT_OBSERVED", "用例预期失败，但运行成功了", run.runId));
          }
          if (run.timedOut === true) {
            evaluation.issues.push(issue("CHAIN_TEST_RUN_TIMEOUT", "运行等待超时，底层运行已请求取消", run.runId));
            evaluation.passed = false;
          }
          if (!expectFailure && minQualityScore > 0) {
            const score = run.output?.score ?? run.output?.qualityScore ?? run.output?.quality?.score ?? run.score;
            // 没有评分时按“未评估”处理，不把整条链路判死；只有拿到低分才阻断。
            if (typeof score === "number" && score < minQualityScore) {
              evaluation.issues.push(issue("QUALITY_MIN_SCORE", `质量分未达到链路阈值 ${minQualityScore}`));
              evaluation.passed = false;
            }
          }
          runs.push({ ...run, ...evaluation });
          for (const risk of run.permissionRisks ?? []) risks.push(typeof risk === "string" ? { severity: "medium", blocking: false, message: risk } : risk);
        }
      }
      const passedRuns = runs.filter((run) => run.passed).length;
      const passRate = runs.length ? passedRuns / runs.length : 0;
      const approval = testCase.requiresHumanReview ? humanApproval(draft, testCase) : null;
      const humanPassed = !testCase.requiresHumanReview || Boolean(approval?.approved);
      const passed = runs.length === repeatRuns && passRate >= minPassRate && humanPassed;
      const issues = runs.flatMap((run) => run.issues.map((item) => ({ ...item, runId: run.runId })));
      if (!structure.passed || !contracts.passed) issues.push(issue("REAL_RUN_SKIPPED", "结构或契约校验失败，未执行真实运行"));
      if (testCase.requiresHumanReview && !humanPassed) issues.push(issue("HUMAN_REVIEW_REQUIRED", `用例 ${testCase.id} 需要人工审批`));
      const averageCostUsd = runs.length ? runs.reduce((sum, run) => sum + run.cost, 0) / runs.length : 0;
      const worstDurationMs = runs.length ? Math.max(...runs.map((run) => run.durationMs)) : 0;
      const summary = {
        testCaseId: testCase.id,
        name: testCase.name ?? testCase.id,
        input: caseInput,
        expected: clone(testCase.expected),
        repeatRuns,
        minPassRate,
        agentHeavy,
        passed,
        passRate,
        passedRuns,
        runIds: runs.map((run) => run.runId),
        runs: runs.map((run) => ({
          runId: run.runId,
          status: run.status ?? null,
          passed: run.passed === true,
          costUsd: run.cost,
          durationMs: run.durationMs,
          timedOut: run.timedOut === true,
          cancelled: run.cancelled === true,
          issues: clone(run.issues ?? []),
          ...(run.output === undefined ? {} : { output: run.output }),
          ...(run.error ? { error: clone(run.error) } : {}),
        })),
        averageCost: averageCostUsd,
        averageCostUsd,
        worstDurationMs,
        humanApproved: humanPassed,
        issues,
        requiresHumanReview: testCase.requiresHumanReview === true,
        humanReview: testCase.requiresHumanReview ? { status: humanPassed ? "approved" : "pending", confirmedBy: approval?.confirmedBy } : undefined,
      };
      cases.push(summary);
      allRuns.push(...runs);
    }
    for (const id of unknown) {
      cases.push({
        testCaseId: id,
        name: id,
        passed: false,
        passRate: 0,
        passedRuns: 0,
        minPassRate: 1,
        repeatRuns: 0,
        runIds: [],
        runs: [],
        averageCost: 0,
        averageCostUsd: 0,
        worstDurationMs: 0,
        humanApproved: false,
        requiresHumanReview: false,
        issues: [issue("TEST_CASE_NOT_FOUND", `用例不存在或未启用: ${id}`)],
      });
    }
    const realRunPassed = structure.passed && contracts.passed && selected.length > 0 && unknown.length === 0
      && selected.every((testCase, index) => {
        const summary = cases[index];
        return summary.runIds.length === summary.repeatRuns && summary.passRate >= summary.minPassRate;
      });
    const standardPassed = selected.length > 0 && unknown.length === 0 && cases.every((testCase) => testCase.passed);
    const blockingRisk = risks.some((risk) => risk.blocking === true);
    const eligibleToFix = structure.passed && contracts.passed && realRunPassed && standardPassed && fullCoverage && !blockingRisk;
    const passedRunCount = allRuns.filter((run) => run.passed).length;
    const totalCost = allRuns.reduce((sum, run) => sum + run.cost, 0);
    const runIssues = allRuns.flatMap((run) => (run.issues ?? []).map((item) => ({ ...clone(item), runId: run.runId })));
    const missingCaseIssues = unknown.map((id) => issue("TEST_CASE_NOT_FOUND", `用例不存在或未启用: ${id}`));
    const skippedIssue = structure.passed && contracts.passed ? null : issue("REAL_RUN_SKIPPED", "结构或契约校验失败，未执行真实运行");
    const standardCaseIssues = [
      ...cases.filter((testCase) => !testCase.passed).map((testCase) => issue(
        "TEST_CASE_FAILED",
        `用例未通过: ${testCase.testCaseId}（通过率 ${Math.round((testCase.passRate ?? 0) * 100)}%）`,
        testCase.testCaseId,
      )),
      ...cases.flatMap((testCase) => (testCase.issues ?? [])
        .filter((item) => item.runId === undefined)
        .map((item) => ({ ...clone(item), testCaseId: testCase.testCaseId }))),
    ];
    const issues = [
      ...structure.issues,
      ...contracts.issues,
      ...cases.flatMap((testCase) => testCase.issues),
      ...(fullCoverage ? [] : [issue("TEST_COVERAGE_PARTIAL", "当前报告仅覆盖部分标准用例，不能用于固定")]),
      ...(blockingRisk ? [issue("PERMISSION_RISK_BLOCKING", "存在未解决的阻塞性权限风险")] : []),
    ];
    const report = {
      id: crypto.randomUUID(),
      draftId,
      chainId: draft.chainId,
      definitionHash: definitionHash(definition),
      createdAt: new Date().toISOString(),
      fullRegression,
      fullCoverage,
      selectedTestCaseIds: selected.map((testCase) => testCase.id),
      changedNodeIds: clone(draft.changedNodeIds ?? []),
      affectedNodeIds: clone(draft.changedNodeIds ?? []),
      structure,
      contracts,
      realRun: {
        passed: realRunPassed,
        totalRuns: allRuns.length,
        passedRuns: passedRunCount,
        passRate: allRuns.length ? passedRunCount / allRuns.length : 0,
        runs: allRuns,
      },
      standardCases: {
        passed: standardPassed,
        total: selected.length,
        passedCount: cases.filter((testCase) => testCase.passed).length,
        cases,
      },
      gates: {
        structure: { passed: structure.passed, issues: structure.issues },
        contracts: { passed: contracts.passed, issues: contracts.issues },
        realRun: {
          passed: realRunPassed,
          issues: [...(skippedIssue ? [skippedIssue] : []), ...missingCaseIssues, ...runIssues],
        },
        standardCases: { passed: standardPassed, issues: standardCaseIssues },
      },
      cases,
      passRate: allRuns.length ? passedRunCount / allRuns.length : 0,
      averageCostUsd: allRuns.length ? totalCost / allRuns.length : 0,
      worstDurationMs: allRuns.length ? Math.max(...allRuns.map((run) => run.durationMs)) : 0,
      usage: { totalCostUsd: totalCost, averageCostUsd: allRuns.length ? totalCost / allRuns.length : 0, totalDurationMs: allRuns.reduce((sum, run) => sum + run.durationMs, 0) },
      issues,
      permissionRisks: risks.map((risk) => risk.message ?? String(risk)),
      permissionRiskDetails: risks,
      eligibleToFix,
      eligibleToPin: eligibleToFix,
    };
    await this._saveReport(draft, report);
    return report;
  }

  async fixDraft(draftId, options = {}) {
    const { testCaseIds, fullRegression = false } = options;
    const draft = this._draft(draftId);
    if (!this.architect || typeof this.architect.repair !== "function") throw new AppError("CHAIN_ARCHITECT_REQUIRED", "fixDraft 需要 architect.repair", { status: 503 });
    this.architect.restoreRepairBudget?.(draft.architect);
    if (this.architect.canRepair?.() === false) {
      throw new AppError("ARCHITECT_REPAIR_STOPPED", `自动修复已停止: ${this.architect.repairBudget?.stopReason ?? "budget_exhausted"}`, { status: 429 });
    }
    const previous = this._latestReport(draft);
    const previousScore = typeof previous?.passRate === "number" ? previous.passRate : undefined;
    const failed = (previous?.standardCases?.cases ?? []).filter((testCase) => !testCase.passed).map((testCase) => testCase.testCaseId);
    const changed = new Set([...(previous?.changedNodeIds ?? []), ...(previous?.affectedNodeIds ?? [])]);
    const repair = await this.architect.repair({
      currentDefinition: clone(draft.definition),
      feedback: { report: previous, failedTestCaseIds: failed, requestedTestCaseIds: Array.isArray(testCaseIds) ? testCaseIds : [] },
      requirement: draft.requirement ?? "修复测试报告中未通过的链路用例",
      source: draft.source,
      maxNodes: draft.maxNodes,
    });
    const definition = repair?.definition ?? repair;
    if (!definition || !Array.isArray(definition.nodes)) throw new AppError("CHAIN_ARCHITECT_DEFINITION_INVALID", "架构师修复未返回有效定义", { status: 502 });
    for (const id of repair?.changedNodeIds ?? []) changed.add(id);
    for (const id of Array.isArray(definition.changedNodeIds) ? definition.changedNodeIds : []) changed.add(id);
    const pool = (Array.isArray(definition.tests) ? definition.tests : []).filter((testCase) => testCase.enabled !== false);
    const rerunnable = new Set(pool.map((testCase) => testCase.id));
    const affected = pool.filter((testCase) => {
      const nodes = testCase.nodeIds ?? testCase.nodes ?? [];
      return !nodes.length || nodes.some((id) => changed.has(id));
    }).map((testCase) => testCase.id);
    const rerunIds = Array.isArray(testCaseIds) && testCaseIds.length
      ? [...new Set(testCaseIds)]
      : fullRegression
        ? pool.map((testCase) => testCase.id)
        : [...new Set([...failed.filter((id) => rerunnable.has(id)), ...affected])];
    const architectBudget = this.architect.repairBudget ? clone(this.architect.repairBudget) : null;
    if (typeof this.store.clearTestReports === "function") await this.store.clearTestReports(draftId);
    const saved = await this._persistDraft(draft, {
      definition,
      testReports: [],
      changedNodeIds: repair?.changedNodeIds ?? [...changed],
      ...(architectBudget ? { architect: architectBudget } : {}),
      updatedAt: new Date().toISOString(),
    });
    const report = await this.runTests(draftId, rerunIds.length ? { testCaseIds: rerunIds, fullRegression } : { fullRegression });
    if (typeof this.architect.recordRepairOutcome === "function" && typeof report?.passRate === "number") {
      this.architect.recordRepairOutcome({
        score: report.passRate,
        improved: typeof previousScore === "number" ? report.passRate > previousScore : undefined,
      });
    }
    const finalBudget = this.architect.snapshotRepairBudget?.() ?? this.architect.repairBudget ?? architectBudget;
    const finalDraft = finalBudget ? await this._persistDraft(draft, { architect: clone(finalBudget) }) : saved;
    return {
      draft: finalDraft ?? saved ?? this._draft(draftId),
      repair,
      report,
      rerunTestCaseIds: report?.selectedTestCaseIds ?? rerunIds,
      architect: finalBudget,
    };
  }

  _pinnedDependencies(definition) {
    const models = new Set();
    const skills = new Set();
    const scripts = new Map();
    const tools = new Set();
    for (const node of definition.nodes ?? []) {
      const config = node.config ?? {};
      const model = config.model ?? node.model;
      if (model !== undefined) models.add(typeof model === "string" ? model : JSON.stringify(model));
      for (const item of config.skills ?? []) {
        const reference = typeof item === "string" ? { id: item } : item;
        if (reference?.id) skills.add(`${reference.id}@${reference.version ?? "current"}`);
      }
      if (node.type === "script" && typeof (config.code ?? config.script) === "string") {
        scripts.set(node.id, crypto.createHash("sha256").update(config.code ?? config.script).digest("hex"));
      }
      if (node.type === "tool") tools.add(config.tool ?? config.name ?? node.id);
    }
    return {
      modelVersions: [...models],
      skillVersions: [...skills],
      scriptVersions: Object.fromEntries(scripts),
      toolVersions: [...tools],
      executorVersions: { ...EXECUTOR_VERSIONS },
    };
  }

  async confirmFix(draftId, options = {}) {
    const { confirmedBy } = options;
    if (typeof confirmedBy !== "string" || !confirmedBy.trim()) throw new AppError("CHAIN_CONFIRMATION_REQUIRED", "固定链路需要明确 confirmedBy", { status: 400 });
    const draft = this._draft(draftId);
    const report = this._latestReport(draft);
    if (!report) throw new AppError("CHAIN_TEST_REPORT_REQUIRED", "固定链路前必须完成测试", { status: 409 });
    if (report.definitionHash !== definitionHash(draft.definition)) throw new AppError("CHAIN_TEST_REPORT_STALE", "测试报告与当前定义不一致", { status: 409 });
    if (report.eligibleToFix !== true || report.eligibleToPin !== true || !report.fullCoverage
      || !report.structure?.passed || !report.contracts?.passed || !report.realRun?.passed || !report.standardCases?.passed
      || (report.standardCases.cases ?? []).some((testCase) => testCase.requiresHumanReview && testCase.humanReview?.status !== "approved")) {
      throw new AppError("CHAIN_NOT_ELIGIBLE_TO_FIX", "完整测试报告尚未满足固定条件", { status: 409 });
    }
    if (typeof this.store.createVersion !== "function") throw new AppError("CHAIN_VERSION_STORE_REQUIRED", "Store 不支持创建版本", { status: 500 });
    const actor = confirmedBy.trim();
    const pinnedDependencies = this._pinnedDependencies(draft.definition);
    const version = await this.store.createVersion({
      chainId: draft.chainId,
      draftId: draft.id,
      definition: clone(draft.definition),
      pinnedDependencies,
      validationReport: clone(report),
      fixedBy: actor,
      fixedAt: new Date().toISOString(),
      parentVersionId: draft.parentVersionId,
      sourceDraftId: draft.id,
    });
    const versionId = version?.id ?? version?.versionId ?? (typeof version === "string" ? version : undefined);
    if (!versionId) throw new AppError("CHAIN_VERSION_INVALID", "Store 未返回版本 id", { status: 502 });
    if (typeof this.store.pinDependencies === "function") await this.store.pinDependencies(versionId, pinnedDependencies);
    const updateAsset = this.store.updateAsset ?? this.store.updateChainAsset;
    if (typeof updateAsset === "function") {
      await updateAsset.call(this.store, draft.chainId, { defaultVersionId: versionId, currentDraftId: null });
    } else if (typeof this.store.setDefaultVersion === "function") {
      await this.store.setDefaultVersion(draft.chainId, versionId);
    } else {
      throw new AppError("CHAIN_ASSET_STORE_REQUIRED", "Store 不支持更新链路资产", { status: 500 });
    }
    const audit = this.store.writeAudit ?? this.store.appendAudit;
    if (typeof audit === "function") {
      await audit.call(this.store, {
        action: "chain.confirm_fix",
        actor,
        confirmedBy: actor,
        chainId: draft.chainId,
        draftId,
        versionId,
        reportId: report.id,
        createdAt: new Date().toISOString(),
      });
    } else if (typeof this.store.audit === "function") {
      const entries = await this.store.audit({ chainId: draft.chainId, action: "version.fixed", targetId: versionId, actor });
      if (!Array.isArray(entries) || !entries.length) throw new AppError("CHAIN_AUDIT_STORE_REQUIRED", "版本固定未写入 audit", { status: 500 });
    } else {
      throw new AppError("CHAIN_AUDIT_STORE_REQUIRED", "Store 不支持写入 audit", { status: 500 });
    }
    return { version, versionId, pinnedDependencies, report };
  }
}

module.exports = { TestService, evaluateRun, subsetMatches, validateContracts, validateStructure };
