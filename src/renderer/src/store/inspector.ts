import { create } from "zustand";

export type InspectorTab = "tasks" | "subagents" | "files" | "browser";

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
}

const EMPTY_BROWSER: BrowserState = {
  url: "",
  title: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
};

interface InspectorState {
  open: boolean;
  tab: InspectorTab;
  /** 相对项目根的文件路径，null 表示文件面板空态 */
  activeFile: string | null;
  browser: BrowserState;
  setOpen(open: boolean): void;
  setTab(tab: InspectorTab): void;
  /** 打开文件并展开右栏，供文件列表和外部调用共用 */
  openFile(path: string): void;
  /** 回到文件列表空态 */
  closeFile(): void;
  /** 打开浏览器并导航，会话链接点击走这里 */
  openBrowser(url: string): void;
  /** 关闭浏览器：清空地址并退回任务标签，webview 随面板卸载而销毁 */
  closeBrowser(): void;
  patchBrowser(patch: Partial<BrowserState>): void;
}

export const useInspector = create<InspectorState>()((set) => ({
  open: false,
  tab: "tasks",
  activeFile: null,
  browser: { ...EMPTY_BROWSER },

  setOpen(open) {
    set({ open });
  },

  setTab(tab) {
    set({ tab, open: true });
  },

  openFile(path) {
    set({ open: true, tab: "files", activeFile: path });
  },

  closeFile() {
    set({ activeFile: null });
  },

  openBrowser(url) {
    set((s) => ({
      open: true,
      tab: "browser",
      browser: { ...s.browser, url, error: null },
    }));
  },

  closeBrowser() {
    set({ tab: "tasks", browser: { ...EMPTY_BROWSER } });
  },

  patchBrowser(patch) {
    set((s) => ({ browser: { ...s.browser, ...patch } }));
  },
}));
