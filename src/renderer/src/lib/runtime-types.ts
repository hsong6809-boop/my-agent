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
  allowApprovals: boolean;
  token?: string;
  approvalToken?: string;
  tokenConfigured?: boolean;
  approvalTokenConfigured?: boolean;
}
