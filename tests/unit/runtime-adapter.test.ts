import { describe, expect, it } from "vitest";
import { applyRuntimeEvent, initialRuntimeState, replaceRuntimeTasks } from "../../src/renderer/src/store/runtime-adapter";
import { taskProgress } from "../../src/renderer/src/lib/selectors";
import type { TaskRecord } from "../../src/renderer/src/lib/runtime-types";

const task: TaskRecord = {
  id: "t1",
  projectId: "p1",
  title: "test",
  goal: "goal",
  status: "running",
  plan: [
    { id: "s1", title: "one", instructions: "one", dependsOn: [], status: "completed", attempts: 1 },
    { id: "s2", title: "two", instructions: "two", dependsOn: ["s1"], status: "pending", attempts: 0 },
  ],
  planVersion: 1,
  budget: {},
  usage: { steps: 1, tokens: 10, cost: 0.1, durationMs: 1000 },
  checkpoint: { sessionId: "s1", planVersion: 1, completedStepIds: ["s1"], updatedAt: 1 },
  createdAt: 1,
  updatedAt: 1,
};

describe("runtime adapter", () => {
  it("projects task events and removals", () => {
    const updated = applyRuntimeEvent(initialRuntimeState, {
      id: "e1",
      type: "task.updated",
      timestamp: 1,
      properties: { task },
    });
    expect(updated.tasks.t1).toEqual(task);
    const removed = applyRuntimeEvent(updated, { id: "e2", type: "task.removed", timestamp: 2, properties: { taskId: "t1" } });
    expect(removed.tasks.t1).toBeUndefined();
  });

  it("projects task, step, budget and terminal events with ordering and deduplication", () => {
    const running = { ...task, eventSeq: 1 } as TaskRecord;
    let state = applyRuntimeEvent(initialRuntimeState, {
      id: "e1", type: "task.running", timestamp: 1, properties: { task: running },
    });
    state = applyRuntimeEvent(state, {
      id: "e2", type: "step.succeeded", timestamp: 2,
      properties: { taskId: "t1", stepId: "s1", status: "succeeded" },
    });
    expect(state.tasks.t1.plan[0].status).toBe("completed");
    state = applyRuntimeEvent(state, {
      id: "e3", type: "budget.updated", timestamp: 3,
      properties: { taskId: "t1", usage: { tokens: 20 } },
    });
    expect(state.tasks.t1.usage.tokens).toBe(20);
    const succeeded = { ...task, status: "succeeded", eventSeq: 4, updatedAt: 4 } as TaskRecord;
    state = applyRuntimeEvent(state, {
      id: "e4", type: "task.succeeded", timestamp: 4, properties: { task: succeeded },
    });
    expect(state.tasks.t1.status).toBe("succeeded");
    expect(applyRuntimeEvent(state, {
      id: "e5", type: "task.running", timestamp: 5,
      properties: { task: { ...running, updatedAt: 5 } },
    })).toBe(state);
    expect(applyRuntimeEvent(state, {
      id: "e4", type: "task.succeeded", timestamp: 4, properties: { task: succeeded },
    })).toBe(state);
    expect(applyRuntimeEvent(state, {
      id: "e6", type: "step.started", timestamp: 2,
      properties: { taskId: "t1", stepId: "s2", status: "running" },
    })).toBe(state);
  });

  it("does not let an older snapshot replace a newer terminal task", () => {
    const terminal = { ...task, status: "failed", eventSeq: 8, updatedAt: 8 } as TaskRecord;
    const state = applyRuntimeEvent(initialRuntimeState, {
      id: "terminal", type: "task.failed", timestamp: 8, properties: { task: terminal },
    });
    const replaced = replaceRuntimeTasks(state, [{ ...task, eventSeq: 7, updatedAt: 7 } as TaskRecord]);
    expect(replaced.tasks.t1.status).toBe("failed");
  });

  it("computes task progress", () => {
    expect(taskProgress(task)).toEqual({ completed: 1, total: 2, percent: 50 });
  });
});
