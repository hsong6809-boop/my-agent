import type {
  MemoryEntry,
  MetricsSnapshot,
  RuntimeEvent,
  SubagentRun,
  TaskRecord,
} from "@/lib/runtime-types";

export interface RuntimeState {
  tasks: Record<string, TaskRecord>;
  subagents: Record<string, SubagentRun>;
  memories: Record<string, MemoryEntry>;
  metrics: MetricsSnapshot | null;
  lastEventId: string | null;
}

export const initialRuntimeState: RuntimeState = {
  tasks: {},
  subagents: {},
  memories: {},
  metrics: null,
  lastEventId: null,
};

export function applyRuntimeEvent(state: RuntimeState, event: RuntimeEvent): RuntimeState {
  const next = { ...state, lastEventId: event.id };
  const p = event.properties ?? {};
  switch (event.type) {
    case "task.updated": {
      const task = p.task as TaskRecord | undefined;
      if (!task?.id) return state;
      return { ...next, tasks: { ...state.tasks, [task.id]: task } };
    }
    case "task.removed": {
      const id = String(p.taskId ?? event.taskId ?? "");
      if (!id) return state;
      const tasks = { ...state.tasks };
      delete tasks[id];
      return { ...next, tasks };
    }
    case "subagent.created":
    case "subagent.updated":
    case "subagent.succeeded":
    case "subagent.failed":
    case "subagent.cancelled":
    case "subagent.retried": {
      const run = p.run as SubagentRun | undefined;
      if (!run?.id) return state;
      return { ...next, subagents: { ...state.subagents, [run.id]: run } };
    }
    case "memory.updated": {
      const memory = p.memory as MemoryEntry | undefined;
      if (!memory?.id) return state;
      return { ...next, memories: { ...state.memories, [memory.id]: memory } };
    }
    case "memory.removed": {
      const id = String(p.memoryId ?? "");
      if (!id) return state;
      const memories = { ...state.memories };
      delete memories[id];
      return { ...next, memories };
    }
    case "metrics.updated":
      return { ...next, metrics: (p.metrics as MetricsSnapshot | undefined) ?? null };
    default:
      return state;
  }
}

export function replaceRuntimeTasks(state: RuntimeState, tasks: TaskRecord[]): RuntimeState {
  return { ...state, tasks: Object.fromEntries(tasks.map((task) => [task.id, task])) };
}
