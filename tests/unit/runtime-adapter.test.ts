import { describe, expect, it } from "vitest";
import { applyRuntimeEvent, initialRuntimeState } from "../../src/renderer/src/store/runtime-adapter";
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

  it("computes task progress", () => {
    expect(taskProgress(task)).toEqual({ completed: 1, total: 2, percent: 50 });
  });
});
