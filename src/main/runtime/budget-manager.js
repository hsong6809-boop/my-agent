const { Logger } = require("../lib/logger");
const { BudgetExceededError, RuntimeError } = require("./errors");
const { clone } = require("./models");

function tokenCount(tokens = {}) {
  const input = Number(tokens.input) || 0;
  const output = Number(tokens.output) || 0;
  return Number(tokens.total) || input + output;
}

class BudgetManager {
  /** @param {{ logger?: import("../lib/logger").LoggerLike }} [options] */
  constructor({ logger = new Logger({ level: "error" }) } = {}) {
    this.logger = logger.child ? logger.child({ component: "budget-manager" }) : logger;
    this.active = new Map();
  }

  usage(task, now = Date.now()) {
    const current = clone(task.budget.usage);
    const startedAt = current.startedAt ? new Date(current.startedAt).getTime() : null;
    const lastResumedAt = current.lastResumedAt ? new Date(current.lastResumedAt).getTime() : null;
    if (startedAt !== null && lastResumedAt !== null) {
      current.elapsedMs = (current.elapsedMs || 0) + Math.max(0, now - lastResumedAt);
      current.lastResumedAt = new Date(now).toISOString();
    }
    return current;
  }

  start(task, now = Date.now()) {
    const usage = this.usage(task, now);
    if (!usage.startedAt) usage.startedAt = new Date(now).toISOString();
    usage.lastResumedAt = new Date(now).toISOString();
    usage.elapsedMs = usage.elapsedMs || 0;
    return usage;
  }

  pause(task, now = Date.now()) {
    const usage = this.usage(task, now);
    usage.elapsedMs = usage.elapsedMs || 0;
    usage.lastResumedAt = null;
    return usage;
  }

  resume(task, now = Date.now()) {
    const usage = this.pause(task, now);
    usage.lastResumedAt = new Date(now).toISOString();
    return usage;
  }

  reserveStep(task, now = Date.now()) {
    const usage = this.usage(task, now);
    const limits = task.budget;
    const reasons = [];
    if (usage.steps >= limits.maxSteps) reasons.push("maxSteps");
    if ((usage.elapsedMs || 0) >= limits.maxDurationMs) reasons.push("maxDurationMs");
    if ((usage.inputTokens || 0) + (usage.outputTokens || 0) >= limits.maxTokens) reasons.push("maxTokens");
    if ((usage.costUsd || 0) >= limits.maxCostUsd) reasons.push("maxCostUsd");
    if (reasons.length) throw new BudgetExceededError(reasons, usage);
    usage.steps += 1;
    return usage;
  }

  recordUsage(task, delta, now = Date.now()) {
    const usage = this.usage(task, now);
    usage.inputTokens += Math.max(0, Number(delta?.inputTokens) || 0);
    usage.outputTokens += Math.max(0, Number(delta?.outputTokens) || 0);
    usage.costUsd += Math.max(0, Number(delta?.costUsd) || 0);
    return usage;
  }

  recordTokens(task, tokens, costUsd = 0, now = Date.now()) {
    return this.recordUsage(
      task,
      { inputTokens: tokenCount(tokens), outputTokens: 0, costUsd },
      now,
    );
  }

  limitsExceeded(task, now = Date.now()) {
    const usage = this.usage(task, now);
    const limits = task.budget;
    const reasons = [];
    if (usage.steps > limits.maxSteps) reasons.push("maxSteps");
    if ((usage.elapsedMs || 0) > limits.maxDurationMs) reasons.push("maxDurationMs");
    if ((usage.inputTokens || 0) + (usage.outputTokens || 0) > limits.maxTokens) reasons.push("maxTokens");
    if ((usage.costUsd || 0) > limits.maxCostUsd) reasons.push("maxCostUsd");
    return reasons;
  }

  enter(task, kind = "tool") {
    if (!["tool", "subagent"].includes(kind)) {
      throw new RuntimeError("INVALID_CONCURRENCY_KIND", `未知并发类型: ${kind}`, { status: 400 });
    }
    const key = kind === "subagent" ? "maxSubagentConcurrency" : "maxToolConcurrency";
    const limit = task.budget[key];
    const counts = this.active.get(task.id) ?? { tool: 0, subagent: 0 };
    if (counts[kind] >= limit) {
      throw new RuntimeError("CONCURRENCY_LIMIT", `${kind} 并发达到上限`, {
        status: 409,
        details: { kind, limit },
      });
    }
    counts[kind] += 1;
    this.active.set(task.id, counts);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      counts[kind] = Math.max(0, counts[kind] - 1);
    };
  }

  concurrency(taskId) {
    return clone(this.active.get(taskId) ?? { tool: 0, subagent: 0 });
  }
}

module.exports = { BudgetManager, tokenCount };
