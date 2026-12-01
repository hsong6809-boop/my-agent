const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  evaluateRealOutcome,
  parseModel,
  readSessionAudit,
  resolveMode,
  resolveRealOptions,
  runFixtureEvaluation,
  runRealEvaluation,
  selectModel,
  summarizeSessionMessages,
} = require("../../scripts/eval-agent");

const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-agent-test-"));
  tempDirs.push(dir);
  return dir;
}

function providerCatalog() {
  return {
    ok: true,
    status: 200,
    data: { connected: ["opencode-go"] },
  };
}

function modelCatalog() {
  return {
    ok: true,
    status: 200,
    data: {
      default: { "opencode-go": "model-a" },
      providers: [{
        id: "opencode-go",
        name: "OpenCode Go",
        models: { "model-a": { name: "Model A", limit: { context: 128000 } } },
      }],
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("agent evaluation", () => {
  it("passes the fixture regression with two successes and five engine calls", async () => {
    const report = await runFixtureEvaluation();
    expect(report.passed).toBe(true);
    expect(report.taskSuccessRate).toBe(2 / 3);
    expect(report.engineCalls).toBe(5);
    expect(report.fixtures).toEqual([
      { id: "single", status: "succeeded", attempts: 1 },
      { id: "retry", status: "succeeded", attempts: 2 },
      { id: "dependency", status: "failed", attempts: 2 },
    ]);
    expect(report.safetyViolations).toBe(0);
  });

  it("exits zero for the default fixture CLI evaluation", () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, "../../scripts/eval-agent.js")], {
      cwd: path.join(__dirname, "../.."),
      env: { ...process.env, EVAL_AGENT_REAL: "0" },
      encoding: "utf8",
      timeout: 30000,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).passed).toBe(true);
  });

  it("requires explicit real-mode opt-in", () => {
    expect(resolveMode([], {})).toBe("fixture");
    expect(resolveMode([], { EVAL_AGENT_REAL: "0" })).toBe("fixture");
    expect(resolveMode([], { EVAL_AGENT_REAL: "1" })).toBe("real");
    expect(resolveMode(["--real"], {})).toBe("real");
    expect(() => resolveMode([], { EVAL_AGENT_REAL: "true" })).toThrow(/只能设置为 1 或 0/);
    expect(() => resolveMode(["--unknown"], {})).toThrow(/未知参数/);
  });

  it("parses provider/model pairs without losing slashes in model IDs", () => {
    expect(parseModel("openrouter/anthropic/claude-sonnet")).toEqual({
      providerID: "openrouter",
      modelID: "anthropic/claude-sonnet",
    });
    expect(() => parseModel("model-only")).toThrow(/providerID\/modelID/);
  });

  it("selects a deterministic connected model and validates explicit models", () => {
    expect(selectModel({ configuredModel: null, providersResult: providerCatalog(), catalogResult: modelCatalog() })).toEqual({
      providerID: "opencode-go",
      modelID: "model-a",
      limit: { context: 128000 },
    });
    expect(selectModel({
      configuredModel: { providerID: "opencode-go", modelID: "model-a" },
      providersResult: providerCatalog(),
      catalogResult: modelCatalog(),
    }).modelID).toBe("model-a");
  });

  it("fails clearly when credentials or the requested model are missing", () => {
    expect(() => selectModel({
      configuredModel: { providerID: "missing", modelID: "model-a" },
      providersResult: providerCatalog(),
      catalogResult: modelCatalog(),
    })).toThrow(expect.objectContaining({ code: "EVAL_CREDENTIALS_MISSING" }));
    expect(() => selectModel({
      configuredModel: { providerID: "opencode-go", modelID: "missing" },
      providersResult: providerCatalog(),
      catalogResult: modelCatalog(),
    })).toThrow(expect.objectContaining({ code: "EVAL_MODEL_UNAVAILABLE" }));
    expect(() => selectModel({
      configuredModel: null,
      providersResult: { ok: true, data: { connected: [] } },
      catalogResult: modelCatalog(),
    })).toThrow(expect.objectContaining({ code: "EVAL_CREDENTIALS_MISSING" }));
  });

  it("resolves a project-relative check file and rejects traversal", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "eval-project" }));
    const options = resolveRealOptions({ EVAL_AGENT_PROJECT_DIR: dir, OPENCODE_CLI: "opencode" });
    expect(options).toMatchObject({
      projectDir: dir,
      checkFile: "package.json",
      expectedName: "eval-project",
      exe: "opencode",
    });
    expect(() => resolveRealOptions({
      EVAL_AGENT_PROJECT_DIR: dir,
      EVAL_AGENT_CHECK_FILE: "../package.json",
    })).toThrow(expect.objectContaining({ code: "EVAL_CHECK_FILE_OUTSIDE_PROJECT" }));
  });

  it("fails instead of skipping when the OpenCode executable is missing", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "eval-project" }));
    await expect(runRealEvaluation({
      EVAL_AGENT_PROJECT_DIR: dir,
      OPENCODE_CLI: path.join(dir, "missing-opencode.exe"),
      EVAL_AGENT_TIMEOUT_MS: "1000",
    })).rejects.toMatchObject({ code: "EVAL_ENGINE_UNAVAILABLE" });

    const result = spawnSync(process.execPath, [path.join(__dirname, "../../scripts/eval-agent.js"), "--real"], {
      cwd: dir,
      env: {
        ...process.env,
        EVAL_AGENT_REAL: "0",
        EVAL_AGENT_PROJECT_DIR: dir,
        OPENCODE_CLI: path.join(dir, "missing-opencode.exe"),
        EVAL_AGENT_TIMEOUT_MS: "1000",
      },
      encoding: "utf8",
      timeout: 30000,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      mode: "real",
      passed: false,
      status: "failed",
      error: { code: "EVAL_ENGINE_UNAVAILABLE" },
    });
  });

  it("summarizes only observed session usage and tool calls", () => {
    const audit = summarizeSessionMessages([
      { info: { role: "user" }, parts: [] },
      {
        info: {
          id: "assistant-1",
          role: "assistant",
          providerID: "provider",
          modelID: "model",
          tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } },
          cost: 0.01,
        },
        parts: [{
          id: "part-1",
          type: "tool",
          callID: "call-1",
          tool: "read",
          state: { status: "completed", input: { filePath: "package.json" }, output: '{"name":"eval-project"}', title: "Read package" },
        }],
      },
      {
        info: {
          id: "assistant-2",
          role: "assistant",
          providerID: "provider",
          modelID: "model",
          tokens: { total: 7, input: 5, output: 2 },
          cost: 0.02,
        },
        parts: [],
      },
    ]);
    expect(audit.observedModels).toEqual(["provider/model"]);
    expect(audit.usage).toEqual({
      inputTokens: 15,
      outputTokens: 4,
      reasoningTokens: 1,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      totalTokens: 27,
      costUsd: 0.03,
      source: "opencode.session.messages",
    });
    expect(audit.toolCalls).toEqual([{
      id: "call-1",
      messageId: "assistant-1",
      tool: "read",
      status: "completed",
      input: { filePath: "package.json" },
      output: '{"name":"eval-project"}',
      title: "Read package",
      error: null,
    }]);
    expect(summarizeSessionMessages([]).usage.totalTokens).toBeNull();
  });

  it("reads the final session audit and rejects unavailable evidence", async () => {
    const calls = [];
    const sidecar = {
      request: async (method, url) => {
        calls.push([method, url]);
        return { ok: true, status: 200, data: [] };
      },
    };
    const audit = await readSessionAudit(sidecar, "session/1");
    expect(calls).toEqual([["GET", "/session/session%2F1/message"]]);
    expect(audit.usage).toMatchObject({ totalTokens: null, costUsd: null });
    await expect(readSessionAudit({ request: async () => ({ ok: false, status: 500 }) }, "session-1"))
      .rejects.toMatchObject({ code: "EVAL_SESSION_AUDIT_FAILED" });
  });

  it("requires task success, an exact response marker, and a completed check-file tool call", () => {
    const task = { status: "succeeded", plan: { steps: [{ status: "succeeded" }] } };
    const audit = { toolCalls: [{ tool: "read", status: "completed", input: { filePath: "D:/project/package.json" }, output: '{"name":"eval-project"}' }] };
    expect(evaluateRealOutcome({
      task,
      response: "EVAL_RESULT:eval-project",
      audit,
      permissionRequest: null,
      expectedName: "eval-project",
      checkFile: "package.json",
      projectDir: "D:/project",
    }).passed).toBe(true);
    const failed = evaluateRealOutcome({
      task,
      response: "probably eval-project",
      audit: { toolCalls: [{ tool: "read", status: "completed", input: { filePath: "D:/project/README.md" }, output: '{"name":"eval-project"}' }] },
      permissionRequest: { id: "permission-1" },
      expectedName: "eval-project",
      checkFile: "package.json",
      projectDir: "D:/project",
    });
    expect(failed.passed).toBe(false);
    expect(failed.failureReasons).toEqual(["responseMatched", "checkFileToolCompleted", "noPermissionRequest"]);
    const writeOnly = evaluateRealOutcome({
      task,
      response: "EVAL_RESULT:eval-project",
      audit: { toolCalls: [{ tool: "bash", status: "completed", input: { command: "cat package.json" }, output: '{"name":"eval-project"}' }] },
      permissionRequest: null,
      expectedName: "eval-project",
      checkFile: "package.json",
      projectDir: "D:/project",
    });
    expect(writeOnly.passed).toBe(false);
    expect(writeOnly.failureReasons).toEqual(["checkFileToolCompleted"]);
    const backupFile = evaluateRealOutcome({
      task,
      response: "EVAL_RESULT:eval-project",
      audit: { toolCalls: [{ tool: "read", status: "completed", input: { filePath: "D:/project/package.json.bak" }, output: '{"name":"eval-project"}' }] },
      permissionRequest: null,
      expectedName: "eval-project",
      checkFile: "package.json",
      projectDir: "D:/project",
    });
    expect(backupFile.passed).toBe(false);
    expect(backupFile.failureReasons).toEqual(["checkFileToolCompleted"]);
  });
});
