import { create } from "zustand";
import { useApp } from "./app-store";

const STORAGE_KEY = "lian.tabs.v1";
const LEGACY_STORAGE_KEY = "myAgent.tabs.v1";

function load(): Record<string, string[]> {
  try {
    const stored = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY) ?? "{}";
    const raw = JSON.parse(stored);
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/**
 * 多标签页按项目隔离。当前激活哪个一律以 app-store 的 sessionId 为准，
 * 这里只记录每个项目各自打开了哪些会话。
 */
export interface TabsState {
  tabsByProject: Record<string, string[]>;

  openTab(projectId: string, id: string): void;
  openInCurrentTab(projectId: string, id: string): void;
  ensureTab(projectId: string, id: string): void;
  activateTab(id: string): void;
  closeTab(id: string): void;
  removeTabs(projectId: string, ids: string[]): void;
}

function switchTo(id: string) {
  void useApp.getState().selectSession(id);
}

export const useTabs = create<TabsState>()((set, get) => {
  const commit = (tabsByProject: Record<string, string[]>) => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tabsByProject));
    set({ tabsByProject });
  };

  return {
    tabsByProject: load(),

    openTab(projectId, id) {
      const current = get().tabsByProject[projectId] ?? [];
      if (!current.includes(id)) {
        commit({ ...get().tabsByProject, [projectId]: [...current, id] });
      }
      switchTo(id);
    },

    openInCurrentTab(projectId, id) {
      const current = get().tabsByProject[projectId] ?? [];
      if (current.includes(id)) {
        switchTo(id);
        return;
      }
      const activeId = useApp.getState().sessionId;
      const slot = activeId ? current.indexOf(activeId) : -1;
      const next = current.slice();
      if (slot === -1) next.push(id);
      else next[slot] = id;
      commit({ ...get().tabsByProject, [projectId]: next });
      switchTo(id);
    },

    ensureTab(projectId, id) {
      const current = get().tabsByProject[projectId] ?? [];
      if (!current.includes(id)) {
        commit({ ...get().tabsByProject, [projectId]: [...current, id] });
      }
    },

    activateTab(id) {
      if (useApp.getState().sessionId === id) return;
      switchTo(id);
    },

    closeTab(id) {
      const projectId = useApp.getState().projectId;
      if (!projectId) return;
      const current = get().tabsByProject[projectId] ?? [];
      const index = current.indexOf(id);
      if (index === -1) return;
      const next = current.filter((t) => t !== id);
      commit({ ...get().tabsByProject, [projectId]: next });

      if (useApp.getState().sessionId !== id) return;
      const neighbor = current[index + 1] ?? current[index - 1];
      if (neighbor) switchTo(neighbor);
      else useApp.getState().newSession();
    },

    removeTabs(projectId, ids) {
      const current = get().tabsByProject[projectId] ?? [];
      const next = current.filter((t) => !ids.includes(t));
      if (next.length !== current.length) {
        commit({ ...get().tabsByProject, [projectId]: next });
      }
    },
  };
});
