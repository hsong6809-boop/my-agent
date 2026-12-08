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
import type {
  SessionInfo,
  RecentFile,
  OpenedFile,
  ExpertSummary,
  ExpertDefinition,
  ExpertPreview,
  ExpertTeamSummary,
  ExpertUsageMap,
  ExpertVersion,
  ExpertMarketSource,
  ExpertMarketCatalog,
  ExpertMarketOperation,
} from "./types";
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

export interface UserProfile {
  version: number;
  name: string;
  preferredName: string;
  language: string;
  tone: string;
  timezone: string;
  os: string;
  shell: string;
  preferredModels: string[];
  conventions: string[];
  commonProjects: string[];
  notes: string[];
  updatedAt: string | null;
}

export type ProjectAgentsWriteMode = "merge" | "replace";

export interface ProjectAgentsPreview {
  path: string;
  filename: string;
  exists: boolean;
  current: string | null;
  draft: string;
  /** 默认「合并写入」真正会落盘的内容：draft 落在 lian:auto 区块内，current 手写部分保留 */
  merged: string;
  /** unified 文本：逐行 `+` / `-` / 空格 前缀，最多 400 行，超出带截断提示行（current → merged） */
  diff: string;
  facts: {
    name: string;
    languages: string[];
    frameworks: string[];
    topDirs: string[];
    scripts: string[];
    packageManager: string;
    hasAgents: boolean;
    hasReadme: boolean;
  };
}

export interface ProjectAgentsWriteResult {
  path: string;
  written: boolean;
  bytes: number;
  /** 时间戳备份文件路径（`AGENTS.md.bak-YYYYMMDD-HHmmss`），首次写入为 null */
  backup: string | null;
  mode: ProjectAgentsWriteMode;
  created: boolean;
}

/** 提示词播种状态：单个 prompt 文件的哈希与来源（builtin = 与内置一致，user = 用户编辑过） */
export interface PromptFileInfo {
  sha256: string;
  source: "builtin" | "user";
  /** 首次播种时标记来源，避免把内置文件误判成用户编辑 */
  seededFrom?: "builtin";
}

/** 提示词版本与冲突信息（prompts:info / prompts:reload） */
export interface PromptInfo {
  name: string;
  /** 当前生效版本；有用户编辑时为 `<builtinVersion>+local` */
  version: string;
  dir: string;
  hashes: Record<string, string>;
  builtinVersion: string;
  effectiveVersion: string;
  files: Record<string, PromptFileInfo>;
  /** 有用户编辑且与内置版本不一致时为 true，内置新版另存为 <name>.upstream-<version> */
  conflict: boolean;
}

export interface AgentMeta {
  projectDir: string;
  projectId?: string | null;
  dev: boolean;
  enginePort?: number;
}

/** 手机配对：一次性配对码 + 二维码内容（v2 含 HTTPS scheme 与证书指纹） */
export interface MobilePairing {
  pairId: string;
  code: string;
  expiresAt: number;
  qr: string;
  host: string;
  port: number;
  name: string;
  scheme?: string;
  certificateSha256?: string | null;
  /** 远程/组网地址（Tailscale、ZeroTier 等）；配对二维码同时携带 */
  remoteHost?: string | null;
  remotePort?: number | null;
  warning?: string;
}

export interface MobileDevice {
  id: string;
  name: string;
  createdAt: string;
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

/** Workflow MVP：静态 DAG 定义与运行（结构由主进程 workflows/models 校验） */
export interface WorkflowNodeInput {
  stepId: string;
  path: string;
  alias?: string;
}

export interface WorkflowNode {
  id: string;
  title: string;
  agentName: string;
  prompt: string;
  dependsOn?: string[];
  inputFrom?: WorkflowNodeInput[];
  retry?: { maxAttempts: number; backoffMs?: number; maxBackoffMs?: number };
  timeoutMs?: number;
  budget?: { maxSteps?: number; maxTokens?: number; maxCostUsd?: number };
  idempotencyKey?: string;
  outputSchema?: Record<string, unknown>;
}

export interface WorkflowDefinition {
  schemaVersion: number;
  id: string;
  projectId: string;
  name: string;
  description?: string;
  version: number;
  status: "draft" | "active" | "archived";
  nodes: WorkflowNode[];
  budget: {
    maxSteps: number;
    maxDurationMs: number;
    maxTokens: number;
    maxCostUsd: number;
    maxParallel: number;
  };
  maxInputBytes: number;
  failFast: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowRunNode {
  nodeId: string;
  status: string;
  attempt: number;
  launchKey: string | null;
  childTaskId: string | null;
  childSessionId: string | null;
  error: { code: string; message: string } | null;
  usage?: { steps?: number; totalTokens?: number; costUsd?: number };
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WorkflowRun {
  schemaVersion: number;
  id: string;
  definitionId: string;
  definitionVersion: number;
  projectId: string;
  status:
    | "queued"
    | "running"
    | "recovering"
    | "needs_confirmation"
    | "succeeded"
    | "failed"
    | "cancelled";
  input: Record<string, unknown>;
  deadlineAt: string;
  nodes: WorkflowRunNode[];
  eventSeq: number;
  createdAt: string;
  updatedAt: string;
  error: { code: string; message: string } | null;
}

export interface WorkflowEvent {
  seq: number;
  runId: string;
  type: string;
  at: string;
  node?: { nodeId: string } | null;
}

/** 启动进度：阶段快照（app.startup 事件 / app:startup-status） */
export interface StartupPhaseSnapshot {
  phase: string;
  status: "pending" | "running" | "succeeded" | "failed" | "degraded" | "skipped";
  error: { code: string; message: string; retryable: boolean } | null;
}

export interface StartupSnapshot {
  attemptId: string | null;
  seq: number;
  projectId: string | null;
  phase: string | null;
  status: "idle" | "pending" | "running" | "succeeded" | "failed" | "degraded" | "skipped";
  error: { code: string; message: string; retryable: boolean } | null;
  startedAt: number | null;
  deadlineAt: number | null;
  phases: StartupPhaseSnapshot[];
}

/** 技能市场（官方源试点）：脱敏摘要，不含源 URL */
export interface SkillMarketSource {
  id: string;
  keyId: string | null;
  lastSequence?: number;
}

export interface SkillMarketSkill {
  id: string;
  name: string;
  description: string;
  revoked: boolean;
  versions: Array<{ version: string; sha256: string; sizeBytes: number; revoked: boolean }>;
}

export interface SkillMarketCatalog {
  schemaVersion: number;
  sourceId: string;
  keyId: string;
  keyFingerprint: string;
  sequence: number;
  issuedAt: string;
  revocations: Array<{ type: string; skillId: string; version?: string }>;
  skills: SkillMarketSkill[];
}

export interface SkillMarketOperation {
  operationId: string;
  kind: "install" | "update" | "rollback" | "uninstall";
  sourceId: string | null;
  skillId: string;
  fromVersion?: string | null;
  toVersion?: string | null;
  phase: string;
  committed: boolean;
  error: { code: string; message: string; retryable?: boolean } | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentBridge {
  meta(): Promise<AgentMeta>;
  /** 引擎（opencode serve）就绪时 resolve */
  ready(): Promise<EngineReady>;
  startupStatus(): Promise<StartupSnapshot | null>;
  /** 真正的启动重试：返回当前快照，进度走 app.startup 事件 */
  retryStartup(): Promise<StartupSnapshot | null>;
  /** 跨项目全量会话（读 opencode.db，失败降级 sidecar 扇出） */
  listAllSessions(): Promise<{
    ok: boolean;
    sessions?: SessionInfo[];
    source?: string;
  }>;
  /** 当前项目内可预览的最近文件 */
  listRecentFiles(limit?: number): Promise<RecentFile[]>;
  /** 打开一个文件供预览；失败时返回 { ok: false, data } 形态 */
  openFile(path: string): Promise<{ ok: boolean; file?: OpenedFile; data?: unknown; status?: number }>;
  /** 用系统默认程序打开（路径必须位于项目内） */
  openFileExternal(path: string): Promise<{ ok: boolean }>;
  /** 用系统浏览器打开 http/https 链接 */
  openExternal(url: string): Promise<{ ok: boolean }>;
  /** 主进程请求把链接交给内置浏览器；返回取消订阅函数 */
  onBrowserOpen(callback: (url: string) => void): () => void;
  /** 把 webview 的 guest webContents 交给主进程，模型工具据此操作页面 */
  attachBrowser(webContentsId: number): Promise<{ ok: boolean }>;
  /** 回复高风险工具审批 */
  replyToolApproval(id: string, approved: boolean): Promise<{ ok: boolean }>;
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
    acceptanceCriteria?: string[];
    maxReplans?: number;
    budget?: TaskRecord["budget"];
    trigger?: TaskRecord["trigger"];
  }): Promise<TaskRecord>;
  pauseTask(id: string): Promise<TaskRecord>;
  resumeTask(id: string, confirmRecovery?: boolean): Promise<TaskRecord>;
  cancelTask(id: string): Promise<TaskRecord>;
  decideTask(id: string, action: "approve" | "reject", body?: { permissionId?: string; response?: "once" | "always"; confirmRecovery?: boolean }): Promise<TaskRecord>;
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

  getProfile(): Promise<UserProfile>;
  saveProfile(patch: Partial<UserProfile>): Promise<UserProfile>;
  previewProjectAgents(projectId?: string): Promise<ProjectAgentsPreview>;
  saveProjectAgents(
    projectId: string | undefined,
    content: string,
    mode?: ProjectAgentsWriteMode,
  ): Promise<ProjectAgentsWriteResult>;
  getPromptInfo(): Promise<PromptInfo>;
  /** 重新加载提示词并重启活动 sidecar，返回新的 PromptInfo */
  reloadPrompts(): Promise<PromptInfo>;

  listMcpServers(): Promise<McpServerStatus[]>;
  saveMcpServer(config: McpServerConfig): Promise<McpServerStatus[]>;
  deleteMcpServer(name: string): Promise<McpServerStatus[]>;
  toggleMcpServer(name: string, disabled: boolean): Promise<McpServerStatus[]>;
  reconnectMcpServer(name: string): Promise<McpServerStatus[]>;

  listSkills(): Promise<SkillRecord[]>;
  saveSkill(skill: Partial<SkillRecord> & { name: string; content: string }): Promise<SkillRecord[]>;
  deleteSkill(name: string): Promise<SkillRecord[]>;
  runSkill(name: string, args?: string): Promise<{ ok: boolean; sessionId?: string }>;

  listSkillMarketSources(): Promise<{ enabled: boolean; sources: SkillMarketSource[] }>;
  listSkillMarketCatalog(sourceId: string): Promise<SkillMarketCatalog>;
  getSkillMarketContent(input: { sourceId: string; skillId: string; version: string }): Promise<{ content: string; sha256: string; sizeBytes: number; keyId: string }>;
  installMarketSkill(input: { sourceId: string; skillId: string; version: string; operationId?: string }): Promise<SkillMarketOperation>;
  updateMarketSkill(input: { sourceId: string; skillId: string; operationId?: string }): Promise<SkillMarketOperation>;
  getSkillMarketOperation(operationId: string): Promise<SkillMarketOperation>;
  rollbackSkill(input: { skillId: string; version: string; operationId?: string }): Promise<SkillMarketOperation>;
  uninstallSkill(input: { skillId: string; operationId?: string }): Promise<SkillMarketOperation>;

  listExperts(): Promise<ExpertSummary[]>;
  getExpert(id: string): Promise<ExpertDefinition>;
  saveExpert(input: Partial<ExpertDefinition> & { id: string; name: string }): Promise<ExpertDefinition>;
  deleteExpert(id: string): Promise<boolean>;
  setExpertEnabled(id: string, enabled: boolean): Promise<ExpertDefinition>;
  previewExpert(id: string): Promise<ExpertPreview>;
  importExpert(json: string): Promise<ExpertDefinition>;
  exportExpert(id: string): Promise<string>;
  listExpertVersions(id: string): Promise<ExpertVersion[]>;
  rollbackExpert(id: string, version: string): Promise<ExpertDefinition>;
  getSessionAgent(sessionId: string): Promise<string | null>;
  listSessionAgents(): Promise<Record<string, string>>;
  bindSessionAgent(sessionId: string, agentName: string | null): Promise<string | null>;
  getExpertUsage(): Promise<ExpertUsageMap>;
  listExpertTeams(): Promise<ExpertTeamSummary[]>;
  getExpertTeam(id: string): Promise<ExpertTeamSummary>;
  saveExpertTeam(input: Partial<ExpertTeamSummary> & { id: string; name: string; leaderExpertId: string }): Promise<ExpertTeamSummary>;
  deleteExpertTeam(id: string): Promise<boolean>;
  setExpertTeamEnabled(id: string, enabled: boolean): Promise<ExpertTeamSummary>;
  getExpertMarketSources(): Promise<{ enabled: boolean; sources: ExpertMarketSource[] }>;
  getExpertMarketCatalog(sourceId: string): Promise<ExpertMarketCatalog>;
  installMarketExpert(input: { sourceId: string; expertId: string; version: string }): Promise<ExpertMarketOperation>;
  updateMarketExpert(input: { sourceId: string; expertId: string }): Promise<ExpertMarketOperation>;
  getExpertMarketOperation(operationId: string): Promise<ExpertMarketOperation>;
  rollbackMarketExpert(input: { expertId: string; version: string }): Promise<ExpertMarketOperation>;
  uninstallMarketExpert(input: { expertId: string }): Promise<ExpertMarketOperation>;

  listSubagents(): Promise<SubagentInfo[]>;
  listSubagentRuns(): Promise<SubagentRun[]>;
  delegateTask(input: { parentTaskId?: string; parentSessionId: string; agentName: string; prompt: string }): Promise<SubagentRun>;
  cancelSubagent(id: string): Promise<SubagentRun>;

  listWorkflows(): Promise<{ enabled: boolean; definitions: WorkflowDefinition[]; runs: WorkflowRun[] }>;
  createWorkflow(input: Partial<WorkflowDefinition> & { projectId: string; name: string; nodes: WorkflowNode[] }): Promise<WorkflowDefinition>;
  updateWorkflow(id: string, patch: Partial<WorkflowDefinition>, options?: { expectedVersion?: number; expectedStatus?: string }): Promise<WorkflowDefinition>;
  archiveWorkflow(id: string, options?: { expectedVersion?: number; expectedStatus?: string }): Promise<WorkflowDefinition>;
  startWorkflow(definitionId: string, input?: Record<string, unknown>): Promise<WorkflowRun>;
  getWorkflowRun(runId: string, afterSeq?: number): Promise<{ run: WorkflowRun; events: WorkflowEvent[] }>;
  cancelWorkflow(runId: string): Promise<WorkflowRun>;
  retryWorkflow(runId: string): Promise<WorkflowRun>;
  confirmWorkflow(runId: string): Promise<WorkflowRun>;
  listWorkflowEvents(runId: string, afterSeq?: number): Promise<{ run: WorkflowRun; events: WorkflowEvent[] }>;

  getMetrics(): Promise<MetricsSnapshot>;
  getSettings(): Promise<Record<string, unknown>>;
  saveSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  configureRemoteAccess(settings: RemoteAccessSettings): Promise<RemoteAccessSettings & {
    port: number;
    token?: string;
    approvalToken?: string;
    scheme?: string;
    certificateSha256?: string | null;
    warning?: string;
  }>;
  /** 发起手机配对（需先启用局域网远程访问） */
  startMobilePairing(options?: { allowWrites?: boolean }): Promise<MobilePairing & { accessMode: "read-only" | "read-write" }>;
  listMobileDevices(): Promise<{ devices: MobileDevice[] }>;
  revokeMobileDevice(id: string): Promise<{ ok: boolean }>;
  checkForUpdates(): Promise<{ ok: boolean; status?: unknown; error?: string; reason?: string }>;
  exportData(): Promise<{ ok: boolean; filePath?: string; canceled?: boolean; error?: string }>;
  deleteData(scope: "task" | "memory" | "session" | "logs", id?: string): Promise<{ ok: boolean; deleted?: number }>;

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
