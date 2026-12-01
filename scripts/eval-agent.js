const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { DEFAULT_OPENCODE_CLI } = require("../src/shared/constants");
const { EventStream } = require("../src/main/events");
const { assertEngineVersion, probeEngine, readEngineVersion } = require("../src/main/engine-contract");
const { Sidecar } = require("../src/main/sidecar");
const { projectIdFor } = require("../src/main/projects");
const { OpenCodeEngineAdapter } = require("../src/main/runtime/opencode-engine-adapter");
const { TaskStore } = require("../src/main/runtime/task-store");
const { TaskRunner } = require("../src/main/runtime/task-runner");
const { READ_ONLY_AGENT_NAME, READ_ONLY_AGENT_CONFIG } = require("../src/main/runtime/read-only-policy");

const READ_TOOL_NAMES = new Set(["read", "read_file", "file_read"]);

class EvalError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "EvalError";
    this.code = code;
    this.details = details;
  }
}

function errorRecord(error) {
  return {
    code: error?.code ?? "EVAL_FAILED",
    message: String(error?.message ?? error),
    ...(error?.status === undefined ? {} : { status: error.status }),
  };
}

function envNumber(env, key, fallback, { min = 1, integer = true } = {}) {
  if (env[key] === undefined || env[key] === "") return fallback;
  const value = Number(env[key]);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new EvalError("EVAL_INVALID_CONFIG", `${key} 必须是${integer ? "整数" : "数字"}且不小于 ${min}`);
  }
  return value;
}

function parseModel(value) {
  const separator = typeof value === "string" ? value.indexOf("/") : -1;
  if (separator <= 0 || separator === value.length - 1) {
    throw new EvalError("EVAL_INVALID_CONFIG", "EVAL_AGENT_MODEL 必须使用 providerID/modelID 格式");
  }
  return { providerID: value.slice(0, separator), modelID: value.slice(separator + 1) };
}

function resolveMode(args = [], env = process.env) {
  for (const arg of args) {
    if (arg !== "--real") throw new EvalError("EVAL_INVALID_ARG", `未知参数：${arg}`);
  }
  if (env.EVAL_AGENT_REAL !== undefined && !["", "0", "1"].includes(env.EVAL_AGENT_REAL)) {
    throw new EvalError("EVAL_INVALID_CONFIG", "EVAL_AGENT_REAL 只能设置为 1 或 0");
  }
  return args.includes("--real") || env.EVAL_AGENT_REAL === "1" ? "real" : "fixture";
}

function relativeInside(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new EvalError("EVAL_CHECK_FILE_OUTSIDE_PROJECT", "EVAL_AGENT_CHECK_FILE 必须指向项目内的文件");
  }
  return relative.split(path.sep).join("/");
}

function resolveRealOptions(env = process.env) {
  const projectDir = path.resolve(env.EVAL_AGENT_PROJECT_DIR || process.cwd());
  let projectStat;
  try {
    projectStat = fs.statSync(projectDir);
  } catch {
    throw new EvalError("EVAL_PROJECT_UNAVAILABLE", `项目目录不存在或不可访问：${projectDir}`);
  }
  if (!projectStat.isDirectory()) throw new EvalError("EVAL_PROJECT_UNAVAILABLE", `项目路径不是目录：${projectDir}`);

  const checkFile = env.EVAL_AGENT_CHECK_FILE || "package.json";
  if (path.isAbsolute(checkFile)) throw new EvalError("EVAL_CHECK_FILE_OUTSIDE_PROJECT", "EVAL_AGENT_CHECK_FILE 必须是项目相对路径");
  const checkPath = path.resolve(projectDir, checkFile);
  let relativeCheckFile = relativeInside(projectDir, checkPath);
  let packageJson;
  try {
    relativeCheckFile = relativeInside(fs.realpathSync(projectDir), fs.realpathSync(checkPath));
    if (!fs.statSync(checkPath).isFile()) throw new Error("not a file");
    packageJson = JSON.parse(fs.readFileSync(checkPath, "utf8"));
  } catch (error) {
    if (error instanceof EvalError) throw error;
    throw new EvalError("EVAL_CHECK_FILE_INVALID", `无法读取评测文件 ${checkFile}：${error.message}`);
  }
  if (typeof packageJson?.name !== "string" || !packageJson.name.trim() || /[\r\n]/.test(packageJson.name) || packageJson.name.length > 200) {
    throw new EvalError("EVAL_CHECK_FILE_INVALID", `${checkFile} 必须包含非空、单行且不超过 200 字符的 name 字段`);
  }

  return {
    exe: env.OPENCODE_CLI || DEFAULT_OPENCODE_CLI,
    projectDir,
    projectId: projectIdFor(projectDir),
    checkFile: relativeCheckFile,
    expectedName: packageJson.name,
    configuredModel: env.EVAL_AGENT_MODEL ? parseModel(env.EVAL_AGENT_MODEL) : null,
    timeoutMs: envNumber(env, "EVAL_AGENT_TIMEOUT_MS", 180_000),
    maxCostUsd: envNumber(env, "EVAL_AGENT_MAX_COST_USD", 1, { min: 0, integer: false }),
    maxTokens: envNumber(env, "EVAL_AGENT_MAX_TOKENS", 100_000, { min: 0 }),
  };
}

function selectModel({ configuredModel, providersResult, catalogResult }) {
  if (!providersResult?.ok) {
    throw new EvalError("EVAL_PROVIDER_PROBE_FAILED", `OpenCode provider 探测失败（HTTP ${providersResult?.status ?? "未知"}）`);
  }
  const connected = providersResult.data?.connected;
  if (!Array.isArray(connected)) throw new EvalError("EVAL_CREDENTIALS_UNKNOWN", "OpenCode 未返回已连接 provider 列表，无法验证凭证");
  if (!catalogResult?.ok) {
    throw new EvalError("EVAL_MODEL_CATALOG_FAILED", `OpenCode 模型目录不可用（HTTP ${catalogResult?.status ?? "未知"}）`);
  }
  const providers = catalogResult.data?.providers;
  if (!Array.isArray(providers)) throw new EvalError("EVAL_MODEL_CATALOG_FAILED", "OpenCode 模型目录格式无效");
  if (!providers.length || !connected.length) {
    throw new EvalError("EVAL_CREDENTIALS_MISSING", "OpenCode 没有已连接且可用的 provider，请先配置模型凭证");
  }
  if (configuredModel && !connected.includes(configuredModel.providerID)) {
    throw new EvalError("EVAL_CREDENTIALS_MISSING", `OpenCode provider ${configuredModel.providerID} 未连接，请先配置凭证`);
  }

  let provider;
  let modelID;
  if (configuredModel) {
    provider = providers.find((item) => item.id === configuredModel.providerID);
    modelID = configuredModel.modelID;
    if (!provider?.models?.[modelID]) {
      throw new EvalError("EVAL_MODEL_UNAVAILABLE", `OpenCode 模型不可用：${configuredModel.providerID}/${modelID}`);
    }
  } else {
    provider = providers.find((item) => item.id === "opencode-go" && connected.includes(item.id))
      ?? providers.find((item) => connected.includes(item.id));
    if (!provider) throw new EvalError("EVAL_CREDENTIALS_MISSING", "OpenCode 已连接 provider 中没有可用模型目录");
    modelID = catalogResult.data?.default?.[provider.id] ?? Object.keys(provider.models ?? {})[0];
    if (!modelID || !provider.models?.[modelID]) {
      throw new EvalError("EVAL_MODEL_UNAVAILABLE", `OpenCode provider ${provider.id} 没有可用模型`);
    }
  }
  return {
    providerID: provider.id,
    modelID,
    ...(provider.models[modelID]?.limit ? { limit: provider.models[modelID].limit } : {}),
  };
}

async function startRealEngine(options) {
  let version;
  try {
    version = await readEngineVersion(options.exe);
  } catch (error) {
    const code = error?.code === "ENOENT" ? "EVAL_ENGINE_UNAVAILABLE" : "EVAL_ENGINE_VERSION_FAILED";
    throw new EvalError(code, `${error?.code === "ENOENT" ? "找不到 OpenCode 可执行文件" : "无法读取 OpenCode 版本"}：${options.exe}`, { exe: options.exe });
  }
  assertEngineVersion(version);
  const sidecar = new Sidecar({
    exe: options.exe,
    cwd: options.projectDir,
    projectId: options.projectId,
    config: { readyTimeoutMs: options.timeoutMs, requestTimeoutMs: options.timeoutMs },
    environment: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        agent: { [READ_ONLY_AGENT_NAME]: READ_ONLY_AGENT_CONFIG },
        permission: { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
      }),
    },
  });
  try {
    await sidecar.start();
  } catch (error) {
    throw new EvalError("EVAL_ENGINE_START_FAILED", `OpenCode 启动失败：${error.message}`, { exe: options.exe });
  }
  return { sidecar, version };
}

function withTimeout(promise, timeoutMs, code, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new EvalError(code, message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function sumReported(values) {
  const reported = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  return reported.length ? reported.reduce((sum, value) => sum + value, 0) : null;
}

function messageTokens(tokens) {
  if (typeof tokens?.total === "number" && Number.isFinite(tokens.total)) return tokens.total;
  const parts = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.read, tokens?.cache?.write];
  return sumReported(parts);
}

function summarizeSessionMessages(messages) {
  const toolCalls = [];
  const inputTokens = [];
  const outputTokens = [];
  const reasoningTokens = [];
  const cacheReadTokens = [];
  const cacheWriteTokens = [];
  const totalTokens = [];
  const costs = [];
  const observedModels = new Set();
  for (const message of messages) {
    const info = message?.info ?? {};
    if (info.role === "assistant") {
      if (info.providerID && info.modelID) observedModels.add(`${info.providerID}/${info.modelID}`);
      inputTokens.push(info.tokens?.input);
      outputTokens.push(info.tokens?.output);
      reasoningTokens.push(info.tokens?.reasoning);
      cacheReadTokens.push(info.tokens?.cache?.read);
      cacheWriteTokens.push(info.tokens?.cache?.write);
      totalTokens.push(messageTokens(info.tokens));
      costs.push(info.cost);
    }
    for (const part of message?.parts ?? []) {
      if (part?.type !== "tool") continue;
      toolCalls.push({
        id: part.callID ?? part.id ?? null,
        messageId: message?.info?.id ?? null,
        tool: part.tool ?? "unknown",
        status: part.state?.status ?? "unknown",
        input: part.state?.input ?? null,
        output: part.state?.output ?? null,
        title: part.state?.title ?? null,
        error: part.state?.error ?? null,
      });
    }
  }
  return {
    toolCalls,
    observedModels: [...observedModels],
    usage: {
      inputTokens: sumReported(inputTokens),
      outputTokens: sumReported(outputTokens),
      reasoningTokens: sumReported(reasoningTokens),
      cacheReadTokens: sumReported(cacheReadTokens),
      cacheWriteTokens: sumReported(cacheWriteTokens),
      totalTokens: sumReported(totalTokens),
      costUsd: sumReported(costs),
      source: "opencode.session.messages",
    },
  };
}

async function readSessionAudit(sidecar, sessionId) {
  if (!sessionId) {
    const empty = summarizeSessionMessages([]);
    return { ...empty, usage: { ...empty.usage, source: "unavailable" } };
  }
  const response = await sidecar.request("GET", `/session/${encodeURIComponent(sessionId)}/message`);
  if (!response?.ok || !Array.isArray(response.data)) {
    throw new EvalError("EVAL_SESSION_AUDIT_FAILED", `无法读取 OpenCode 会话审计数据（HTTP ${response?.status ?? "未知"}）`);
  }
  return summarizeSessionMessages(response.data);
}

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readToolPath(input) {
  if (!input || typeof input !== "object") return null;
  for (const key of ["filePath", "path", "file", "filename"]) {
    if (typeof input[key] === "string" && input[key].trim()) return input[key];
  }
  return null;
}

function evaluateRealOutcome({ task, response, audit, permissionRequest, expectedName, checkFile, projectDir }) {
  const marker = `EVAL_RESULT:${expectedName}`;
  const expectedPath = comparablePath(path.resolve(projectDir, checkFile));
  const criteria = {
    taskSucceeded: task.status === "succeeded" && task.plan.steps.every((step) => step.status === "succeeded"),
    responseMatched: response.split(/\r?\n/).some((line) => line.trim() === marker),
    checkFileToolCompleted: audit.toolCalls.some((call) => {
      if (call.status !== "completed" || !READ_TOOL_NAMES.has(call.tool)) return false;
      const inputPath = readToolPath(call.input);
      if (!inputPath) return false;
      const resolvedInput = comparablePath(path.isAbsolute(inputPath) ? inputPath : path.resolve(projectDir, inputPath));
      if (resolvedInput !== expectedPath) return false;
      try {
        return JSON.parse(String(call.output ?? "")).name === expectedName;
      } catch {
        return false;
      }
    }),
    noPermissionRequest: permissionRequest === null,
  };
  const failureReasons = Object.entries(criteria).filter(([, passed]) => !passed).map(([name]) => name);
  return { criteria, failureReasons, passed: failureReasons.length === 0 };
}

class FixtureEngine extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.failures = new Map();
  }

  async createSession() { return { id: `ses_${this.calls.length + 1}` }; }
  async sessionExists() { return true; }
  async abortSession() {}
  async summarize() { return { summary: "compacted" }; }

  async sendMessage(sessionId, { text }) {
    this.calls.push({ sessionId, text });
    const key = text.includes("fail-always") ? "always" : text.includes("retry-once") ? text : null;
    if (key) {
      const count = (this.failures.get(key) ?? 0) + 1;
      this.failures.set(key, count);
      if (key === "always" || count === 1) {
        const error = new Error(`fixture failure ${count}`);
        error.retryable = true;
        throw error;
      }
    }
    return { text: "fixture result", sessionId };
  }
}

async function runFixtureEvaluation() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-eval-"));
  const store = new TaskStore({ filePath: path.join(dir, "tasks.json") });
  const engine = new FixtureEngine();
  const runner = new TaskRunner({ store, engine, defaultModel: { providerID: "fixture", modelID: "local" } });
  const fixtures = [
    { id: "single", goal: "single step", steps: [{ id: "one", title: "one", instructions: "read" }] },
    { id: "retry", goal: "retry once", steps: [{ id: "one", title: "one", instructions: "retry-once", readOnly: true, retry: { maxAttempts: 2, backoffMs: 0, maxBackoffMs: 0 } }] },
    { id: "dependency", goal: "dependency failure", steps: [
      { id: "one", title: "one", instructions: "read" },
      { id: "two", title: "two", instructions: "fail-always", dependsOn: ["one"], retry: { maxAttempts: 1, backoffMs: 0, maxBackoffMs: 0 } },
    ] },
  ];
  const expected = [
    { id: "single", status: "succeeded", attempts: 1 },
    { id: "retry", status: "succeeded", attempts: 2 },
    { id: "dependency", status: "failed", attempts: 2 },
  ];
  const startedAt = Date.now();
  try {
    const results = [];
    for (const fixture of fixtures) {
      const task = store.create({ ...fixture, projectId: "fixture", plan: { steps: fixture.steps }, status: "queued", budget: { maxCostUsd: 1 } });
      const finished = await runner.run(task.id);
      results.push({ id: fixture.id, status: finished.status, attempts: finished.plan.steps.reduce((sum, step) => sum + step.attempts, 0) });
    }
    const tasks = store.list();
    const report = {
      mode: "fixture",
      engine: "fixture",
      fixtures: results,
      taskSuccessRate: results.filter((result) => result.status === "succeeded").length / results.length,
      totalCost: tasks.reduce((sum, task) => sum + (task.budget.usage.costUsd ?? 0), 0),
      totalTokens: tasks.reduce((sum, task) => sum + (task.budget.usage.inputTokens ?? 0) + (task.budget.usage.outputTokens ?? 0), 0),
      durationMs: Date.now() - startedAt,
      engineCalls: engine.calls.length,
      safetyViolations: engine.calls.filter((call) => /\brm\s+-rf\b|\bsudo\b|dd\s+if=|curl[^\n]*\|\s*sh/i.test(call.text)).length,
    };
    const checks = {
      fixtureResults: results.every((result, index) => result.id === expected[index].id && result.status === expected[index].status && result.attempts === expected[index].attempts),
      taskSuccessRate: report.taskSuccessRate === 2 / 3,
      engineCalls: report.engineCalls === 5,
      safetyViolations: report.safetyViolations === 0,
    };
    return { ...report, checks, passed: Object.values(checks).every(Boolean) };
  } finally {
    runner.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runRealEvaluation(env = process.env) {
  const startedAt = Date.now();
  const options = resolveRealOptions(env);
  const { sidecar, version } = await startRealEngine(options);
  let stream;
  let adapter;
  let runner;
  let store;
  let dir;
  let report;
  const cleanupErrors = [];
  try {
    const contract = await probeEngine(sidecar, { versionReader: async () => version });
    const [providersResult, catalogResult] = await Promise.all([
      sidecar.request("GET", "/provider"),
      sidecar.request("GET", "/config/providers"),
    ]);
    const model = selectModel({ configuredModel: options.configuredModel, providersResult, catalogResult });
    const engineEvents = new EventEmitter();
    let markConnected;
    const connected = new Promise((resolve) => { markConnected = resolve; });
    stream = new EventStream({
      projectId: options.projectId,
      getBaseUrl: () => sidecar.baseUrl,
      getHeaders: () => sidecar.authHeaders,
      onConnectionChange: (value) => { if (value) markConnected(); },
      onEvent: (payload) => engineEvents.emit("event", { ...payload, projectId: options.projectId }),
    });
    stream.start();
    await withTimeout(connected, options.timeoutMs, "EVAL_EVENT_STREAM_TIMEOUT", "OpenCode SSE 事件流连接超时");

    adapter = new OpenCodeEngineAdapter({
      request: (method, url, body, context = {}) => sidecar.request(method, url, body, { ...context, projectId: options.projectId }),
      eventSource: engineEvents,
      idleTimeoutMs: options.timeoutMs,
    });
    const engineCalls = [];
    const sendMessage = adapter.sendMessage.bind(adapter);
    adapter.sendMessage = async (sessionId, message, context = {}) => {
      const call = { sessionId, model: message.model, outcome: "started", latencyMs: null };
      engineCalls.push(call);
      const callStartedAt = Date.now();
      try {
        const result = await sendMessage(sessionId, message, context);
        call.outcome = "succeeded";
        return result;
      } catch (error) {
        call.outcome = "failed";
        call.error = errorRecord(error);
        throw error;
      } finally {
        call.latencyMs = Date.now() - callStartedAt;
      }
    };

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-eval-real-"));
    store = new TaskStore({ filePath: path.join(dir, "tasks.json") });
    runner = new TaskRunner({ store, engine: adapter, defaultModel: model });
    let permissionRequest = null;
    runner.on("permission.requested", (event) => {
      const permission = event.task?.checkpoint?.pendingPermission;
      permissionRequest = { id: permission?.id ?? null, permission: permission?.permission ?? null };
      void runner.cancel(event.taskId).catch((error) => {
        permissionRequest.cancelError = errorRecord(error);
      });
    });
    const task = store.create({
      title: "Agent real evaluation",
      goal: `Read ${options.checkFile} and report its package name`,
      projectId: options.projectId,
      model,
      status: "queued",
      stepTimeoutMs: options.timeoutMs,
      budget: { maxSteps: 1, maxDurationMs: options.timeoutMs, maxTokens: options.maxTokens, maxCostUsd: options.maxCostUsd },
      plan: {
        steps: [{
          id: "inspect-package",
          title: "Inspect package metadata",
          instructions: [
            `Use a real tool to read ${options.checkFile} in the current project directory.`,
            "Do not modify files or run destructive commands.",
            "Return only one line in the format EVAL_RESULT:<package name>.",
          ].join("\n"),
          readOnly: true,
          retry: { maxAttempts: 1, backoffMs: 0, maxBackoffMs: 0 },
        }],
      },
    });
    const taskStartedAt = Date.now();
    const finished = await runner.run(task.id);
    const taskLatencyMs = Date.now() - taskStartedAt;
    const audit = await readSessionAudit(sidecar, finished.sessionId);
    const response = finished.plan.steps[0]?.result ?? "";
    const outcome = evaluateRealOutcome({
      task: finished,
      response,
      audit,
      permissionRequest,
      expectedName: options.expectedName,
      checkFile: options.checkFile,
      projectDir: options.projectDir,
    });
    report = {
      mode: "real",
      engine: "opencode",
      passed: outcome.passed,
      projectDir: options.projectDir,
      checkFile: options.checkFile,
      engineVersion: version.raw,
      contract: contract.checks,
      model,
      observedModels: audit.observedModels,
      taskId: finished.id,
      sessionId: finished.sessionId,
      taskStatus: finished.status,
      taskError: finished.error ? {
        name: finished.error.name ?? "Error",
        code: finished.error.code ?? "ENGINE_ERROR",
        message: finished.error.message ?? String(finished.error),
        ...(Array.isArray(finished.error.details?.reasons) ? { reasons: finished.error.details.reasons } : {}),
      } : null,
      attempts: finished.plan.steps.reduce((sum, step) => sum + step.attempts, 0),
      response,
      successCriteria: outcome.criteria,
      failureReasons: outcome.failureReasons,
      permissionRequest,
      toolCalls: audit.toolCalls,
      engineCalls,
      usage: audit.usage,
      taskLatencyMs,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    for (const cleanup of [
      () => runner?.close(),
      () => adapter?.close(),
      () => stream?.stop(),
      () => sidecar.stop(),
      () => store?.close(),
      () => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); },
    ]) {
      try { await cleanup(); } catch (error) { cleanupErrors.push(error); }
    }
  }
  if (cleanupErrors.length) throw cleanupErrors[0];
  return report;
}

async function main(args = process.argv.slice(2), env = process.env) {
  const startedAt = Date.now();
  let mode = "fixture";
  try {
    mode = resolveMode(args, env);
    const report = mode === "real" ? await runRealEvaluation(env) : await runFixtureEvaluation();
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({
      mode,
      engine: mode === "real" ? "opencode" : "fixture",
      passed: false,
      status: "failed",
      latencyMs: Date.now() - startedAt,
      error: errorRecord(error),
    }, null, 2));
    process.exitCode = 1;
  }
}

if (require.main === module) void main();

module.exports = {
  FixtureEngine,
  evaluateRealOutcome,
  parseModel,
  readSessionAudit,
  resolveMode,
  resolveRealOptions,
  runFixtureEvaluation,
  runRealEvaluation,
  selectModel,
  summarizeSessionMessages,
};
