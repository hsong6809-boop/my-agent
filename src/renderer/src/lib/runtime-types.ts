export type TaskStatus =
  | "queued"
  | "planning"
  | "running"
  | "waiting_permission"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled";

export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";
export type SubagentStatus = TaskStatus | "creating";

export interface TaskBudget {
  maxSteps?: number;
  maxDurationMs?: number;
  maxTokens?: number;
  maxCost?: number;
  maxToolConcurrency?: number;
  maxAgentConcurrency?: number;
}

export interface TaskUsage {
  steps: number;
  tokens: number;
  cost: number;
  durationMs: number;
}

export interface PlanStep {
  id: string;
  title: string;
  instructions: string;
  dependsOn: string[];
  status: StepStatus;
  attempts: number;
  result?: string;
  error?: string;
}

export interface TaskVerification {
  status: "running" | "passed" | "failed" | "replanning";
  attempt: number;
  passed?: boolean;
  issues?: string[];
  evidence?: string[];
  checks?: Array<{ criterion: string; passed: boolean; evidence: string; toolCallIds?: string[] }>;
  toolEvidence?: Array<{ id: string | null; tool: string; input: unknown; output: string }>;
  summary?: string;
  at: number | string;
}

export interface PendingTaskPermission {
  id: string;
  permission?: string;
  patterns?: string[];
  always?: string[];
  tool?: unknown;
}

export interface TaskCheckpoint {
  sessionId?: string;
  planVersion: number;
  completedStepIds: string[];
  summary?: string;
  lastEventId?: string;
  verification?: TaskVerification;
  replanCount?: number;
  pendingPermission?: PendingTaskPermission;
  updatedAt: number;
}

export interface TaskRecord {
  id: string;
  projectId: string;
  title: string;
  goal: string;
  acceptanceCriteria: string[];
  maxReplans: number;
  status: TaskStatus;
  sessionId?: string;
  plan: PlanStep[];
  planVersion: number;
  budget: TaskBudget;
  usage: TaskUsage;
  subagentUsage?: TaskUsage;
  totalUsage?: TaskUsage;
  checkpoint: TaskCheckpoint;
  trigger?: { type: "manual" | "cron" | "event"; cron?: string; event?: string };
  requiresRecoveryConfirmation?: boolean;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RuntimeEvent {
  id: string;
  type: string;
  projectId?: string;
  taskId?: string;
  sessionId?: string;
  timestamp: number;
  properties?: Record<string, unknown>;
}

export type MemoryScope = "user" | "project" | "agent";
export type MemoryType = "fact" | "preference" | "episode" | "document" | "relation";

export interface MemoryEntry {
  id: string;
  ownerId: string;
  tenantId: string;
  projectId?: string;
  agentId?: string;
  scope: MemoryScope;
  type: MemoryType;
  content: string;
  sourceId?: string;
  sourceUri?: string;
  expiresAt?: number;
  confidence: number;
  revision: number;
  sensitivity: "normal" | "sensitive";
  acl: string[];
  createdAt: number;
  updatedAt: number;
}

export interface MemorySearchResult {
  memory: MemoryEntry;
  score: number;
  snippet: string;
}

export interface MemoryStatus {
  available: boolean;
  mode: "hybrid" | "lexical" | "unavailable";
  model?: string;
  dimensions?: number;
  memories: number;
  sources: number;
  error?: string;
}

export interface McpServerConfig {
  name: string;
  type: "local" | "remote";
  command?: string[];
  url?: string;
  environment?: Record<string, string>;
  headers?: Record<string, string>;
  disabled?: boolean;
  oauth?: boolean | Record<string, unknown>;
  timeout?: { startup?: number; catalog?: number; execution?: number };
}

export interface McpServerStatus extends McpServerConfig {
  status: "connected" | "connecting" | "disabled" | "failed" | "unknown";
  tools?: Array<{ name: string; description?: string }>;
  error?: string;
}

export interface SkillRecord {
  name: string;
  description: string;
  content: string;
  version: string;
  enabled: boolean;
  location?: string;
  updatedAt: number;
}

export interface SubagentInfo {
  name: string;
  description?: string;
  model?: { providerID: string; modelID: string };
  tools?: Record<string, boolean>;
  permission?: unknown;
}

export interface SubagentRun {
  id: string;
  parentTaskId: string;
  parentSessionId: string;
  childSessionId?: string;
  agentName: string;
  prompt: string;
  status: SubagentStatus;
  usage: TaskUsage;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

/* ---------- 子代理卡片的呈现数据（纯函数，主会话与右栏面板共用） ---------- */

/** 卡片上只需要这四种语义：跑着、成了、挂了、还没有结论 */
export type SubagentTone = "running" | "success" | "failed" | "idle";

/** 卡片标题前缀：用户要的是「这是一次委派」，不是工具名 */
export const SUBAGENT_TITLE_PREFIX = "委派子代理";

/** 终态徽标文案：中断过的子代理不可能再有结论，只能读作已结束 */
export const SUBAGENT_ENDED_LABEL = "已结束";

/** 已有结论、不会再变的状态（耗时在这里定型，界面不许再走秒） */
const TERMINAL_STATUSES = new Set(["completed", "succeeded", "error", "failed", "cancelled", "interrupted"]);

export interface SubagentCard {
  /** 卡片标题：「委派子代理」或「委派子代理 · <名字>」，不再出现工具名 */
  title: string;
  name: string;
  /** 副标题：派发时的描述或提示词首行 */
  detail: string;
  tone: SubagentTone;
  statusLabel: string;
  /** 子代理自己的步数，取不到就不显示 */
  steps?: number;
  /** 已经收尾：组件不能再按 Date.now() 走秒 */
  ended: boolean;
  /** 已完成/失败/中断时的总耗时；拿不到终态时间就不给，不编数字 */
  elapsedMs?: number;
  startedAt?: number;
  endedAt?: number;
}

/** 派发时拿不到 agent 名/描述时的回退名 */
export const SUBAGENT_FALLBACK_NAME = "子代理";

export interface SubagentCardInput {
  /** 工具调用状态（pending/running/completed/error）或子代理运行态（running/succeeded/…） */
  status?: string;
  agent?: string;
  description?: string;
  prompt?: string;
  input?: Record<string, unknown>;
  output?: string;
  metadata?: Record<string, unknown>;
  time?: { start?: number; end?: number };
  /** 这条委派所在的回合被中断了：引擎没了，子代理不可能再有结论 */
  interrupted?: boolean;
}

function cardText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cardNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function subagentTone(status: string | undefined): SubagentTone {
  switch (status) {
    case "running":
    case "planning":
    case "creating":
    case "queued":
    case "waiting_permission":
      return "running";
    case "completed":
    case "succeeded":
      return "success";
    case "error":
    case "failed":
      return "failed";
    default:
      return "idle";
  }
}

function subagentStatusLabel(status: string | undefined, tone: SubagentTone): string {
  switch (status) {
    case "pending": return "等待";
    case "paused": return "已暂停";
    case "cancelled": return "已取消";
    case "waiting_permission": return "等待权限";
    case "creating": return "创建中";
    case "planning": return "规划中";
    case "queued": return "排队中";
    default:
      return tone === "running" ? "运行中" : tone === "success" ? "已完成" : tone === "failed" ? "失败" : "已派出";
  }
}

/** 名字取派发时的 agent 名，其次描述；都没有时返回空串（标题就只说「委派子代理」） */
function subagentNamed(input: SubagentCardInput): string {
  return (
    cardText(input.agent) ||
    cardText(input.input?.subagent_type) ||
    cardText(input.input?.agent) ||
    cardText(input.description) ||
    cardText(input.input?.description)
  );
}

export function subagentDisplayName(input: SubagentCardInput): string {
  return subagentNamed(input) || SUBAGENT_FALLBACK_NAME;
}

export function describeSubagentCard(input: SubagentCardInput): SubagentCard {
  const named = subagentNamed(input);
  const name = named || SUBAGENT_FALLBACK_NAME;
  const interrupted = Boolean(input.interrupted);
  const tone: SubagentTone = interrupted ? "failed" : subagentTone(input.status);
  const ended = interrupted || TERMINAL_STATUSES.has(input.status ?? "");
  const startedAt = cardNumber(input.time?.start);
  // 终态时间优先取工具调用自己的 time.end，其次才是对象上已有的收尾时间戳
  const endedAt = cardNumber(
    input.time?.end,
    input.metadata?.endedAt,
    input.metadata?.finishedAt,
    input.metadata?.updatedAt,
  );
  return {
    title: named ? `${SUBAGENT_TITLE_PREFIX} · ${named}` : SUBAGENT_TITLE_PREFIX,
    name,
    detail:
      cardText(input.description) ||
      cardText(input.input?.description) ||
      cardText(input.prompt) ||
      cardText(input.output),
    tone,
    // 中断掉的那次委派没有结论可等，徽标只能读作「已结束」
    statusLabel: interrupted ? SUBAGENT_ENDED_LABEL : subagentStatusLabel(input.status, tone),
    steps: cardNumber(input.metadata?.steps, input.metadata?.stepCount, input.input?.steps),
    ended,
    startedAt,
    endedAt,
    elapsedMs: startedAt !== undefined && endedAt !== undefined ? Math.max(0, endedAt - startedAt) : undefined,
  };
}

export interface MetricsSnapshot {
  requests: number;
  errors: number;
  retries: number;
  p95LatencyMs: number;
  activeTasks: number;
  sidecars: Array<{ projectId: string; state: string; port?: number; restartCount: number }>;
  budget: { tokensUsed: number; costUsed: number; dailyCost?: number; monthlyCost?: number };
}

export interface RemoteAccessSettings {
  enabled: boolean;
  host: "127.0.0.1" | "0.0.0.0";
  port: number;
  /** 远程/组网地址（Tailscale、ZeroTier 等）；为空表示只在内网使用 */
  remoteHost?: string;
  /** 本机检测到的组网网卡地址，用于设置页一键填入 */
  detectedRemoteHosts?: string[];
  allowApprovals: boolean;
  token?: string;
  approvalToken?: string;
  tokenConfigured?: boolean;
  approvalTokenConfigured?: boolean;
}
