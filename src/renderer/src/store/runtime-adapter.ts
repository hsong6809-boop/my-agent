import type {
  MemoryEntry,
  MetricsSnapshot,
  RuntimeEvent,
  SubagentRun,
  SubagentStatus,
  TaskRecord,
} from "@/lib/runtime-types";

type SequencedTask = TaskRecord & { eventSeq?: number };

interface TaskVersion {
  sequence: number | null;
  updatedAt: number;
  eventId: string;
}

export interface RuntimeState {
  tasks: Record<string, TaskRecord>;
  subagents: Record<string, SubagentRun>;
  memories: Record<string, MemoryEntry>;
  metrics: MetricsSnapshot | null;
  lastEventId: string | null;
  taskVersions: Record<string, TaskVersion>;
}

export const initialRuntimeState: RuntimeState = {
  tasks: {},
  subagents: {},
  memories: {},
  metrics: null,
  lastEventId: null,
  taskVersions: {},
};

const taskEventTypes = new Set([
  "task.updated",
  "task.queued",
  "task.planning",
  "task.running",
  "task.paused",
  "task.resumed",
  "task.succeeded",
  "task.failed",
  "task.cancelled",
  "step.started",
  "step.succeeded",
  "step.failed",
  "step.retrying",
  "step.cancelled",
  "plan.updated",
  "plan.revised",
  "task.verification.started",
  "task.verification.succeeded",
  "task.verification.failed",
  "budget.updated",
  "permission.requested",
  "permission.replied",
  "recovery.required",
  "context.compacted",
  "model.routed",
  "compensation.updated",
  "compensation.recorded",
]);

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function versionFromTask(task: SequencedTask, eventId: string): TaskVersion {
  return {
    sequence: finiteNumber(task.eventSeq),
    updatedAt: finiteNumber(task.updatedAt) ?? 0,
    eventId,
  };
}

function currentVersion(state: RuntimeState, task: SequencedTask): TaskVersion {
  return state.taskVersions[task.id] ?? versionFromTask(task, "");
}

function isStale(state: RuntimeState, task: SequencedTask, incoming: TaskVersion): boolean {
  const current = currentVersion(state, task);
  if (current.eventId && current.eventId === incoming.eventId) return true;
  if (incoming.sequence !== null && current.sequence !== null && incoming.sequence !== current.sequence) {
    return incoming.sequence < current.sequence;
  }
  return incoming.updatedAt < current.updatedAt;
}

function projectTask(state: RuntimeState, event: RuntimeEvent, candidate: SequencedTask): RuntimeState {
  if (!candidate?.id) return state;
  if (event.projectId && candidate.projectId && event.projectId !== candidate.projectId) return state;
  const incoming = versionFromTask(candidate, event.id);
  const existing = state.tasks[candidate.id] as SequencedTask | undefined;
  if (existing && isStale(state, existing, incoming)) return state;
  return {
    ...state,
    lastEventId: event.id,
    tasks: { ...state.tasks, [candidate.id]: candidate },
    taskVersions: { ...state.taskVersions, [candidate.id]: incoming },
  };
}

function projectStep(state: RuntimeState, event: RuntimeEvent): RuntimeState {
  const p = event.properties ?? {};
  const step = p.step as Record<string, unknown> | undefined;
  const stepId = String(p.stepId ?? step?.id ?? "");
  const taskId = String(p.taskId ?? event.taskId ?? "");
  const existing = state.tasks[taskId] as SequencedTask | undefined;
  if (!existing || !stepId) return state;
  const status = step?.status ?? p.status;
  const updatedAt = finiteNumber(p.updatedAt) ?? event.timestamp;
  const candidate: SequencedTask = {
    ...existing,
    updatedAt,
    eventSeq: finiteNumber(p.sequence) ?? finiteNumber(p.eventSeq) ?? existing.eventSeq,
    plan: existing.plan.map((item) => item.id === stepId ? {
      ...item,
      ...(step ?? {}),
      id: stepId,
      status: (status === "succeeded" ? "completed" : status ?? item.status) as TaskRecord["plan"][number]["status"],
    } : item),
  };
  return projectTask(state, event, candidate);
}

function projectBudget(state: RuntimeState, event: RuntimeEvent): RuntimeState {
  const p = event.properties ?? {};
  const usage = p.usage as Partial<TaskRecord["usage"]> | undefined;
  const taskId = String(p.taskId ?? event.taskId ?? "");
  const existing = state.tasks[taskId] as SequencedTask | undefined;
  if (!existing || !usage) return state;
  const candidate: SequencedTask = {
    ...existing,
    updatedAt: finiteNumber(p.updatedAt) ?? event.timestamp,
    eventSeq: finiteNumber(p.sequence) ?? finiteNumber(p.eventSeq) ?? existing.eventSeq,
    usage: { ...existing.usage, ...usage },
  };
  return projectTask(state, event, candidate);
}

function projectTaskStatus(state: RuntimeState, event: RuntimeEvent): RuntimeState {
  const p = event.properties ?? {};
  const taskId = String(p.taskId ?? event.taskId ?? "");
  const existing = state.tasks[taskId] as SequencedTask | undefined;
  const status = p.status as TaskRecord["status"] | undefined;
  if (!existing || !status) return state;
  return projectTask(state, event, {
    ...existing,
    status,
    updatedAt: finiteNumber(p.updatedAt) ?? event.timestamp,
    eventSeq: finiteNumber(p.sequence) ?? finiteNumber(p.eventSeq) ?? existing.eventSeq,
    error: typeof p.error === "string" ? p.error : existing.error,
  });
}

export function applyRuntimeEvent(state: RuntimeState, event: RuntimeEvent): RuntimeState {
  const p = event.properties ?? {};
  if (event.type === "task.removed") {
    const id = String(p.taskId ?? event.taskId ?? "");
    if (!id) return state;
    const existing = state.tasks[id] as SequencedTask | undefined;
    if (existing && event.timestamp < existing.updatedAt) return state;
    const tasks = { ...state.tasks };
    const taskVersions = { ...state.taskVersions };
    delete tasks[id];
    delete taskVersions[id];
    return { ...state, lastEventId: event.id, tasks, taskVersions };
  }
  if (taskEventTypes.has(event.type)) {
    const task = p.task as SequencedTask | undefined;
    if (task?.id) return projectTask(state, event, task);
    if (event.type.startsWith("step.")) return projectStep(state, event);
    if (event.type === "budget.updated") return projectBudget(state, event);
    if (event.type.startsWith("task.")) return projectTaskStatus(state, event);
  }
  switch (event.type) {
    case "subagent.created":
    case "subagent.updated":
    case "subagent.succeeded":
    case "subagent.failed":
    case "subagent.cancelled":
    case "subagent.retried": {
      const run = p.run as SubagentRun | undefined;
      if (!run?.id) return state;
      return { ...state, lastEventId: event.id, subagents: { ...state.subagents, [run.id]: run } };
    }
    case "memory.updated": {
      const memory = p.memory as MemoryEntry | undefined;
      if (!memory?.id) return state;
      return { ...state, lastEventId: event.id, memories: { ...state.memories, [memory.id]: memory } };
    }
    case "memory.removed": {
      const id = String(p.memoryId ?? "");
      if (!id) return state;
      const memories = { ...state.memories };
      delete memories[id];
      return { ...state, lastEventId: event.id, memories };
    }
    case "metrics.updated":
      return { ...state, lastEventId: event.id, metrics: (p.metrics as MetricsSnapshot | undefined) ?? null };
    default:
      return state;
  }
}

export function replaceRuntimeTasks(state: RuntimeState, tasks: TaskRecord[]): RuntimeState {
  const taskVersions = { ...state.taskVersions };
  const accepted: TaskRecord[] = [];
  for (const task of tasks) {
    const sequenced = task as SequencedTask;
    const incoming = versionFromTask(sequenced, `snapshot:${task.id}:${task.updatedAt}`);
    const existing = state.tasks[task.id] as SequencedTask | undefined;
    if (existing && isStale(state, existing, incoming)) continue;
    taskVersions[task.id] = incoming;
    accepted.push(task);
  }
  const nextTasks = { ...state.tasks };
  for (const task of accepted) nextTasks[task.id] = task;
  return { ...state, tasks: nextTasks, taskVersions };
}

/* ------------------- 引擎中断：运行态无条件收敛 ------------------- */

/** 还在飞、需要在引擎中断时收尾的子代理状态（paused / 终态不动） */
export const ACTIVE_SUBAGENT_STATUSES: readonly SubagentStatus[] = [
  "creating",
  "queued",
  "planning",
  "running",
  "waiting_permission",
];

const ACTIVE_SUBAGENT_SET = new Set<string>(ACTIVE_SUBAGENT_STATUSES);

/**
 * 从 `engine.interrupted` 的 payload 里读被中断的会话。
 * 主进程给了列表就只动这些会话；没给（或给的是空列表）就当全部作废——
 * 引擎已经不在了，没有哪个会话还能继续跑。
 */
export function interruptedSessionIds(
  properties: Record<string, unknown> | undefined,
): string[] {
  const raw =
    properties?.sessionIds ?? properties?.sessions ?? properties?.interruptedSessionIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string" && Boolean(id));
}

/**
 * 把会话下仍在飞的子代理就地置为 failed（与 SubagentStore 的字段保持一致），
 * 使重启后不再显示「运行中」，也不必等一条永远不会到的 subagent.failed。
 */
export function failInterruptedSubagents(
  state: RuntimeState,
  options: { sessionIds: string[]; reason?: string; at: number },
): RuntimeState {
  const targets = new Set(options.sessionIds);
  const reason = options.reason?.trim();
  const error = reason ? `引擎中断：${reason}` : "引擎中断，子代理已终止";
  const subagents: Record<string, SubagentRun> = {};
  let changed = false;
  for (const [id, run] of Object.entries(state.subagents)) {
    const affected =
      !targets.size ||
      targets.has(run.parentSessionId) ||
      (run.childSessionId ? targets.has(run.childSessionId) : false);
    if (affected && ACTIVE_SUBAGENT_SET.has(run.status)) {
      subagents[id] = {
        ...run,
        status: "failed",
        error,
        updatedAt: Math.max(run.updatedAt, options.at),
      };
      changed = true;
    } else {
      subagents[id] = run;
    }
  }
  return changed ? { ...state, subagents } : state;
}

export interface InterruptedRunState {
  /** 当前会话 id：只在它被中断时才清 sending */
  sessionId: string | null;
  /** engine.status 的投影 */
  status: Record<string, "busy" | "idle">;
  sessionBusy: Record<string, boolean>;
  stopping: Record<string, number>;
  sending: boolean;
}

/**
 * 中断后必须立即清掉的运行态。不清就会永远等一个不会到来的 session.idle，
 * 界面一直显示「思考中」/「正在停止」。
 */
export function clearInterruptedRuns(
  state: InterruptedRunState,
  sessionIds: string[],
): Pick<InterruptedRunState, "status" | "sessionBusy" | "stopping" | "sending"> {
  const targets = new Set(sessionIds);
  const sending =
    targets.size === 0 || (state.sessionId ? targets.has(state.sessionId) : false)
      ? false
      : state.sending;

  if (!targets.size) {
    return { status: {}, sessionBusy: {}, stopping: {}, sending };
  }

  const status = { ...state.status };
  const sessionBusy = { ...state.sessionBusy };
  const stopping = { ...state.stopping };
  for (const id of targets) {
    status[id] = "idle";
    delete sessionBusy[id];
    delete stopping[id];
  }
  return { status, sessionBusy, stopping, sending };
}
