import { useEffect, useId, useState } from "react";
import {
  Activity,
  Bot,
  ChevronDown,
  CircleAlert,
  Clock3,
  ExternalLink,
  GitBranch,
  LocateFixed,
  Split,
} from "lucide-react";
import {
  CHAIN_NODE_LABELS,
  CHAIN_STATUS_LABELS,
  type ChainNode,
  type ChainNodeRun,
  type ChainNodeStatus,
  type ChainRun,
  type ChainRunStatus,
} from "@/lib/chain-types";
import type { FilePart, Message, Part, ReasoningPart, TextPart, ToolPart } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ChainBadge, ChainDialog, ChainNodeIcon, ChainStatusIcon, formatDuration } from "./chain-ui";
import { HumanResponseForm } from "./HumanResponseForm";

const NODE_STATUS_LABELS: Record<ChainNodeStatus, string> = {
  pending: "等待中",
  running: "运行中",
  waiting_input: "等待输入",
  waiting_permission: "等待权限",
  paused: "已暂停",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  skipped: "已跳过",
};

const STATUS_TONES: Record<ChainNodeStatus, "neutral" | "brand" | "warning" | "success" | "danger"> = {
  pending: "neutral",
  running: "brand",
  waiting_input: "warning",
  waiting_permission: "warning",
  paused: "warning",
  succeeded: "success",
  failed: "danger",
  cancelled: "neutral",
  skipped: "neutral",
};

export interface RunEdgeInfo {
  edgeId: string;
  taken: boolean;
  reason?: string;
  status?: string;
  conditionResult?: boolean | null;
  iterations?: number;
}

type RuntimeNodeRun = ChainNodeRun & {
  currentAction?: string;
  details?: Record<string, unknown>;
  mapTotal?: number;
  mapCompleted?: number;
  mapFailed?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTextPart(part: Part): part is TextPart | ReasoningPart {
  return (part.type === "text" || part.type === "reasoning")
    && typeof (part as { text?: unknown }).text === "string";
}

function isToolPart(part: Part): part is ToolPart {
  const state = (part as { state?: unknown }).state;
  return part.type === "tool" && isRecord(state) && typeof state.status === "string";
}

function isFilePart(part: Part): part is FilePart {
  return part.type === "file";
}

export function nodeRunsOf(run: ChainRun): ChainNodeRun[] {
  const value = run.nodeRuns as unknown;
  if (Array.isArray(value)) return value as ChainNodeRun[];
  return isRecord(value) ? Object.values(value) as ChainNodeRun[] : [];
}

export function edgeRunsOf(run: ChainRun): RunEdgeInfo[] {
  const value = run.edgeRuns as unknown;
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const edge = item as Partial<RunEdgeInfo> | null;
      return edge && typeof edge.edgeId === "string"
        ? [{ edgeId: edge.edgeId, taken: edge.taken === true, reason: edge.reason, status: edge.status, conditionResult: edge.conditionResult, iterations: edge.iterations }]
        : [];
    });
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([edgeId, item]) => {
    if (!isRecord(item)) return [];
    const taken = item.taken === true || item.status === "taken";
    return [{
      edgeId: typeof item.edgeId === "string" ? item.edgeId : edgeId,
      taken,
      reason: typeof item.reason === "string" ? item.reason : undefined,
      status: typeof item.status === "string" ? item.status : undefined,
      conditionResult: typeof item.conditionResult === "boolean" ? item.conditionResult : null,
      iterations: typeof item.iterations === "number" ? item.iterations : undefined,
    }];
  });
}

export function stringifyValue(value: unknown): string {
  if (value === undefined) return "暂无数据";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? String(item) : item, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function summarizeValue(value: unknown, limit = 180): string {
  const text = stringifyValue(value).replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return error == null ? "" : stringifyValue(error);
}

function logText(log: unknown): string {
  if (typeof log === "string") return log;
  if (!isRecord(log)) return stringifyValue(log);
  const message = log.message ?? log.text ?? log.event;
  if (typeof message === "string") return message;
  return stringifyValue(log);
}

function timeValue(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function nodeDurationMs(nodeRun: ChainNodeRun, now = Date.now()): number | null {
  const started = timeValue(nodeRun.startedAt);
  const finished = timeValue(nodeRun.finishedAt);
  if (started !== null && finished !== null) return Math.max(0, finished - started);
  if (started !== null && ["running", "waiting_input", "waiting_permission", "paused"].includes(nodeRun.status)) {
    return Math.max(0, now - started);
  }
  return Number.isFinite(nodeRun.usage?.durationMs) && nodeRun.usage.durationMs > 0
    ? nodeRun.usage.durationMs
    : null;
}

export function runDurationMs(run: ChainRun, now = Date.now()): number | null {
  const started = timeValue(run.startedAt);
  const finished = timeValue(run.finishedAt);
  if (started !== null && finished !== null) return Math.max(0, finished - started);
  if (started !== null && !["succeeded", "failed", "cancelled"].includes(run.status)) return Math.max(0, now - started);
  return Number.isFinite(run.usage?.durationMs) && run.usage.durationMs > 0 ? run.usage.durationMs : null;
}

export function retryCountOf(run: ChainRun): number {
  const attempts = nodeRunsOf(run).reduce((total, nodeRun) => total + Math.max(0, (nodeRun.attempt ?? 0) - 1), 0);
  const stored = (run as ChainRun & { retryCount?: number }).retryCount;
  return Math.max(attempts, typeof stored === "number" ? stored : 0);
}

export function nodeStatusLabel(status: ChainNodeStatus): string {
  return NODE_STATUS_LABELS[status];
}

export function runStatusLabel(status: ChainRunStatus): string {
  return CHAIN_STATUS_LABELS[status];
}

export function nodeCurrentAction(node: ChainNode, nodeRun: ChainNodeRun): string {
  const runtime = nodeRun as RuntimeNodeRun;
  if (nodeRun.status === "running") {
    if (typeof runtime.currentAction === "string" && runtime.currentAction) return runtime.currentAction;
    if (typeof runtime.details?.currentAction === "string") return runtime.details.currentAction;
    const lastLog = nodeRun.logs?.at(-1);
    return lastLog ? logText(lastLog) : "正在执行节点任务";
  }
  if (nodeRun.status === "waiting_input" || nodeRun.status === "waiting_permission") {
    return nodeRun.waiting?.description || nodeRun.waiting?.title || "等待用户完成 inline 表单";
  }
  if (nodeRun.status === "pending") return node.dependsOn.length ? "等待上游节点完成" : "等待运行调度";
  if (nodeRun.status === "paused") return "运行已暂停，继续后恢复此节点";
  if (nodeRun.status === "failed") return errorText(nodeRun.error) || "节点执行失败";
  if (nodeRun.status === "skipped") return errorText(nodeRun.error) || "当前分支未进入此节点";
  if (nodeRun.status === "cancelled") return "节点已取消";
  return "节点已完成";
}

function readPath(value: unknown, path: string): unknown {
  return path.split(".").filter(Boolean).reduce<unknown>((current, key) => isRecord(current) ? current[key] : undefined, value);
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function mapLogCount(logs: unknown[], key: "completed" | "failed"): number | undefined {
  for (let index = logs.length - 1; index >= 0; index -= 1) {
    const match = new RegExp(`map:${key}:(\\d+)`).exec(logText(logs[index]));
    if (match) return Number(match[1]);
  }
  return undefined;
}

function MapStats({ node, nodeRun }: { node: ChainNode; nodeRun: ChainNodeRun }) {
  const runtime = nodeRun as RuntimeNodeRun;
  const details = runtime.details ?? {};
  const items = Array.isArray(nodeRun.input)
    ? nodeRun.input
    : readPath(nodeRun.input, node.config.itemsFrom ?? "items");
  const itemCount = Array.isArray(items) ? items.length : undefined;
  const maxItems = numeric(node.config.maxItems);
  const total = numeric(details.total)
    ?? runtime.mapTotal
    ?? (itemCount !== undefined ? Math.min(itemCount, maxItems ?? itemCount) : undefined)
    ?? (Array.isArray(nodeRun.output) && nodeRun.status === "succeeded" ? nodeRun.output.length : undefined);
  const succeeded = numeric(details.succeeded)
    ?? runtime.mapCompleted
    ?? mapLogCount(nodeRun.logs ?? [], "completed")
    ?? (nodeRun.status === "succeeded" && Array.isArray(nodeRun.output) ? nodeRun.output.length : undefined);
  const failed = numeric(details.failed) ?? runtime.mapFailed ?? mapLogCount(nodeRun.logs ?? [], "failed") ?? 0;
  const completed = succeeded !== undefined ? succeeded + failed : undefined;
  const remaining = total !== undefined && completed !== undefined ? Math.max(0, total - completed) : undefined;
  const percent = total !== undefined && total > 0 && completed !== undefined ? Math.min(100, Math.round(completed / total * 100)) : null;
  const truncated = itemCount !== undefined && maxItems !== undefined && itemCount > maxItems;

  return (
    <section aria-label="Map 分片统计" className="mt-3 rounded-md border border-border bg-muted/25 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-[11px] font-semibold"><Split aria-hidden="true" className="size-3.5 text-brand" />Map 分片</h4>
        <span className="text-[10px] text-muted-foreground">并发上限 {node.config.concurrency ?? "—"}</span>
      </div>
      <dl className="mt-2 grid grid-cols-4 gap-2 text-center">
        {[
          ["总计", total],
          ["成功", succeeded],
          ["失败", failed],
          ["待完成", remaining],
        ].map(([label, value]) => (
          <div key={String(label)} className="rounded border border-border/70 bg-background px-1 py-1.5">
            <dt className="text-[9.5px] text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 font-mono text-[12px] font-semibold tabular-nums">{value ?? "—"}</dd>
          </div>
        ))}
      </dl>
      {percent !== null ? (
        <div className="mt-2">
          <div className="mb-1 flex justify-between text-[9.5px] text-muted-foreground"><span>分片完成进度</span><span>{percent}%</span></div>
          <div role="progressbar" aria-label="Map 分片完成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1 overflow-hidden rounded-full bg-border">
            <div className="h-full rounded-full bg-brand" style={{ width: `${percent}%` }} />
          </div>
        </div>
      ) : (
        <p className="mt-2 text-[10px] text-muted-foreground">执行器尚未上报分片总数，不展示估算进度。</p>
      )}
      {truncated && <p className="mt-1.5 text-[10px] text-amber-700 dark:text-amber-300">输入 {itemCount} 项，按 maxItems={maxItems} 截断为 {total} 项。</p>}
      <p className="mt-1.5 text-[10px] text-muted-foreground">失败策略 {node.config.failureStrategy ?? "fail"} · 合并规则 {node.config.mergeRule ?? "array"}</p>
    </section>
  );
}

function AgentSessionDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void window.agent.get<Message[]>(`/session/${encodeURIComponent(sessionId)}/message`)
      .then((result) => {
        if (!active) return;
        if (!result.ok) throw new Error(`读取会话失败（HTTP ${result.status}）`);
        setMessages(Array.isArray(result.data) ? result.data : []);
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [reload, sessionId]);

  return (
    <ChainDialog title="Agent 会话" description={`Session ID: ${sessionId}`} onClose={onClose} className="max-w-2xl">
      {loading ? (
        <div role="status" className="flex items-center gap-2 py-8 text-[12px] text-muted-foreground"><Activity aria-hidden="true" className="size-4 animate-pulse" />正在读取会话消息…</div>
      ) : error ? (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-[12px] text-destructive">
          <p>{error}</p>
          <button type="button" onClick={() => setReload((value) => value + 1)} className="mt-2 rounded border border-destructive/30 px-2 py-1 text-[11px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">重新加载</button>
        </div>
      ) : messages.length === 0 ? (
        <p className="py-8 text-center text-[12px] text-muted-foreground">此会话还没有消息。</p>
      ) : (
        <ol className="space-y-3" aria-label="会话消息">
          {messages.map((message) => (
            <li key={message.info.id} className="rounded-md border border-border bg-card p-3">
              <div className="mb-1.5 flex items-center gap-2 text-[10.5px] text-muted-foreground">
                <Bot aria-hidden="true" className="size-3" />
                <span className="font-medium text-foreground">{message.info.role === "assistant" ? "Agent" : "用户"}</span>
                <time>{new Date(message.info.time.created).toLocaleString("zh-CN")}</time>
              </div>
              <div className="space-y-1.5 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
                {message.parts.map((part, index) => {
                  if (isTextPart(part)) return <p key={part.id ?? index}>{part.text}</p>;
                  if (isToolPart(part)) return <p key={part.id ?? index} className="rounded bg-muted px-2 py-1 font-mono text-[10.5px]">工具 {part.tool} · {part.state.status}{part.state.title ? ` · ${part.state.title}` : ""}</p>;
                  if (isFilePart(part)) return <p key={part.id ?? index} className="text-muted-foreground">文件：{part.filename ?? part.url ?? "未命名附件"}</p>;
                  return null;
                })}
              </div>
            </li>
          ))}
        </ol>
      )}
    </ChainDialog>
  );
}

interface NodeRunCardProps {
  node: ChainNode;
  nodeRun: ChainNodeRun;
  runId: string;
  branchReason?: string;
  selected?: boolean;
  now?: number;
  onSelect?: (nodeId: string) => void;
  onLocate?: (nodeId: string) => void;
}

export function NodeRunCard({ node, nodeRun, runId, branchReason, selected, now, onSelect, onLocate }: NodeRunCardProps) {
  const [sessionOpen, setSessionOpen] = useState(false);
  const titleId = useId();
  const duration = nodeDurationMs(nodeRun, now);
  const logs = nodeRun.logs ?? [];
  const waiting = nodeRun.status === "waiting_input" || nodeRun.status === "waiting_permission";
  const ioPairs: Array<[string, unknown]> = [
    ["输入", nodeRun.input],
    ["输出", nodeRun.output],
  ];
  const locate = () => {
    onLocate?.(node.id);
    document.getElementById(`run-node-${node.id}`)?.focus();
  };

  return (
    <>
      <article
        id={`run-node-${node.id}`}
        tabIndex={-1}
        aria-labelledby={titleId}
        className={cn(
          "min-w-0 rounded-lg border bg-card text-card-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/50",
          selected ? "border-brand/60" : "border-border",
          waiting && "border-amber-600/40",
          nodeRun.status === "failed" && "border-destructive/40",
        )}
      >
        <div className="flex items-start gap-2.5 p-3">
          <span className="grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted/40"><ChainNodeIcon type={node.type} className="size-4" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <button
                type="button"
                onClick={() => onSelect?.(node.id)}
                disabled={!onSelect}
                className="min-w-0 rounded text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-default"
              >
                <h3 id={titleId} className="truncate text-[12.5px] font-semibold">{node.name}</h3>
                <span className="mt-0.5 block text-[10px] text-muted-foreground">{CHAIN_NODE_LABELS[node.type]}{nodeRun.iteration > 1 ? ` · 第 ${nodeRun.iteration} 轮` : ""}</span>
              </button>
              <ChainBadge tone={STATUS_TONES[nodeRun.status]}><ChainStatusIcon status={nodeRun.status} />{NODE_STATUS_LABELS[nodeRun.status]}</ChainBadge>
            </div>
            <p className={cn("mt-2 line-clamp-2 text-[11px] leading-relaxed", nodeRun.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
              {nodeCurrentAction(node, nodeRun)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/70 px-3 py-1.5 text-[10px] text-muted-foreground">
          <span className="inline-flex items-center gap-1"><Clock3 aria-hidden="true" className="size-3" />耗时 {formatDuration(duration)}</span>
          <span>尝试 {nodeRun.attempt ?? 0} 次</span>
          <span>Token {(nodeRun.usage?.tokens ?? 0).toLocaleString("zh-CN")}</span>
          {nodeRun.usage?.toolCalls ? <span>工具 {nodeRun.usage.toolCalls} 次</span> : null}
          {node.type === "agent" && nodeRun.sessionId ? (
            <button type="button" onClick={() => setSessionOpen(true)} className="ml-auto inline-flex items-center gap-1 rounded text-brand hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
              查看会话<ExternalLink aria-hidden="true" className="size-3" />
            </button>
          ) : null}
        </div>

        {branchReason ? (
          <div className="mx-3 mt-2 flex items-start gap-1.5 rounded border border-brand/20 bg-brand-soft/40 px-2 py-1.5 text-[10px] leading-relaxed text-brand">
            <GitBranch aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
            <span><span className="font-medium">进入原因：</span>{branchReason}</span>
          </div>
        ) : null}

        {node.type === "map" ? <div className="px-3"><MapStats node={node} nodeRun={nodeRun} /></div> : null}

        {nodeRun.status === "failed" && (
          <div role="alert" className="mx-3 mb-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5">
            <div className="flex items-start gap-1.5 text-[10.5px] text-destructive">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0">
                <p className="font-medium">{nodeRun.error?.code ?? "NODE_FAILED"}</p>
                <p className="mt-0.5 leading-relaxed">{errorText(nodeRun.error) || "节点执行失败"}</p>
              </div>
            </div>
            <button type="button" onClick={locate} className="mt-2 inline-flex items-center gap-1 rounded border border-destructive/30 px-2 py-1 text-[10px] text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
              <LocateFixed aria-hidden="true" className="size-3" />定位失败节点
            </button>
          </div>
        )}

        <div className="grid gap-2 px-3 py-2 sm:grid-cols-2">
          {ioPairs.map(([label, value]) => (
            <details key={String(label)} className="min-w-0 rounded border border-border/70 bg-background">
              <summary className="cursor-pointer px-2 py-1.5 text-[10px] font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">{label}摘要</summary>
              <p className="border-t border-border/60 px-2 py-1.5 text-[10px] leading-relaxed text-muted-foreground">{summarizeValue(value)}</p>
              <pre className="max-h-40 overflow-auto border-t border-border/60 px-2 py-1.5 font-mono text-[9.5px] leading-relaxed whitespace-pre-wrap break-words">{stringifyValue(value)}</pre>
            </details>
          ))}
        </div>

        {waiting ? (
          <div className="px-3 pb-3"><HumanResponseForm key={`${node.id}:${nodeRun.attempt}:${nodeRun.iteration}:${nodeRun.status}`} runId={runId} node={node} nodeRun={nodeRun} /></div>
        ) : null}

        <details className="group border-t border-border/70">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[10.5px] text-muted-foreground hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
            <ChevronDown aria-hidden="true" className="size-3 -rotate-90 transition-transform group-open:rotate-0" />
            运行日志 <span className="rounded bg-muted px-1 font-mono text-[9.5px]">{logs.length}</span>
          </summary>
          <div className="max-h-56 overflow-auto border-t border-border/70 bg-terminal px-3 py-2 font-mono text-[10px] leading-relaxed text-terminal-foreground">
            {logs.length ? logs.map((log, index) => <div key={index} className="border-b border-white/5 py-0.5 last:border-0"><span className="mr-2 select-none text-terminal-dim">{String(index + 1).padStart(2, "0")}</span>{logText(log)}</div>) : <span className="text-terminal-dim">暂无日志</span>}
          </div>
        </details>
      </article>
      {sessionOpen && nodeRun.sessionId ? <AgentSessionDialog sessionId={nodeRun.sessionId} onClose={() => setSessionOpen(false)} /> : null}
    </>
  );
}

export function branchReasonText(edge: ChainRun["definitionSnapshot"]["edges"][number], edgeRun?: RunEdgeInfo): string {
  const reason = edgeRun?.reason || edge.label;
  if (reason) return reason;
  if (edgeRun?.taken) return "条件满足，进入此分支";
  if (edgeRun && !edgeRun.taken) return "条件不满足，跳过此分支";
  if (edge.condition) {
    const value = edge.condition.value === undefined ? "" : ` ${JSON.stringify(edge.condition.value)}`;
    return `等待条件 ${edge.condition.field} ${edge.condition.op}${value} 求值`;
  }
  return "等待上游节点";
}
