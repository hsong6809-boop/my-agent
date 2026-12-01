import { create } from "zustand";
import {
  applyRuntimeEvent,
  initialRuntimeState,
  replaceRuntimeTasks,
  type RuntimeState,
} from "./runtime-adapter";
import type { RuntimeEvent, TaskRecord } from "@/lib/runtime-types";

interface RuntimeStore extends RuntimeState {
  hydrate(): Promise<void>;
  handleEvent(event: RuntimeEvent): void;
  createTask(input: { projectId: string; title: string; goal: string; acceptanceCriteria?: string[]; maxReplans?: number; budget?: TaskRecord["budget"]; trigger?: TaskRecord["trigger"] }): Promise<TaskRecord>;
  pauseTask(id: string): Promise<void>;
  resumeTask(id: string): Promise<void>;
  cancelTask(id: string): Promise<void>;
  deleteTask(id: string): Promise<void>;
}

export const useRuntime = create<RuntimeStore>()((set) => ({
  ...initialRuntimeState,
  async hydrate() {
    const tasks = await window.agent.listTasks();
    set({ tasks: Object.fromEntries(tasks.map((task) => [task.id, task])) });
  },
  handleEvent(event) {
    set((state) => applyRuntimeEvent(state, event));
  },
  async createTask(input) {
    const task = await window.agent.createTask(input);
    set((state) => ({ tasks: { ...state.tasks, [task.id]: task } }));
    return task;
  },
  async pauseTask(id) {
    const task = await window.agent.pauseTask(id);
    set((state) => ({ tasks: { ...state.tasks, [id]: task } }));
  },
  async resumeTask(id) {
    const task = await window.agent.resumeTask(id);
    set((state) => ({ tasks: { ...state.tasks, [id]: task } }));
  },
  async cancelTask(id) {
    const task = await window.agent.cancelTask(id);
    set((state) => ({ tasks: { ...state.tasks, [id]: task } }));
  },
  async deleteTask(id) {
    await window.agent.deleteTask(id);
    set((state) => {
      const tasks = { ...state.tasks };
      delete tasks[id];
      return { tasks };
    });
  },
}));

export function hydrateRuntime() {
  return useRuntime.getState().hydrate();
}

export function replaceTasks(tasks: TaskRecord[]) {
  useRuntime.setState((state) => replaceRuntimeTasks(state, tasks));
}
