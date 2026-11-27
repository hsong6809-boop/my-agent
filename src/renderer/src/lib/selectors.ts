import type { SubagentRun, TaskRecord, TaskUsage } from "./runtime-types";

export const EMPTY_TASKS: TaskRecord[] = [];
export const EMPTY_SUBAGENTS: SubagentRun[] = [];

export function isActiveTask(task: TaskRecord): boolean {
  return ["queued", "planning", "running", "waiting_permission"].includes(task.status);
}

export function taskProgress(task: TaskRecord): { completed: number; total: number; percent: number } {
  const total = task.plan.length;
  const completed = task.plan.filter((step) => step.status === "completed" || step.status === "skipped").length;
  return { completed, total, percent: total ? Math.round((completed / total) * 100) : 0 };
}

export function sumUsage(tasks: TaskRecord[], runs: SubagentRun[] = []): TaskUsage {
  const result: TaskUsage = { steps: 0, tokens: 0, cost: 0, durationMs: 0 };
  for (const item of [...tasks, ...runs]) {
    result.steps += item.usage.steps;
    result.tokens += item.usage.tokens;
    result.cost += item.usage.cost;
    result.durationMs += item.usage.durationMs;
  }
  return result;
}
