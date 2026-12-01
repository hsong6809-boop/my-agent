const fs = require("fs");
const os = require("os");
const path = require("path");
/* global beforeEach, afterEach, describe, it, expect */
const { EventEmitter } = require("events");
const { Orchestrator, SubagentStore } = require("../../src/main/agents");
const { OpenCodeEngineAdapter } = require("../../src/main/runtime/opencode-engine-adapter");
const { TaskRunner } = require("../../src/main/runtime/task-runner");
const { TaskStore } = require("../../src/main/runtime/task-store");

const model = { providerID: "test", modelID: "model" };
const actor = { ownerId: "user-1", tenantId: "tenant-1", projectId: "project-1", agentId: "parent" };
const resultText = JSON.stringify({
  summary: "done",
  changedFiles: ["src/example.js"],
  verification: { commands: ["npm test"], status: "passed" },
});

let directory;
let store;
let subagentStore;
let runner;
let engine;
let orchestrator;
let source;
let calls;
let sessions;
let children;
let agents;
let holdMessage;
let failNextMessage;
let releaseMessage;

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, data };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(predicate, label = "condition") {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createParent(overrides = {}) {
  return store.create({
    id: "parent-task",
    projectId: "project-1",
    title: "Parent",
    goal: "Coordinate work",
    agent: "parent",
    model,
    status: "running",
    sessionId: "parent-session",
    budget: { usage: { steps: 2, inputTokens: 100, outputTokens: 50, costUsd: 1, elapsedMs: 20 } },
    ...overrides,
  });
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agents-test-"));
  store = new TaskStore({ filePath: path.join(directory, "tasks.json") });
  subagentStore = new SubagentStore({ filePath: path.join(directory, "subagents.json") });
  source = new EventEmitter();
  calls = [];
  sessions = new Map();
  children = [];
  agents = [
    { name: "parent", mode: "primary", description: "parent" },
    { name: "researcher", mode: "subagent", description: "Research", model, tools: { read: true } },
    { name: "reviewer", mode: "subagent", description: "Review", model },
    { name: "restricted", mode: "subagent", model, acl: { deny: ["agent:parent"] } },
  ];
  holdMessage = false;
  failNextMessage = false;
  releaseMessage = null;
  const request = async (method, requestPath, body) => {
    calls.push({ method, path: requestPath, body });
    if (method === "GET" && requestPath === "/agent") return response(agents);
    if (method === "POST" && requestPath === "/session") {
      const id = `child-session-${sessions.size + 1}`;
      sessions.set(id, { id, title: body.title, parentID: body.parentID, projectID: "project-1" });
      return response(sessions.get(id));
    }
    if (method === "GET" && requestPath === "/session/parent-session/children") return response(children);
    const match = requestPath.match(/^\/session\/([^/]+)(?:\/(.+))?$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const action = match[2];
      if (method === "GET" && !action) return response(sessions.get(id) ?? { id });
      if (method === "POST" && action === "message") {
        if (failNextMessage) {
          failNextMessage = false;
          return response({ message: "message rejected" }, 500);
        }
        const gate = holdMessage ? deferred() : null;
        releaseMessage = () => {
          source.emit("event", {
            type: "message.updated",
            properties: {
              sessionID: id,
              info: { id: `message-${calls.length}`, role: "assistant", tokens: { input: 10, output: 5 }, cost: 0.25 },
            },
          });
          source.emit("event", { type: "session.idle", properties: { sessionID: id } });
          gate?.resolve();
        };
        if (gate) await gate.promise;
        else setTimeout(releaseMessage, 0);
        return response({ parts: [{ type: "text", text: resultText }] });
      }
      if (method === "POST" && action === "abort") {
        releaseMessage?.();
        releaseMessage = null;
        return response(true);
      }
    }
    return response({ message: `Unexpected ${method} ${requestPath}` }, 404);
  };
  engine = new OpenCodeEngineAdapter({ request, eventSource: source });
  runner = new TaskRunner({ store, engine, defaultModel: model });
  orchestrator = new Orchestrator({ store, runner, engine, subagentStore });
});

afterEach(() => {
  orchestrator?.close();
  runner?.close();
  engine?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("SubagentStore", () => {
  it("atomically persists delegation identity, status, usage and retry history", () => {
    const created = subagentStore.create({
      parentTaskId: "task-1",
      parentSessionId: "session-1",
      agentName: "researcher",
      prompt: "inspect",
      status: "running",
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
    });
    const reloaded = new SubagentStore({ filePath: subagentStore.filePath });
    expect(reloaded.get(created.id)).toMatchObject({
      parentTaskId: "task-1",
      parentSessionId: "session-1",
      childSessionId: null,
      agentName: "researcher",
      prompt: "inspect",
      status: "running",
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.25, totalTokens: 15 },
    });
    const updated = reloaded.update(created.id, (record) => ({
      ...record,
      childSessionId: "child-1",
      status: "failed",
      attempts: [{ attempt: 1, status: "failed", usage: { costUsd: 0.1 } }],
    }));
    expect(updated.childSessionId).toBe("child-1");
    expect(subagentStore.list({ parentTaskId: "task-1" })).toHaveLength(1);
    expect(() => subagentStore.update(created.id, () => { throw new Error("no write"); })).toThrow("no write");
    expect(subagentStore.get(created.id).status).toBe("failed");
  });
});

describe("Orchestrator", () => {
  it("lists only available subagents and delegates through a parentID child session", async () => {
    createParent();
    expect((await orchestrator.listSubagents(actor)).map((agent) => agent.name)).toEqual(["researcher", "reviewer"]);
    const created = await orchestrator.delegate({
      parentTaskId: "parent-task",
      agentName: "researcher",
      prompt: "Inspect the parser",
      title: "Parser research",
      context: { checkpoint: { projectId: "project-1", summary: "known facts" } },
    }, actor);
    const record = await orchestrator.waitFor(created.id);
    expect(record).toMatchObject({
      parentTaskId: "parent-task",
      parentSessionId: "parent-session",
      childSessionId: "child-session-1",
      agentName: "researcher",
      status: "succeeded",
      result: { summary: "done", changedFiles: ["src/example.js"] },
      validation: { valid: true, ready: true, testsPassed: true },
      usage: { inputTokens: 15, outputTokens: 0, costUsd: 0.25 },
    });
    expect(calls).toContainEqual({
      method: "POST",
      path: "/session",
      body: { title: "Parser research", parentID: "parent-session" },
    });
    const message = calls.find((call) => call.path.endsWith("/message"));
    expect(message.body.agent).toBe("researcher");
    expect(message.body.parts[0].text).toContain("Inspect the parser");
    expect(message.body.parts[0].text).toContain("known facts");
    expect(message.body.parts[0].text).not.toContain("Coordinate work");
    expect(store.get(record.childTaskId)).toMatchObject({
      projectId: "project-1",
      sessionId: "child-session-1",
      status: "succeeded",
      trigger: { type: "subagent", parentTaskId: "parent-task", subagentId: record.id },
    });
  });

  it("reserves parent budget before concurrent child launches", async () => {
    createParent({ budget: { maxTokens: 500, maxCostUsd: 2, usage: { steps: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, elapsedMs: 0 } } });
    holdMessage = true;
    const first = await orchestrator.delegate({ parentTaskId: "parent-task", agentName: "researcher", prompt: "first" }, actor);
    const second = await orchestrator.delegate({ parentTaskId: "parent-task", agentName: "reviewer", prompt: "second" }, actor);
    await waitFor(() => subagentStore.list({ parentTaskId: "parent-task" }).filter((item) => item.childTaskId).length === 2, "child tasks created");
    const childrenBefore = store.list({ projectId: "project-1" }).filter((task) => task.trigger?.type === "subagent");
    expect(childrenBefore).toHaveLength(2);
    expect(childrenBefore.reduce((sum, task) => sum + task.budget.maxTokens, 0)).toBeLessThanOrEqual(500);
    expect(childrenBefore.reduce((sum, task) => sum + task.budget.maxCostUsd, 0)).toBeLessThanOrEqual(2);
    holdMessage = false;
    releaseMessage?.();
    await Promise.all([orchestrator.waitFor(first.id), orchestrator.waitFor(second.id)]);
  });

  it("pulls real children and filters other projects and ACL-denied sessions", async () => {
    createParent();
    children = [
      { id: "child-session-1", parentID: "parent-session", projectID: "project-1" },
      { id: "other-project", parentID: "parent-session", projectID: "project-2" },
      { id: "denied", parentID: "parent-session", projectID: "project-1", acl: { deny: ["agent:parent"] } },
      { id: "wrong-parent", parentID: "another-session", projectID: "project-1" },
    ];
    expect((await orchestrator.children("parent-session", actor)).map((session) => session.id)).toEqual(["child-session-1"]);
    expect(calls).toContainEqual({ method: "GET", path: "/session/parent-session/children", body: undefined });
    expect((await orchestrator.children("parent-session", { ...actor, projectId: "project-2" }))
      .map((session) => session.id)).toEqual(["other-project"]);
  });

  it("cancels active work, aborts the engine session and retries as a fresh attempt", async () => {
    createParent();
    holdMessage = true;
    const created = await orchestrator.delegate({ parentTaskId: "parent-task", agentName: "researcher", prompt: "work" }, actor);
    const active = await waitFor(() => subagentStore.list({ statuses: ["running"] })[0], "running subagent");
    const cancelled = await orchestrator.cancel(active.id, actor);
    expect(cancelled.status).toBe("cancelled");
    expect((await orchestrator.waitFor(created.id)).status).toBe("cancelled");
    expect(calls).toContainEqual({ method: "POST", path: "/session/child-session-1/abort", body: {} });
    expect(store.get(active.childTaskId).status).toBe("cancelled");

    holdMessage = false;
    const retried = await orchestrator.retry(active.id, actor);
    expect(retried).toMatchObject({ id: active.id, status: "succeeded", attempt: 2, childSessionId: "child-session-2" });
    expect(retried.attempts).toHaveLength(1);
    expect(retried.attempts[0]).toMatchObject({ status: "cancelled", childSessionId: "child-session-1" });
    expect(calls.filter((call) => call.method === "POST" && call.path === "/session")).toHaveLength(2);
  });

  it("aggregates parent, child and retry usage without counting nested children twice", async () => {
    createParent();
    const first = await orchestrator.waitFor((await orchestrator.delegate({ parentTaskId: "parent-task", agentName: "researcher", prompt: "one" }, actor)).id);
    const second = await orchestrator.waitFor((await orchestrator.delegate({ parentTaskId: "parent-task", agentName: "reviewer", prompt: "two" }, actor)).id);
    const nested = await orchestrator.waitFor((await orchestrator.delegate({
      parentTaskId: first.childTaskId,
      parentSessionId: first.childSessionId,
      agentName: "reviewer",
      prompt: "nested",
    }, { ...actor, capabilities: ["agents:manage"] })).id);
    const summary = orchestrator.costSummary("parent-task", { ...actor, capabilities: ["agents:manage"] });
    expect(summary.ownUsage.costUsd).toBe(1);
    expect(summary.subagentUsage).toMatchObject({ costUsd: 0.75, inputTokens: 45, totalTokens: 45 });
    expect(summary.totalUsage).toMatchObject({ costUsd: 1.75, inputTokens: 145, outputTokens: 50, totalTokens: 195 });
    expect(summary.children.map((child) => child.id).sort()).toEqual([first.id, second.id, nested.id].sort());
    expect(store.get("parent-task").subagentSummary.totalUsage.costUsd).toBe(1.75);
  });

  it("isolates projects, agents, context scopes and parent history", async () => {
    createParent();
    const allowed = await orchestrator.waitFor((await orchestrator.delegate({
      parentTaskId: "parent-task",
      agentName: "researcher",
      prompt: "scoped",
      contextScope: "project",
      context: {
        memories: [
          { scope: "project", projectId: "project-1", content: "shared" },
          { scope: "project", projectId: "project-2", content: "secret-project" },
          { scope: "agent", projectId: "project-1", agentId: "parent", content: "secret-agent" },
        ],
      },
    }, actor)).id);
    expect(allowed.context.memories).toEqual([{ scope: "project", projectId: "project-1", content: "shared" }]);
    const message = calls.find((call) => call.path.endsWith("/message"));
    expect(message.body.parts[0].text).toContain("shared");
    expect(message.body.parts[0].text).not.toContain("secret-project");
    expect(message.body.parts[0].text).not.toContain("secret-agent");
    expect(orchestrator.list({ projectId: "project-1" }, { ...actor, projectId: "project-2" })).toEqual([]);
    expect(() => orchestrator.get(allowed.id, { ...actor, projectId: "project-2" }))
      .toThrow(/跨项目/);
    expect(() => orchestrator.get(allowed.id, { ...actor, agentId: "other" }))
      .toThrow(/当前 Agent/);
    await expect(orchestrator.delegate({
      parentTaskId: "parent-task",
      agentName: "researcher",
      prompt: "bad",
      context: { history: ["private parent message"] },
    }, actor)).rejects.toMatchObject({ code: "INVALID_CONTEXT" });
    await expect(orchestrator.delegate({
      parentTaskId: "parent-task",
      agentName: "researcher",
      prompt: "bad",
      contextScope: "project",
      context: { allowedMemoryScopes: ["agent"] },
    }, actor)).rejects.toMatchObject({ code: "INVALID_CONTEXT_SCOPE" });
    await expect(orchestrator.delegate({
      parentTaskId: "parent-task",
      agentName: "restricted",
      prompt: "bad",
    }, actor)).rejects.toMatchObject({ code: "SUBAGENT_NOT_FOUND" });
    await expect(orchestrator.delegate({
      parentTaskId: "parent-task",
      agentName: "researcher",
      prompt: "bad",
      timeoutMs: 0,
    }, actor)).rejects.toMatchObject({ code: "INVALID_DELEGATION" });
  });

  it("persists failures and allows retry after an engine message error", async () => {
    createParent();
    failNextMessage = true;
    const failed = await orchestrator.waitFor((await orchestrator.delegate({ parentTaskId: "parent-task", agentName: "researcher", prompt: "fail" }, actor)).id);
    expect(failed.status).toBe("failed");
    expect(failed.error.code).toBe("ENGINE_ERROR");
    const retried = await orchestrator.retry(failed.id, actor);
    expect(retried.status).toBe("succeeded");
    expect(retried.attempts[0].error.code).toBe("ENGINE_ERROR");
  });
});
