export type ChainNodeType =
  | "agent"
  | "script"
  | "processor"
  | "tool"
  | "retrieval"
  | "map"
  | "input"
  | "human"
  | "subchain"
  | "validator";

export type ChainNodeGroup = "intelligent" | "deterministic" | "collaboration";
export type ChainAssetStatus = "draft" | "testing" | "ready" | "fixed" | "archived";
export type ChainRunStatus =
  | "idle"
  | "running"
  | "paused"
  | "waiting_input"
  | "waiting_permission"
  | "blocked"
  | "succeeded"
  | "failed"
  | "cancelled";
export type ChainNodeStatus =
  | "pending"
  | "running"
  | "waiting_input"
  | "waiting_permission"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped";
export type ChainEdgeKind = "depends" | "condition" | "loop";
export type ChainRunMode = "test" | "use";
export type ChainStage = "design" | "test" | "fix";
export type ChainWorkspaceView = "library" | "design" | "run" | "runs";

export interface ChainCondition {
  field: string;
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "not_in" | "exists" | "truthy";
  value?: unknown;
}

export interface ChainPermissions {
  network?: boolean;
  environment?: boolean;
  fileRead?: boolean;
  fileWrite?: boolean;
  projectWrite?: boolean;
  mcp?: boolean;
  tools?: string[];
}

export interface ChainNodeConfig {
  retryDelayMs?: number;
  role?: string;
  prompt?: string;
  model?: { providerID: string; modelID: string };
  agent?: string;
  tools?: string[];
  skills?: string[];
  contextScope?: "dependencies" | "input" | "all";
  memory?: boolean;
  runtime?: "javascript";
  script?: string;
  scriptRef?: string;
  operation?: "map" | "filter" | "merge" | "template" | "format";
  rule?: unknown;
  fieldMap?: Record<string, string>;
  toolName?: string;
  mcpServerId?: string;
  toolArgs?: Record<string, unknown>;
  credentialRef?: string;
  requireApproval?: boolean;
  dataSource?: string;
  filters?: Record<string, unknown>;
  topK?: number;
  requireCitations?: boolean;
  itemsFrom?: string;
  maxItems?: number;
  concurrency?: number;
  itemTimeoutMs?: number;
  failureStrategy?: "fail" | "skip" | "collect";
  mergeRule?: "array" | "object" | "join";
  subflow?: Array<{
    id: string;
    name: string;
    type: ChainNodeType;
    config: ChainNodeConfig;
    dependsOn?: string[];
  }>;
  fields?: Array<{
    name: string;
    label: string;
    type: "text" | "textarea" | "number" | "boolean" | "select";
    required?: boolean;
    description?: string;
    defaultValue?: unknown;
    options?: Array<{ label: string; value: string }>;
  }>;
  instructions?: string;
  assignee?: string;
  schema?: Record<string, unknown>;
  rules?: Array<Record<string, unknown>>;
  minScore?: number;
  reworkTarget?: string;
  requireHumanReview?: boolean;
  chainId?: string;
  versionId?: string;
  inputMap?: Record<string, string>;
  outputMap?: Record<string, string>;
  maxDepth?: number;
}

export interface ChainNode {
  id: string;
  name: string;
  type: ChainNodeType;
  config: ChainNodeConfig;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  dependsOn: string[];
  timeout: number;
  retries: number;
  permissions: ChainPermissions;
  position: { x: number; y: number };
}

export interface ChainEdge {
  id: string;
  from: string;
  to: string;
  kind: ChainEdgeKind;
  condition?: ChainCondition;
  maxIterations?: number;
  label?: string;
}

export interface ChainTestCase {
  id: string;
  name: string;
  input: Record<string, unknown>;
  expected?: unknown;
  qualityRules?: Array<Record<string, unknown>>;
  responses?: Record<string, unknown>;
  repeatRuns?: number;
  minPassRate?: number;
  requiresHumanReview?: boolean;
  enabled?: boolean;
  expectFailure?: boolean;
}

export interface ChainAcceptance {
  minQualityScore: number;
  requireHumanReview: boolean;
  maxTokens?: number;
  maxCostUsd?: number;
  maxDurationMs?: number;
}

export interface ChainDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  nodes: ChainNode[];
  edges: ChainEdge[];
  tests: ChainTestCase[];
  acceptance: ChainAcceptance;
  permissions: ChainPermissions;
  maxParallel: number;
}

export interface ChainAsset {
  id: string;
  name: string;
  description: string;
  status: ChainAssetStatus;
  tags: string[];
  defaultVersionId: string | null;
  currentDraftId: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  reuseCount?: number;
  lastRunAt?: string | null;
  lastRunStatus?: ChainRunStatus | null;
}

export interface ArchitectMessage {
  id: string;
  role: "user" | "architect" | "system";
  content: string;
  createdAt: string;
  changedNodeIds?: string[];
  changeSummary?: string;
  pendingConfirmation?: boolean;
}

export interface ArchitectState {
  repairRounds: number;
  maxRepairRounds: number;
  noImprovementRounds: number;
  budget: { maxTokens?: number; maxCostUsd?: number; maxDurationMs?: number };
  usage: { tokens: number; costUsd: number; durationMs: number };
  stopReason?: string | null;
}

export interface ChainDraft {
  id: string;
  chainId: string;
  parentVersionId: string | null;
  definition: ChainDefinition;
  conversationId: string | null;
  sourceAgentSessionId?: string | null;
  sourceSkillId?: string | null;
  messages: ArchitectMessage[];
  testReports: ChainTestReport[];
  validationReport: ChainValidationReport | null;
  architect: ArchitectState;
  pendingChange?: {
    definition: ChainDefinition;
    changeSummary: string;
    changedNodeIds: string[];
    sensitiveChanges: string[];
    createdAt: string;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface PinnedDependencies {
  modelVersions: Record<string, string>;
  skillVersions: Record<string, string>;
  scriptVersions: Record<string, string>;
  toolVersions: Record<string, string>;
  executorVersions: Record<string, string>;
}

export interface ChainVersion {
  id: string;
  chainId: string;
  versionNo: number;
  definition: ChainDefinition;
  validationReport: ChainValidationReport;
  pinnedDependencies: PinnedDependencies;
  fixedAt: string;
  fixedBy: string;
  parentVersionId: string | null;
}

export interface ChainArtifact {
  id: string;
  name: string;
  type: "text" | "file" | "directory" | "link" | "json";
  content?: string;
  path?: string;
  url?: string;
  mimeType?: string;
  sourceNodeId?: string;
  createdAt: string;
}

export interface ChainUsage {
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd: number;
  durationMs: number;
  toolCalls?: number;
}

export interface ChainNodeRun {
  nodeId: string;
  status: ChainNodeStatus;
  attempt: number;
  iteration: number;
  input: unknown;
  output: unknown;
  logs: string[];
  usage: ChainUsage;
  error: { code: string; message: string; details?: unknown } | null;
  waiting?: {
    kind: "input" | "human" | "permission";
    title: string;
    description?: string;
    fields?: ChainNodeConfig["fields"];
    config?: Record<string, unknown>;
  } | null;
  sessionId?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface ChainRun {
  id: string;
  chainId: string;
  chainVersionId: string | null;
  draftId: string | null;
  mode: ChainRunMode;
  testCaseId?: string | null;
  input: Record<string, unknown>;
  status: ChainRunStatus;
  definitionSnapshot: ChainDefinition;
  nodeRuns: ChainNodeRun[] | Record<string, ChainNodeRun>;
  edgeRuns: Array<{ edgeId: string; taken: boolean; reason?: string; status?: string }> | Record<string, { edgeId: string; taken?: boolean; reason?: string; status?: string }>;
  artifacts: ChainArtifact[];
  output: unknown;
  usage: ChainUsage;
  feedback?: Array<{ id: string; category: string; comment: string; createdAt: string }>;
  error: { code: string; message: string; details?: unknown } | null;
  blockedReason?: { code: string; message: string } | null;
  projectId: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

export interface ChainValidationIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  field?: string;
}

export interface ChainValidationReport {
  valid: boolean;
  errors: ChainValidationIssue[];
  warnings: ChainValidationIssue[];
  nodeCount: number;
  typeCounts: Partial<Record<ChainNodeType, number>>;
  checkedAt: string;
}

export interface ChainTestRunResult {
  runId: string;
  passed: boolean;
  score?: number;
  costUsd: number;
  durationMs: number;
  timedOut?: boolean;
  cancelled?: boolean;
  issues: ChainValidationIssue[];
  output?: unknown;
}

export interface ChainTestCaseReport {
  testCaseId: string;
  name: string;
  passed: boolean;
  passRate: number;
  minPassRate: number;
  repeatRuns: number;
  runs: ChainTestRunResult[];
  averageCostUsd: number;
  worstDurationMs: number;
  requiresHumanReview: boolean;
  humanApproved: boolean;
  issues: ChainValidationIssue[];
}

export interface ChainTestGate {
  passed: boolean;
  issues: ChainValidationIssue[];
}

export interface ChainTestReport {
  id: string;
  draftId: string;
  createdAt: string;
  gates: {
    structure: ChainTestGate;
    contracts: ChainTestGate;
    realRun: ChainTestGate;
    standardCases: ChainTestGate;
  };
  cases: ChainTestCaseReport[];
  passRate: number;
  averageCostUsd: number;
  worstDurationMs: number;
  permissionRisks: string[];
  eligibleToFix: boolean;
  fullRegression: boolean;
  affectedNodeIds: string[];
}

export interface ChainMetrics {
  totalRuns: number;
  succeededRuns: number;
  failedRuns: number;
  activeRuns: number;
  successRate: number | null;
  totalCostUsd: number;
  averageDurationMs: number | null;
}

export interface ChainLibrary {
  assets: ChainAsset[];
  drafts: ChainDraft[];
  versions: ChainVersion[];
  runs: ChainRun[];
  runTotal?: number;
  runsLimit?: number;
  runsOffset?: number;
  metrics?: ChainMetrics;
}

export interface ChainCreateInput {
  name?: string;
  requirement: string;
  source?: { type: "session" | "skill"; id: string };
}

export interface ChainDraftPatch {
  definition?: ChainDefinition;
  messages?: ArchitectMessage[];
  architect?: ArchitectState;
}

export interface ChainRunTestInput {
  testCaseIds?: string[];
  fullRegression?: boolean;
  input?: Record<string, unknown>;
}

export interface ChainFixResult {
  draft: ChainDraft;
  report: ChainTestReport;
}

export const CHAIN_NODE_GROUPS: Record<ChainNodeGroup, ChainNodeType[]> = {
  intelligent: ["agent"],
  deterministic: ["script", "processor", "tool", "retrieval", "validator"],
  collaboration: ["input", "human", "subchain", "map"],
};

export const CHAIN_NODE_LABELS: Record<ChainNodeType, string> = {
  agent: "Agent",
  script: "Script",
  processor: "Processor",
  tool: "Tool / MCP",
  retrieval: "Retrieval",
  map: "Map / Fan-out",
  input: "Input",
  human: "Human",
  subchain: "Subchain",
  validator: "Validator",
};

export const CHAIN_STATUS_LABELS: Record<ChainRunStatus, string> = {
  idle: "未开始",
  running: "运行中",
  paused: "已暂停",
  waiting_input: "等待输入",
  waiting_permission: "等待权限",
  blocked: "已阻塞",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export const CHAIN_PERMISSION_FLAGS = ["network", "environment", "fileRead", "fileWrite", "projectWrite", "mcp"] as const;

export type ChainPermissionFlag = (typeof CHAIN_PERMISSION_FLAGS)[number];

const PERMISSION_ALIASES: Record<string, ChainPermissionFlag> = {
  network: "network",
  networkfetch: "network",
  net: "network",
  http: "network",
  网络: "network",
  网络访问: "network",
  environment: "environment",
  env: "environment",
  envread: "environment",
  环境变量: "environment",
  读取环境变量: "environment",
  fileread: "fileRead",
  readfile: "fileRead",
  fsread: "fileRead",
  读取文件: "fileRead",
  filewrite: "fileWrite",
  writefile: "fileWrite",
  fswrite: "fileWrite",
  写入文件: "fileWrite",
  projectwrite: "projectWrite",
  写入项目: "projectWrite",
  项目目录写入: "projectWrite",
  mcp: "mcp",
  mcpuse: "mcp",
  tool: "mcp",
  tools: "mcp",
  外部工具: "mcp",
  调用mcp: "mcp",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function permissionFlagOf(token: string): ChainPermissionFlag | null {
  const key = token.trim().toLocaleLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
  return key ? PERMISSION_ALIASES[key] ?? null : null;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

/**
 * 架构师可能把权限写成 string[]，编辑器与校验只处理对象形式，这里统一成对象。
 * 无法识别的字符串保留为工具授权，避免权限被静默丢弃。
 */
export function normalizePermissions(value: unknown): ChainPermissions {
  if (Array.isArray(value)) {
    const permissions: ChainPermissions = {};
    const tools: string[] = [];
    for (const item of value) {
      if (typeof item !== "string" || !item.trim()) continue;
      const flag = permissionFlagOf(item);
      if (flag) permissions[flag] = true;
      else tools.push(item.trim());
    }
    if (tools.length > 0) permissions.tools = tools;
    return permissions;
  }
  if (!isPlainRecord(value)) return {};
  const permissions: ChainPermissions = {};
  for (const [key, granted] of Object.entries(value)) {
    if (key === "tools") {
      const tools = stringList(granted);
      if (tools.length > 0) permissions.tools = tools;
      continue;
    }
    // 未知键也照原样保留，避免保存时丢掉后端支持但 UI 未列出的权限。
    if (typeof granted === "boolean") Object.assign(permissions, { [key]: granted });
  }
  return permissions;
}

export function permissionCountOf(value: unknown): number {
  const permissions = normalizePermissions(value);
  const flags = CHAIN_PERMISSION_FLAGS.filter((flag) => permissions[flag] === true).length;
  return flags + (permissions.tools?.length ? 1 : 0);
}

export function normalizePermissionRisks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const risks: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim()) risks.push(item.trim());
      continue;
    }
    if (!isPlainRecord(item)) continue;
    const text = [item.message, item.label, item.title, item.text, item.detail, item.code].find(
      (candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0,
    );
    if (text) risks.push(text.trim());
  }
  return [...new Set(risks)];
}

export function normalizeArchitectState(value: unknown): ArchitectState {
  const source = isPlainRecord(value) ? value : {};
  const budget = isPlainRecord(source.budget) ? source.budget : {};
  const usage = isPlainRecord(source.usage) ? source.usage : {};
  const optionalNumber = (input: unknown) => (typeof input === "number" && Number.isFinite(input) ? input : undefined);
  return {
    repairRounds: numberOr(source.repairRounds, 0),
    maxRepairRounds: numberOr(source.maxRepairRounds, 0),
    noImprovementRounds: numberOr(source.noImprovementRounds, 0),
    budget: {
      maxTokens: optionalNumber(budget.maxTokens),
      maxCostUsd: optionalNumber(budget.maxCostUsd),
      maxDurationMs: optionalNumber(budget.maxDurationMs),
    },
    usage: {
      tokens: numberOr(usage.tokens, 0),
      costUsd: numberOr(usage.costUsd, 0),
      durationMs: numberOr(usage.durationMs, 0),
    },
    stopReason: typeof source.stopReason === "string" && source.stopReason ? source.stopReason : null,
  };
}

function normalizeIssues(value: unknown): ChainValidationIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isPlainRecord(item) || typeof item.message !== "string" || !item.message) return [];
    return [{
      code: textOr(item.code, "UNKNOWN"),
      message: item.message,
      nodeId: typeof item.nodeId === "string" ? item.nodeId : undefined,
      edgeId: typeof item.edgeId === "string" ? item.edgeId : undefined,
      field: typeof item.field === "string" ? item.field : undefined,
    }];
  });
}

function normalizeTestRunResult(value: unknown): ChainTestRunResult | null {
  if (!isPlainRecord(value) || typeof value.runId !== "string" || !value.runId) return null;
  return {
    runId: value.runId,
    passed: value.passed === true,
    score: typeof value.score === "number" && Number.isFinite(value.score) ? value.score : undefined,
    costUsd: numberOr(value.costUsd ?? value.cost, 0),
    durationMs: numberOr(value.durationMs, 0),
    issues: normalizeIssues(value.issues),
    output: value.output,
  };
}

function normalizeTestCaseReport(value: unknown, runsPool: ChainTestRunResult[]): ChainTestCaseReport | null {
  if (!isPlainRecord(value)) return null;
  const testCaseId = textOr(value.testCaseId, textOr(value.id, ""));
  if (!testCaseId) return null;
  const directRuns = Array.isArray(value.runs)
    ? value.runs.flatMap((item) => {
      const run = normalizeTestRunResult(item);
      return run ? [run] : [];
    })
    : [];
  const runIds = stringList(value.runIds);
  const runs = directRuns.length > 0 ? directRuns : runsPool.filter((run) => runIds.includes(run.runId));
  const humanReview = isPlainRecord(value.humanReview) ? value.humanReview : null;
  return {
    testCaseId,
    name: textOr(value.name, testCaseId),
    passed: value.passed === true,
    passRate: numberOr(value.passRate, 0),
    minPassRate: numberOr(value.minPassRate, 0),
    repeatRuns: numberOr(value.repeatRuns, runs.length),
    runs,
    averageCostUsd: numberOr(value.averageCostUsd ?? value.averageCost, 0),
    worstDurationMs: numberOr(value.worstDurationMs, 0),
    requiresHumanReview: value.requiresHumanReview === true || humanReview !== null,
    humanApproved: value.humanApproved === true || humanReview?.status === "approved",
    issues: normalizeIssues(value.issues),
  };
}

/**
 * 报告可能是旧结构（structure/contracts/standardCases.cases 平铺，没有 gates），
 * 这里统一成 ChainTestReport，缺字段时按“未通过”降级，绝不伪造通过。
 */
export function normalizeChainTestReport(value: unknown): ChainTestReport {
  const source = isPlainRecord(value) ? value : {};
  const gateSource = isPlainRecord(source.gates) ? source.gates : {};
  const realRunSource = isPlainRecord(source.realRun) ? source.realRun : {};
  const standardCasesSource = isPlainRecord(source.standardCases) ? source.standardCases : {};
  const usageSource = isPlainRecord(source.usage) ? source.usage : {};
  const gateOf = (...keys: string[]): ChainTestGate => {
    for (const key of keys) {
      const fromGates = gateSource[key];
      const candidate = isPlainRecord(fromGates) ? fromGates : isPlainRecord(source[key]) ? source[key] : null;
      if (isPlainRecord(candidate)) return { passed: candidate.passed === true, issues: normalizeIssues(candidate.issues) };
    }
    return { passed: false, issues: [] };
  };
  const runsPool = Array.isArray(realRunSource.runs)
    ? realRunSource.runs.flatMap((item) => {
      const run = normalizeTestRunResult(item);
      return run ? [run] : [];
    })
    : [];
  const caseSource = Array.isArray(source.cases) ? source.cases : Array.isArray(standardCasesSource.cases) ? standardCasesSource.cases : [];
  const cases = caseSource.flatMap((item) => {
    const report = normalizeTestCaseReport(item, runsPool);
    return report ? [report] : [];
  });
  const average = (pick: (item: ChainTestCaseReport) => number) =>
    cases.length > 0 ? cases.reduce((sum, item) => sum + pick(item), 0) / cases.length : 0;
  return {
    id: textOr(source.id, ""),
    draftId: textOr(source.draftId, ""),
    createdAt: textOr(source.createdAt, ""),
    gates: {
      structure: gateOf("structure"),
      contracts: gateOf("contracts"),
      realRun: gateOf("realRun"),
      standardCases: gateOf("standardCases"),
    },
    cases,
    passRate: numberOr(source.passRate ?? realRunSource.passRate, average((item) => item.passRate)),
    averageCostUsd: numberOr(source.averageCostUsd ?? usageSource.averageCostUsd, average((item) => item.averageCostUsd)),
    worstDurationMs: numberOr(source.worstDurationMs, cases.reduce((worst, item) => Math.max(worst, item.worstDurationMs), 0)),
    permissionRisks: normalizePermissionRisks(source.permissionRisks),
    eligibleToFix: source.eligibleToFix === true || source.eligibleToPin === true,
    fullRegression: source.fullRegression === true,
    affectedNodeIds: stringList(source.affectedNodeIds ?? source.changedNodeIds),
  };
}
