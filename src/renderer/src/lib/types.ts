/** opencode 引擎的数据形状，按实测 payload 定义 */

export type MessageRole = "user" | "assistant";

export interface MessageTime {
  created: number;
  completed?: number;
}

export interface TokenUsage {
  total?: number;
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/** /config/providers 里每个模型带的限额信息（实测存在） */
export interface ModelLimit {
  context?: number;
  input?: number;
  output?: number;
}

export interface MessageInfo {
  id: string;
  sessionID: string;
  role: MessageRole;
  parentID?: string;
  time: MessageTime;
  modelID?: string;
  providerID?: string;
  mode?: string;
  agent?: string;
  cost?: number;
  tokens?: TokenUsage;
  finish?: string;
  error?: unknown;
}

export interface SessionInfo {
  id: string;
  slug?: string;
  title?: string;
  directory?: string;
  parentID?: string;
  time?: { created: number; updated: number };
  summary?: { additions: number; deletions: number; files: number };
}

export interface TextPart {
  id: string;
  type: "text";
  text: string;
  time?: { start: number; end?: number };
  synthetic?: boolean;
}

export interface ReasoningPart {
  id: string;
  type: "reasoning";
  text: string;
  time?: { start: number; end?: number };
}

export type ToolStatus = "pending" | "running" | "completed" | "error";

export interface ToolState {
  status: ToolStatus;
  input?: Record<string, unknown>;
  output?: string;
  title?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  time?: { start: number; end?: number };
}

export interface ToolPart {
  id: string;
  type: "tool";
  tool: string;
  callID?: string;
  state: ToolState;
}

export interface StepPart {
  id: string;
  type: "step-start" | "step-finish";
  snapshot?: string;
  reason?: string;
  cost?: number;
  tokens?: TokenUsage;
}

export interface FilePart {
  id: string;
  type: "file";
  mime?: string;
  filename?: string;
  url?: string;
}

/** 子会话（task 工具派生出来的并行 agent） */
export interface SubtaskPart {
  id: string;
  type: "subtask";
  prompt?: string;
  description?: string;
  agent?: string;
}

/** 切换 agent 的标记 */
export interface AgentPart {
  id: string;
  type: "agent";
  name?: string;
  source?: unknown;
}

/** 一次文件改动的快照 */
export interface PatchPart {
  id: string;
  type: "patch";
  hash?: string;
  files?: string[];
}

export interface UnknownPart {
  id: string;
  type: string;
  [key: string]: unknown;
}

export type Part =
  | TextPart
  | ReasoningPart
  | ToolPart
  | StepPart
  | FilePart
  | SubtaskPart
  | AgentPart
  | PatchPart
  | UnknownPart;

export interface Message {
  info: MessageInfo;
  parts: Part[];
}

/**
 * permission.asked 的真实结构（实测）：
 *   properties: { id, sessionID, permission, patterns, always, metadata, tool }
 * 注意 permission 是字符串（如 "bash"），不是对象。
 */
export interface PermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  always?: string[];
  metadata?: Record<string, unknown>;
  tool?: { messageID?: string; callID?: string };
}

export interface TodoItem {
  id?: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: string;
}

/** 引擎事件。type 为 "engine.connection" 的是主进程合成的连接状态事件 */
export interface EngineEvent {
  type: string;
  properties?: Record<string, any>;
}

/* ---------- 各工具的 state 结构（按实测 payload 定义） ---------- */

export interface BashToolInput {
  command: string;
  timeout?: number;
  workdir?: string;
  description?: string;
}

export interface BashMetadata {
  output?: string;
  exit?: number;
  description?: string;
  truncated?: boolean;
}

export interface PatchFile {
  filePath: string;
  relativePath: string;
  /** 实测见到 "add"；猜测还有 "update" / "delete" */
  type: "add" | "update" | "delete" | string;
  diff: string;
  before: string;
  after: string;
  additions: number;
  deletions: number;
}

export interface PatchMetadata {
  diff?: string;
  files?: PatchFile[];
  diagnostics?: Record<string, unknown>;
  truncated?: boolean;
}

export interface ReadToolInput {
  filePath: string;
  offset?: number;
  limit?: number;
}

export interface ReadMetadata {
  preview?: string;
  truncated?: boolean;
}

export interface TodoWriteInput {
  todos: TodoItem[];
}

export interface TodoWriteMetadata {
  todos?: TodoItem[];
  truncated?: boolean;
}

export interface TodoUpdatedEvent {
  sessionID: string;
  todos: TodoItem[];
}

export interface SessionDiffEntry {
  file: string;
  before: string;
  after: string;
  additions: number;
  deletions: number;
  status: string;
}

/** /agent 返回的 agent 定义 */
export interface AgentDefinition {
  name: string;
  description?: string;
  mode?: string;
  native?: boolean;
  options?: Record<string, unknown>;
  permission?: unknown;
}

/** /command 返回的命令定义 */
export interface CommandDefinition {
  name: string;
  description?: string;
  source?: string;
  template?: string;
  hints?: string[];
}

/* ---------- 右栏文件预览 ---------- */

export type PreviewKind = "text" | "markdown" | "csv" | "sheet" | "docx" | "pdf" | "image";

export interface RecentFile {
  /** 相对项目根的 POSIX 路径 */
  path: string;
  name: string;
  ext: string;
  size: number;
  mtime: number;
}

export interface SheetData {
  name: string;
  rows: string[][];
}

export interface OpenedFile {
  path: string;
  name: string;
  dir: string;
  kind: PreviewKind;
  mime: string;
  size: number;
  /** 二进制预览用的 preview:// URL，文本类为 null */
  previewUrl: string | null;
  text?: string;
  truncated?: boolean;
  sheets?: SheetData[];
  html?: string;
}
