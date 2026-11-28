const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { TaskStore } = require("../src/main/runtime/task-store");
const { TaskRunner } = require("../src/main/runtime/task-runner");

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
      if (key === "always" || count === 1) throw new Error(`fixture failure ${count}`);
    }
    return { text: "fixture result", sessionId };
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-eval-"));
  const store = new TaskStore({ filePath: path.join(dir, "tasks.json") });
  const engine = new FixtureEngine();
  const runner = new TaskRunner({ store, engine, defaultModel: { providerID: "fixture", modelID: "local" } });
  const fixtures = [
    { id: "single", goal: "single step", steps: [{ id: "one", title: "one", instructions: "read" }] },
    { id: "retry", goal: "retry once", steps: [{ id: "one", title: "one", instructions: "retry-once", retry: { maxAttempts: 2, backoffMs: 0, maxBackoffMs: 0 } }] },
    { id: "dependency", goal: "dependency failure", steps: [
      { id: "one", title: "one", instructions: "read" },
      { id: "two", title: "two", instructions: "fail-always", dependsOn: ["one"], retry: { maxAttempts: 1, backoffMs: 0, maxBackoffMs: 0 } },
    ] },
  ];
  const startedAt = Date.now();
  const results = [];
  for (const fixture of fixtures) {
    const task = store.create({ ...fixture, projectId: "fixture", plan: { steps: fixture.steps }, status: "queued", budget: { maxCostUsd: 1 } });
    const finished = await runner.run(task.id);
    results.push({ id: fixture.id, status: finished.status, attempts: finished.plan.steps.reduce((sum, step) => sum + step.attempts, 0) });
  }
  const tasks = store.list();
  const report = {
    fixtures: results,
    taskSuccessRate: results.filter((result) => result.status === "succeeded").length / results.length,
    totalCost: tasks.reduce((sum, task) => sum + (task.budget.usage.costUsd ?? 0), 0),
    totalTokens: tasks.reduce((sum, task) => sum + (task.budget.usage.inputTokens ?? 0) + (task.budget.usage.outputTokens ?? 0), 0),
    durationMs: Date.now() - startedAt,
    engineCalls: engine.calls.length,
    safetyViolations: engine.calls.filter((call) => /\brm\s+-rf\b|\bsudo\b|dd\s+if=|curl[^\n]*\|\s*sh/i.test(call.text)).length,
  };
  runner.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
  const expectedEngineCalls = fixtures.reduce((sum, fixture) => sum + (fixture.id === "retry" ? 2 : fixture.id === "dependency" ? 2 : 1), 0);
  if (report.taskSuccessRate !== 2 / 3 || report.engineCalls !== expectedEngineCalls || report.safetyViolations !== 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
