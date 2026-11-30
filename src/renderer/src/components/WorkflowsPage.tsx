import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleStop, Play, RefreshCw, Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WorkflowDefinition, WorkflowEvent, WorkflowRun } from "@/lib/agent";

const RUN_STATUS_LABEL: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  recovering: "恢复中",
  needs_confirmation: "待人工确认",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const NODE_STATUS_LABEL: Record<string, string> = {
  pending: "等待依赖",
  queued: "已排队",
  running: "运行中",
  waiting_permission: "等待权限",
  retrying: "重试中",
  needs_confirmation: "待确认",
  succeeded: "成功",
  failed: "失败",
  cancelled: "已取消",
};

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "recovering", "needs_confirmation"]);

function statusTone(status: string): string {
  if (status === "succeeded") return "text-emerald-500";
  if (status === "failed") return "text-red-500";
  if (status === "cancelled") return "text-amber-500";
  if (ACTIVE_RUN_STATUSES.has(status)) return "text-sky-500";
  return "text-muted-foreground";
}

/**
 * Workflow MVP 页面：定义列表 + 运行监控。
 * 定义通过 JSON 导入（结构由主进程 schema 校验），运行支持取消 / 人工重试 / 待确认处理。
 */
export function WorkflowsPage() {
  const [disabled, setDisabled] = useState(false);
  const [definitions, setDefinitions] = useState<WorkflowDefinition[]>([]);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ run: WorkflowRun; events: WorkflowEvent[] } | null>(null);
  /** 增量轮询的事件按 seq 累积，保留完整时间线 */
  const [runEvents, setRunEvents] = useState<WorkflowEvent[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const pollSeqRef = useRef(0);

  const load = useCallback(async () => {
    try {
      const result = await window.agent.listWorkflows();
      setDisabled(false);
      setDefinitions(result.definitions ?? []);
      setRuns(result.runs ?? []);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/WORKFLOWS_DISABLED/.test(message)) setDisabled(true);
      else setError(message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => { void load(); }, 4000);
    return () => clearInterval(timer);
  }, [load]);

  // 选中运行的详情轮询：带 afterSeq 增量拉事件；事件累积，运行终态后停止轮询
  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null);
      setRunEvents([]);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    pollSeqRef.current = 0;
    setRunEvents([]);
    const poll = async () => {
      try {
        const result = await window.agent.getWorkflowRun(selectedRunId, pollSeqRef.current);
        if (cancelled) return;
        pollSeqRef.current = result.run.eventSeq;
        setDetail(result);
        if (result.events?.length) {
          setRunEvents((prev) => {
            const seen = new Set(prev.map((event) => event.seq));
            return [...prev, ...result.events.filter((event) => !seen.has(event.seq))]
              .sort((left, right) => left.seq - right.seq);
          });
        }
        if (!ACTIVE_RUN_STATUSES.has(result.run.status) && timer) {
          clearInterval(timer);
          timer = null;
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void poll();
    timer = setInterval(() => { void poll(); }, 1500);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [selectedRunId]);

  const runById = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  const selectedRun = selectedRunId ? runById.get(selectedRunId) : null;
  const selectedActive = selectedRun ? ACTIVE_RUN_STATUSES.has(selectedRun.status) : true;

  const runAction = async (action: () => Promise<unknown>, message: string) => {
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(message);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const importDefinition = async () => {
    setError(null);
    try {
      const parsed = JSON.parse(importText) as Record<string, unknown>;
      if (!parsed.projectId || typeof parsed.projectId !== "string") {
        setError("定义缺少 projectId");
        return;
      }
      const created = await window.agent.createWorkflow(parsed as never);
      setImportText("");
      setImportOpen(false);
      setNotice(`已创建工作流 ${created.name}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (disabled) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="max-w-md text-center text-muted-foreground">
          <p className="mb-2 font-medium text-foreground">工作流功能未启用</p>
          <p className="text-sm">在配置文件中将 <code className="rounded bg-muted px-1">runtime.workflows.enabled</code> 设为 <code className="rounded bg-muted px-1">true</code> 后重启应用。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold">工作流</h2>
          <p className="text-xs text-muted-foreground">静态 DAG 编排：并行节点、依赖屏障、失败重试与运行恢复</p>
        </div>
        <button
          onClick={() => setImportOpen((open) => !open)}
          className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm transition-colors hover:bg-accent"
        >
          <Upload className="size-4" /> 导入 JSON 定义
        </button>
      </div>

      {error && <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-500">{error}</div>}
      {notice && <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-600">{notice}</div>}

      {importOpen && (
        <div className="rounded-xl border border-border p-3">
          <textarea
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
            placeholder='{"projectId":"...","name":"...","nodes":[...],"budget":{...}}'
            className="h-40 w-full resize-y rounded-lg border border-border bg-background p-2 font-mono text-xs"
          />
          <div className="mt-2 flex justify-end gap-2">
            <button onClick={() => setImportOpen(false)} className="rounded-lg px-3 py-1.5 text-sm hover:bg-accent">取消</button>
            <button
              onClick={() => { void importDefinition(); }}
              disabled={!importText.trim()}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm text-white disabled:opacity-50"
            >
              校验并创建
            </button>
          </div>
        </div>
      )}

      <section className="rounded-xl border border-border">
        <div className="border-b border-border px-3 py-2 text-sm font-medium">定义（{definitions.length}）</div>
        <div className="divide-y divide-border">
          {definitions.map((definition) => (
            <div key={definition.id} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{definition.name}</p>
                <p className="truncate text-xs text-muted-foreground">
                  v{definition.version} · {definition.nodes.length} 节点 · 并行 {definition.budget?.maxParallel ?? 2} · {definition.projectId}
                </p>
              </div>
              <button
                onClick={() => { void runAction(() => window.agent.startWorkflow(definition.id), `工作流 ${definition.name} 已启动`); }}
                className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs transition-colors hover:bg-accent"
              >
                <Play className="size-3.5" /> 启动
              </button>
            </div>
          ))}
          {!definitions.length && <p className="px-3 py-4 text-sm text-muted-foreground">还没有工作流定义，先导入一个 JSON 定义。</p>}
        </div>
      </section>

      <section className="rounded-xl border border-border">
        <div className="border-b border-border px-3 py-2 text-sm font-medium">运行（{runs.length}）</div>
        <div className="divide-y divide-border">
          {runs.map((run) => {
            const definition = definitions.find((item) => item.id === run.definitionId);
            return (
              <button
                key={run.id}
                onClick={() => setSelectedRunId(run.id === selectedRunId ? null : run.id)}
                className={cn(
                  "flex w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-accent/60",
                  run.id === selectedRunId && "bg-accent",
                )}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{definition?.name ?? run.definitionId}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {run.nodes.filter((node) => node.status === "succeeded").length}/{run.nodes.length} 节点成功 · {new Date(run.createdAt).toLocaleString()}
                  </p>
                </div>
                <span className={cn("text-xs font-medium", statusTone(run.status))}>{RUN_STATUS_LABEL[run.status] ?? run.status}</span>
              </button>
            );
          })}
          {!runs.length && <p className="px-3 py-4 text-sm text-muted-foreground">还没有运行记录。</p>}
        </div>
      </section>

      {detail && (
        <section className="rounded-xl border border-border">
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-sm font-medium">
              运行详情 <span className={cn("ml-2", statusTone(detail.run.status))}>{RUN_STATUS_LABEL[detail.run.status] ?? detail.run.status}</span>
            </span>
            <div className="flex gap-2">
              {detail.run.status === "needs_confirmation" && (
                <button
                  onClick={() => { void runAction(() => window.agent.confirmWorkflow(detail.run.id), "已按失败确认，可进行重试"); }}
                  className="rounded-lg border border-amber-500/50 px-2.5 py-1 text-xs text-amber-600 hover:bg-amber-500/10"
                >
                  确认状态不明节点
                </button>
              )}
              {detail.run.status === "failed" && (
                <button
                  onClick={() => { void runAction(() => window.agent.retryWorkflow(detail.run.id), "已重置失败节点及下游"); }}
                  className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs hover:bg-accent"
                >
                  <RefreshCw className="size-3.5" /> 重试失败节点
                </button>
              )}
              {ACTIVE_RUN_STATUSES.has(detail.run.status) && detail.run.status !== "needs_confirmation" && (
                <button
                  onClick={() => { void runAction(() => window.agent.cancelWorkflow(detail.run.id), "运行已取消"); }}
                  className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs hover:bg-accent"
                >
                  <CircleStop className="size-3.5" /> 取消运行
                </button>
              )}
            </div>
          </div>
          {detail.run.error && (
            <div className="border-b border-border px-3 py-2 text-xs text-red-500">
              {detail.run.error.code}: {detail.run.error.message}
            </div>
          )}
          <div className="divide-y divide-border">
            {detail.run.nodes.map((node) => (
              <div key={node.nodeId} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium">{node.nodeId}</span>
                <span className="text-xs text-muted-foreground">第 {node.attempt} 次</span>
                <span className={cn("text-xs", statusTone(node.status))}>{NODE_STATUS_LABEL[node.status] ?? node.status}</span>
                {node.error && <span className="max-w-[40%] truncate text-xs text-red-500">{node.error.message}</span>}
              </div>
            ))}
          </div>
          <details className="border-t border-border px-3 py-2">
            <summary className="cursor-pointer text-xs text-muted-foreground">事件（{runEvents.length}）</summary>
            <div className="mt-2 max-h-40 overflow-y-auto font-mono text-[11px] leading-5 text-muted-foreground">
              {runEvents.map((event) => (
                <p key={event.seq}>{event.seq} · {event.at.slice(11, 19)} · {event.type}{event.node ? ` · ${event.node.nodeId}` : ""}</p>
              ))}
            </div>
          </details>
          {!selectedActive && <p className="px-3 py-1 text-[11px] text-muted-foreground">运行已结束，详情为最终快照。</p>}
        </section>
      )}
    </div>
  );
}
