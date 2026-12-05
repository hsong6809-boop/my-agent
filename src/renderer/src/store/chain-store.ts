import { create } from "zustand";
import type {
  ChainAsset,
  ChainCreateInput,
  ChainDefinition,
  ChainDraft,
  ChainDraftPatch,
  ChainFixResult,
  ChainLibrary,
  ChainNodeStatus,
  ChainRun,
  ChainRunTestInput,
  ChainStage,
  ChainTestReport,
  ChainValidationReport,
  ChainVersion,
  ChainWorkspaceView,
} from "@/lib/chain-types";

interface ChainApi {
  listChains(options?: { runsLimit?: number; runsOffset?: number }): Promise<ChainLibrary>;
  getChainDraft(id: string): Promise<ChainDraft>;
  createChain(input: ChainCreateInput): Promise<ChainDraft>;
  updateChainDraft(id: string, patch: ChainDraftPatch): Promise<ChainDraft>;
  validateChainDraft(id: string): Promise<ChainValidationReport>;
  sendChainArchitectMessage(id: string, message: string): Promise<{ draft: ChainDraft; changeSummary?: string; pendingConfirmation?: boolean; sensitiveChanges?: string[] }>;
  confirmChainChange(id: string, approved: boolean): Promise<ChainDraft>;
  runChainTests(id: string, input?: ChainRunTestInput): Promise<ChainTestReport>;
  reviewChainTest(id: string, testCaseId: string, approved: boolean): Promise<ChainTestReport>;
  fixChainDraft(id: string, input?: ChainRunTestInput): Promise<ChainFixResult>;
  confirmChainFix(id: string): Promise<ChainVersion>;
  startChainRun(versionId: string, input: Record<string, unknown>): Promise<ChainRun>;
  getChainRun(id: string): Promise<ChainRun>;
  controlChainRun(id: string, action: "pause" | "resume" | "cancel" | "retry", confirmedBy?: string): Promise<ChainRun>;
  respondChainRun(id: string, nodeId: string, response: unknown): Promise<ChainRun>;
  submitChainRunFeedback(id: string, feedback: { category: string; comment: string }): Promise<unknown>;
  createChainDraftFromVersion(versionId: string): Promise<ChainDraft>;
  setDefaultChainVersion(chainId: string, versionId: string): Promise<ChainAsset>;
  archiveChain(chainId: string): Promise<ChainAsset>;
  deleteChain(chainId: string): Promise<{ ok: boolean }>;
  importChain(json: string): Promise<ChainAsset>;
  exportChain(chainId: string): Promise<string>;
}

interface ChainState {
  library: ChainLibrary;
  runsLimit: number;
  loading: boolean;
  error: string | null;
  notice: string | null;
  view: ChainWorkspaceView;
  stage: ChainStage;
  selectedDraftId: string | null;
  selectedRunId: string | null;
  selectedNodeId: string | null;
  inspectorOpen: boolean;
  newChainOpen: boolean;
  requestedAssetId: string | null;
  openNewChain(): void;
  closeNewChain(): void;
  requestAsset(assetId: string): void;
  clearRequestedAsset(): void;
  loadLibrary(): Promise<void>;
  loadMoreRuns(): Promise<void>;
  createChain(input: ChainCreateInput): Promise<ChainDraft>;
  openDraft(id: string): Promise<void>;
  openRun(id: string): Promise<void>;
  showLibrary(): void;
  showRuns(): void;
  setStage(stage: ChainStage): void;
  selectNode(id: string | null): void;
  setInspectorOpen(open: boolean): void;
  updateDefinition(draftId: string, definition: ChainDefinition): Promise<void>;
  updateDraft(id: string, patch: ChainDraftPatch): Promise<ChainDraft>;
  validateDraft(id: string): Promise<ChainValidationReport>;
  sendArchitectMessage(id: string, message: string): Promise<void>;
  confirmChange(id: string, approved: boolean): Promise<ChainDraft>;
  runTests(id: string, input?: ChainRunTestInput): Promise<ChainTestReport>;
  reviewTest(id: string, testCaseId: string, approved: boolean): Promise<ChainTestReport>;
  fixDraft(id: string, input?: ChainRunTestInput): Promise<ChainFixResult>;
  confirmFix(id: string): Promise<ChainVersion>;
  startRun(versionId: string, input: Record<string, unknown>): Promise<ChainRun>;
  controlRun(id: string, action: "pause" | "resume" | "cancel" | "retry", confirmedBy?: string): Promise<void>;
  respondRun(id: string, nodeId: string, response: unknown): Promise<void>;
  submitRunFeedback(id: string, feedback: { category: string; comment: string }): Promise<void>;
  createDraftFromVersion(versionId: string): Promise<ChainDraft>;
  setDefaultVersion(chainId: string, versionId: string): Promise<void>;
  archive(chainId: string): Promise<void>;
  remove(chainId: string): Promise<void>;
  importChain(json: string): Promise<void>;
  exportChain(chainId: string): Promise<string>;
  clearNotice(): void;
  handleEvent(event: { type?: string; properties?: Record<string, unknown> }): void;
}

const EMPTY_LIBRARY: ChainLibrary = { assets: [], drafts: [], versions: [], runs: [] };
const DEFAULT_RUNS_LIMIT = 100;
let libraryLoadSequence = 0;

interface ChainErrorPayload {
  message?: string;
  code?: string;
  status?: number;
  details?: unknown;
  requestId?: string;
}

/** 链路错误：保留主进程返回的 code/status/details，供 UI 精确分支 */
export class ChainRequestError extends Error {
  code?: string;
  status?: number;
  details?: unknown;
  requestId?: string;

  constructor(payload: ChainErrorPayload) {
    super(payload?.message ?? "链路请求失败");
    this.name = "ChainRequestError";
    this.code = payload?.code;
    this.status = payload?.status;
    this.details = payload?.details;
    this.requestId = payload?.requestId;
  }
}

const isErrorEnvelope = (value: unknown): value is { ok: false; error: ChainErrorPayload } =>
  Boolean(value)
  && typeof value === "object"
  && (value as { ok?: unknown }).ok === false
  && Boolean((value as { error?: unknown }).error);

const rawApi = () => window.agent as unknown as ChainApi;
const unwrap = async (promise: Promise<unknown>): Promise<any> => {
  const result = await promise;
  if (isErrorEnvelope(result)) throw new ChainRequestError(result.error);
  return result;
};
const api = (): ChainApi => ({
  listChains: (options) => unwrap(rawApi().listChains(options)),
  getChainDraft: (id) => unwrap(rawApi().getChainDraft(id)),
  createChain: (input) => unwrap(rawApi().createChain(input)),
  updateChainDraft: (id, patch) => unwrap(rawApi().updateChainDraft(id, patch)),
  validateChainDraft: (id) => unwrap(rawApi().validateChainDraft(id)),
  sendChainArchitectMessage: (id, message) => unwrap(rawApi().sendChainArchitectMessage(id, message)),
  confirmChainChange: (id, approved) => unwrap(rawApi().confirmChainChange(id, approved)),
  runChainTests: (id, input) => unwrap(rawApi().runChainTests(id, input)),
  reviewChainTest: (id, testCaseId, approved) => unwrap(rawApi().reviewChainTest(id, testCaseId, approved)),
  fixChainDraft: (id, input) => unwrap(rawApi().fixChainDraft(id, input)),
  confirmChainFix: (id) => unwrap(rawApi().confirmChainFix(id)),
  startChainRun: (versionId, input) => unwrap(rawApi().startChainRun(versionId, input)),
  getChainRun: (id) => unwrap(rawApi().getChainRun(id)),
  controlChainRun: (id, action, confirmedBy) => unwrap(rawApi().controlChainRun(id, action, confirmedBy)),
  respondChainRun: (id, nodeId, response) => unwrap(rawApi().respondChainRun(id, nodeId, response)),
  submitChainRunFeedback: (id, feedback) => unwrap(rawApi().submitChainRunFeedback(id, feedback)),
  createChainDraftFromVersion: (versionId) => unwrap(rawApi().createChainDraftFromVersion(versionId)),
  setDefaultChainVersion: (chainId, versionId) => unwrap(rawApi().setDefaultChainVersion(chainId, versionId)),
  archiveChain: (chainId) => unwrap(rawApi().archiveChain(chainId)),
  deleteChain: (chainId) => unwrap(rawApi().deleteChain(chainId)),
  importChain: (json) => unwrap(rawApi().importChain(json)),
  exportChain: (chainId) => unwrap(rawApi().exportChain(chainId)),
});
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function mergeRun(runs: ChainRun[], run: ChainRun): ChainRun[] {
  const exists = runs.some((item) => item.id === run.id);
  return exists ? runs.map((item) => item.id === run.id ? run : item) : [run, ...runs];
}

function mergeDraft(drafts: ChainDraft[], draft: ChainDraft): ChainDraft[] {
  const exists = drafts.some((item) => item.id === draft.id);
  return exists ? drafts.map((item) => item.id === draft.id ? draft : item) : [draft, ...drafts];
}

export const useChains = create<ChainState>()((set, get) => ({
  library: EMPTY_LIBRARY,
  runsLimit: DEFAULT_RUNS_LIMIT,
  loading: false,
  error: null,
  notice: null,
  view: "library",
  stage: "design",
  selectedDraftId: null,
  selectedRunId: null,
  selectedNodeId: null,
  inspectorOpen: true,
  newChainOpen: false,
  requestedAssetId: null,

  openNewChain() {
    set({ view: "library", newChainOpen: true });
  },

  closeNewChain() {
    set({ newChainOpen: false });
  },

  requestAsset(assetId) {
    set({ view: "library", requestedAssetId: assetId, selectedRunId: null, selectedDraftId: null });
  },

  clearRequestedAsset() {
    set({ requestedAssetId: null });
  },

  async loadLibrary() {
    const requestId = ++libraryLoadSequence;
    set({ loading: true, error: null });
    try {
      const library = await api().listChains({ runsLimit: get().runsLimit });
      if (requestId !== libraryLoadSequence) return;
      set({ library, loading: false });
    } catch (error) {
      if (requestId !== libraryLoadSequence) return;
      set({ loading: false, error: messageOf(error) });
    }
  },

  async loadMoreRuns() {
    set((state) => ({ runsLimit: state.runsLimit + DEFAULT_RUNS_LIMIT }));
    await get().loadLibrary();
  },

  async createChain(input) {
    set({ error: null, notice: null });
    try {
      const draft = await api().createChain(input);
      set((state) => ({
        library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) },
        selectedDraftId: draft.id,
        selectedRunId: null,
        selectedNodeId: null,
        view: "design",
        stage: "design",
        notice: "临时链路已创建，测试通过后才能固定",
      }));
      return draft;
    } catch (error) {
      // 生成可能在中途失败，但草稿已经落库；重新拉一次库，让用户能继续设计而不是只看到错误。
      await get().loadLibrary();
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async openDraft(id) {
    set({ selectedDraftId: id, selectedRunId: null, selectedNodeId: null, view: "design", stage: "design" });
    try {
      const draft = await api().getChainDraft(id);
      set((state) => ({ library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) } }));
    } catch (error) {
      set({ error: messageOf(error) });
    }
  },

  async openRun(id) {
    set({ selectedRunId: id, selectedDraftId: null, view: "run" });
    try {
      const run = await api().getChainRun(id);
      set((state) => ({ library: { ...state.library, runs: mergeRun(state.library.runs, run) } }));
    } catch (error) {
      set({ error: messageOf(error) });
    }
  },

  showLibrary() {
    set({ view: "library", selectedDraftId: null, selectedRunId: null, selectedNodeId: null });
  },

  showRuns() {
    set({ view: "runs", selectedDraftId: null, selectedRunId: null, selectedNodeId: null });
  },

  setStage(stage) {
    set({ stage });
  },

  selectNode(id) {
    set({ selectedNodeId: id, inspectorOpen: id !== null });
  },

  setInspectorOpen(inspectorOpen) {
    set({ inspectorOpen });
  },

  async updateDefinition(draftId, definition) {
    const previous = get().library.drafts.find((draft) => draft.id === draftId);
    if (!previous) return;
    const optimistic = { ...previous, definition, updatedAt: new Date().toISOString() };
    set((state) => ({ library: { ...state.library, drafts: mergeDraft(state.library.drafts, optimistic) } }));
    try {
      const draft = await api().updateChainDraft(draftId, { definition });
      set((state) => ({ library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) } }));
    } catch (error) {
      set((state) => ({ library: { ...state.library, drafts: mergeDraft(state.library.drafts, previous) }, error: messageOf(error) }));
      throw error;
    }
  },

  async updateDraft(id, patch) {
    const draft = await api().updateChainDraft(id, patch);
    set((state) => ({ library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) } }));
    return draft;
  },

  async validateDraft(id) {
    const report = await api().validateChainDraft(id);
    set((state) => ({
      library: {
        ...state.library,
        drafts: state.library.drafts.map((draft) => draft.id === id ? { ...draft, validationReport: report } : draft),
      },
    }));
    return report;
  },

  async sendArchitectMessage(id, message) {
    set({ error: null, notice: null });
    try {
      const result = await api().sendChainArchitectMessage(id, message);
      set((state) => ({
        library: { ...state.library, drafts: mergeDraft(state.library.drafts, result.draft) },
        notice: result.changeSummary ?? "架构师已更新链路",
      }));
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async confirmChange(id, approved) {
    set({ error: null, notice: null });
    try {
      const draft = await api().confirmChainChange(id, approved);
      set((state) => ({
        library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) },
        notice: approved ? "敏感变更已应用" : "已取消敏感变更",
      }));
      return draft;
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async runTests(id, input) {
    set({ error: null, notice: null });
    try {
      const report = await api().runChainTests(id, input);
      set((state) => ({
        stage: "test",
        notice: report.eligibleToFix ? "全部验收通过，等待你确认固定" : "测试未通过，查看报告后让架构师修复",
        library: {
          ...state.library,
          drafts: state.library.drafts.map((draft) => draft.id === id
            ? { ...draft, testReports: [report, ...draft.testReports.filter((item) => item.id !== report.id)] }
            : draft),
        },
      }));
      return report;
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async reviewTest(id, testCaseId, approved) {
    set({ error: null, notice: null });
    try {
      const report = await api().reviewChainTest(id, testCaseId, approved);
      set((state) => ({
        notice: approved ? "人工抽检已记录，测试报告已更新" : "人工抽检未通过，测试报告已更新",
        library: {
          ...state.library,
          drafts: state.library.drafts.map((draft) => draft.id === id
            ? { ...draft, testReports: [report, ...draft.testReports.filter((item) => item.id !== report.id)] }
            : draft),
        },
      }));
      return report;
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async fixDraft(id, input) {
    set({ error: null, notice: null });
    try {
      const result = await api().fixChainDraft(id, input);
      set((state) => ({
        library: { ...state.library, drafts: mergeDraft(state.library.drafts, result.draft) },
        stage: result.report.eligibleToFix ? "fix" : "test",
        notice: result.report.eligibleToFix ? "修复后验收通过，等待你确认固定" : "修复完成，仍有未通过项",
      }));
      return result;
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async confirmFix(id) {
    set({ error: null, notice: null });
    try {
      const version = await api().confirmChainFix(id);
      await get().loadLibrary();
      set({ view: "library", selectedDraftId: null, notice: `已固定为 v${version.versionNo}，后续修改会创建新草稿` });
      return version;
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async startRun(versionId, input) {
    set({ error: null, notice: null });
    try {
      const run = await api().startChainRun(versionId, input);
      set((state) => ({
        selectedRunId: run.id,
        selectedDraftId: null,
        view: "run",
        library: { ...state.library, runs: mergeRun(state.library.runs, run) },
      }));
      return run;
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async controlRun(id, action, confirmedBy) {
    try {
      const run = await api().controlChainRun(id, action, confirmedBy);
      set((state) => ({ library: { ...state.library, runs: mergeRun(state.library.runs, run) } }));
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async respondRun(id, nodeId, response) {
    try {
      const run = await api().respondChainRun(id, nodeId, response);
      set((state) => ({ library: { ...state.library, runs: mergeRun(state.library.runs, run) } }));
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async submitRunFeedback(id, feedback) {
    try {
      await api().submitChainRunFeedback(id, feedback);
      set({ notice: "反馈已记录到本次运行" });
    } catch (error) {
      set({ error: messageOf(error) });
      throw error;
    }
  },

  async createDraftFromVersion(versionId) {
    const draft = await api().createChainDraftFromVersion(versionId);
    set((state) => ({
      library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) },
      selectedDraftId: draft.id,
      selectedRunId: null,
      view: "design",
      stage: "design",
    }));
    return draft;
  },

  async setDefaultVersion(chainId, versionId) {
    const asset = await api().setDefaultChainVersion(chainId, versionId);
    set((state) => ({
      library: { ...state.library, assets: state.library.assets.map((item) => item.id === asset.id ? asset : item) },
      notice: "默认版本已切换",
    }));
  },

  async archive(chainId) {
    const asset = await api().archiveChain(chainId);
    set((state) => ({
      library: { ...state.library, assets: state.library.assets.map((item) => item.id === asset.id ? asset : item) },
      notice: "链路已归档，运行记录仍保留",
    }));
  },

  async remove(chainId) {
    await api().deleteChain(chainId);
    await get().loadLibrary();
    set({ notice: "链路已删除，历史运行和产物仍保留" });
  },

  async importChain(json) {
    await api().importChain(json);
    await get().loadLibrary();
    set({ notice: "链路已导入" });
  },

  async exportChain(chainId) {
    return api().exportChain(chainId);
  },

  clearNotice() {
    set({ notice: null });
  },

  handleEvent(event) {
    const payload = (event.properties ?? {}) as {
      type?: string;
      run?: ChainRun;
      draft?: ChainDraft;
      event?: { type?: string; run?: ChainRun; draft?: ChainDraft };
    };
    const type = event.type ?? payload.type ?? payload.event?.type;
    if (type?.startsWith("chain.")) {
      libraryLoadSequence += 1;
      set({ loading: false });
    }
    if (type === "chain.run.updated") {
      const run = payload.run ?? payload.event?.run;
      if (run) set((state) => ({ library: { ...state.library, runs: mergeRun(state.library.runs, run) } }));
      return;
    }
    if (type === "chain.draft.updated") {
      const draft = payload.draft ?? payload.event?.draft;
      if (draft) set((state) => ({ library: { ...state.library, drafts: mergeDraft(state.library.drafts, draft) } }));
      return;
    }
    if (type?.startsWith("chain.")) void get().loadLibrary();
  },
}));

export const selectActiveRun = (state: ChainState): ChainRun | null =>
  state.selectedRunId ? state.library.runs.find((run) => run.id === state.selectedRunId) ?? null : null;

export const selectSelectedDraft = (state: ChainState): ChainDraft | null =>
  state.selectedDraftId ? state.library.drafts.find((draft) => draft.id === state.selectedDraftId) ?? null : null;

export const isNodeActive = (status: ChainNodeStatus) =>
  ["running", "waiting_input", "waiting_permission", "paused"].includes(status);
