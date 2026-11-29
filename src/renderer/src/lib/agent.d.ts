import type {
  MemoryEntry,
  MemorySearchResult,
  MemoryStatus,
  McpServerConfig,
  McpServerStatus,
  MetricsSnapshot,
  RemoteAccessSettings,
  SkillRecord,
  SubagentInfo,
  SubagentRun,
  TaskRecord,
} from "./runtime-types";
import type { SessionInfo } from "./types";
import type {
  ChainAsset,
  ChainCreateInput,
  ChainDraft,
  ChainDraftPatch,
  ChainFixResult,
  ChainLibrary,
  ChainRun,
  ChainRunTestInput,
  ChainTestReport,
  ChainValidationReport,
  ChainVersion,
} from "./chain-types";

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  createdAt: number;
  lastOpenedAt: number;
  lastSessionId?: string;
  /** 系统内置项目（工作台）：置顶展示，不走普通项目管理 */
  system?: boolean;
  /** 目录是否还存在，由主进程实时检测 */
  exists?: boolean;
}

export interface ProjectListResult {
  projects: ProjectRecord[];
  activeProjectId: string | null;
  connected?: boolean;
}

export interface AgentMeta {
  projectDir: string;
  projectId?: string | null;
  dev: boolean;
  enginePort?: number;
}

export type ApiResult<T = unknown> = {
  ok: boolean;
  status: number;
  data: T;
};

export type EngineReady = { ok: boolean; error?: string };

/** activate / open 成功时返回的快照；失败走抛错（IPC invoke reject） */
export interface SwitchSnapshot {
  ok: boolean;
  project: ProjectRecord | null;
  connected?: boolean;
}

export interface AgentBridge {
  meta(): Promise<AgentMeta>;
  /** 引擎（opencode serve）就绪时 resolve */
  ready(): Promise<EngineReady>;
  /** 跨项目全量会话（读 opencode.db，失败降级 sidecar 扇出） */
  listAllSessions(): Promise<{
    ok: boolean;
    sessions?: SessionInfo[];
    source?: string;
  }>;
  /** 同步窗口底色与标题栏按钮配色 */
  setTheme(dark: boolean): Promise<{ ok: boolean }>;
  /** 弹保存对话框写文件 */
  exportFile(
    filename: string,
    content: string,
  ): Promise<{ ok: boolean; filePath?: string; canceled?: boolean; error?: string }>;
  /** 项目注册表 */
  listProjects(): Promise<ProjectListResult>;
  openProject(dir: string): Promise<SwitchSnapshot>;
  activateProject(id: string): Promise<SwitchSnapshot>;
  updateProject(
    id: string,
    patch: { name?: string; pinned?: boolean },
  ): Promise<{ ok: boolean; project?: ProjectRecord }>;
  removeProject(id: string): Promise<{ ok: boolean }>;
  markProjectSession(id: string, sessionId: string | null): Promise<{ ok: boolean }>;
  pickProjectDir(): Promise<{ ok: boolean; dir?: string; canceled?: boolean }>;
  request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<ApiResult<T>>;
  get<T = unknown>(path: string): Promise<ApiResult<T>>;
  post<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>>;
  del<T = unknown>(path: string): Promise<ApiResult<T>>;
  /** 订阅引擎事件流；返回取消订阅函数 */
  onEvent(cb: (payload: unknown) => void): () => void;

  listTasks(): Promise<TaskRecord[]>;
  createTask(input: {
    projectId: string;
    title: string;
    goal: string;
    budget?: TaskRecord["budget"];
    trigger?: TaskRecord["trigger"];
  }): Promise<TaskRecord>;
  pauseTask(id: string): Promise<TaskRecord>;
  resumeTask(id: string, confirmRecovery?: boolean): Promise<TaskRecord>;
  cancelTask(id: string): Promise<TaskRecord>;
  deleteTask(id: string): Promise<{ ok: boolean }>;

  memoryStatus(): Promise<MemoryStatus>;
  listMemories(): Promise<MemoryEntry[]>;
  searchMemories(query: string, options?: { projectId?: string; agentId?: string; topK?: number }): Promise<MemorySearchResult[]>;
  createMemory(input: Partial<MemoryEntry> & { content: string }): Promise<MemoryEntry>;
  updateMemory(id: string, patch: Partial<MemoryEntry>): Promise<MemoryEntry>;
  deleteMemory(id: string): Promise<{ ok: boolean }>;
  reindexMemories(): Promise<{ ok: boolean; indexed: number }>;
  listMemorySources(): Promise<Array<{ id: string; uri: string; title: string; sourceType: string; updatedAt: number }>>;
  indexMemorySource(input: { type: "directory" | "url"; path?: string; url?: string }): Promise<{ ok: boolean; indexed: number; skipped: number }>;

  listMcpServers(): Promise<McpServerStatus[]>;
  saveMcpServer(config: McpServerConfig): Promise<McpServerStatus[]>;
  deleteMcpServer(name: string): Promise<McpServerStatus[]>;
  toggleMcpServer(name: string, disabled: boolean): Promise<McpServerStatus[]>;
  reconnectMcpServer(name: string): Promise<McpServerStatus[]>;

  listSkills(): Promise<SkillRecord[]>;
  saveSkill(skill: Partial<SkillRecord> & { name: string; content: string }): Promise<SkillRecord[]>;
  deleteSkill(name: string): Promise<SkillRecord[]>;
  runSkill(name: string, args?: string): Promise<{ ok: boolean; sessionId?: string }>;

  listSubagents(): Promise<SubagentInfo[]>;
  listSubagentRuns(): Promise<SubagentRun[]>;
  delegateTask(input: { parentTaskId?: string; parentSessionId: string; agentName: string; prompt: string }): Promise<SubagentRun>;
  cancelSubagent(id: string): Promise<SubagentRun>;

  getMetrics(): Promise<MetricsSnapshot>;
  getSettings(): Promise<Record<string, unknown>>;
  saveSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  configureRemoteAccess(settings: RemoteAccessSettings): Promise<RemoteAccessSettings & { port: number; token?: string }>;
  checkForUpdates(): Promise<{ ok: boolean; status?: unknown; error?: string; reason?: string }>;
  exportData(): Promise<{ ok: boolean; filePath?: string; canceled?: boolean; error?: string }>;
  deleteData(scope: "task" | "memory" | "session" | "logs", id?: string): Promise<{ ok: boolean; deleted?: number }>;

  listChains(): Promise<ChainLibrary>;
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
  controlChainRun(id: string, action: "pause" | "resume" | "cancel" | "retry"): Promise<ChainRun>;
  respondChainRun(id: string, nodeId: string, response: unknown): Promise<ChainRun>;
  submitChainRunFeedback(id: string, feedback: { category: string; comment: string }): Promise<{ id: string; category: string; comment: string; createdAt: string }>;
  createChainDraftFromVersion(versionId: string): Promise<ChainDraft>;
  setDefaultChainVersion(chainId: string, versionId: string): Promise<ChainAsset>;
  archiveChain(chainId: string): Promise<ChainAsset>;
  deleteChain(chainId: string): Promise<{ ok: boolean }>;
  importChain(json: string): Promise<ChainAsset>;
  exportChain(chainId: string): Promise<string>;
}

declare global {
  interface Window {
    agent: AgentBridge;
  }
}
