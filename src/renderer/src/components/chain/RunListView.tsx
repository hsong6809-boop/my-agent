import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Filter,
  History,
  LoaderCircle,
  RefreshCw,
  Search,
  XCircle,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import { CHAIN_STATUS_LABELS, type ChainNodeRun, type ChainRun, type ChainRunMode, type ChainRunStatus } from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { ChainBadge, ChainEmptyState, ChainStatusIcon, formatCost, formatDuration } from "./chain-ui";

const MODE_LABELS: Record<ChainRunMode, string> = {
  test: "测试运行",
  use: "正式使用",
};

type StatusFilter = "all" | "active" | "succeeded" | "failed" | "cancelled";
const ACTIVE_STATUSES: ChainRunStatus[] = ["idle", "running", "paused", "waiting_input", "waiting_permission", "blocked"];

const buttonClass = "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";
const ghostButtonClass = cn(buttonClass, "border border-border bg-background text-foreground hover:bg-accent disabled:opacity-45");
const selectClass = "rounded-md border border-border bg-background py-2 pl-3 pr-8 text-[11.5px] text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function runDuration(run: ChainRun): number {
  if (run.finishedAt) {
    const duration = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
    if (Number.isFinite(duration) && duration >= 0) return duration;
  }
  return run.usage.durationMs;
}

// 后端把 nodeRuns 存成 nodeId → 运行记录的对象映射，旧运行记录才是数组。
function nodeRunsOf(run: ChainRun): ChainNodeRun[] {
  const value = run.nodeRuns as unknown;
  if (Array.isArray(value)) return value as ChainNodeRun[];
  return value !== null && typeof value === "object" ? Object.values(value) as ChainNodeRun[] : [];
}

function statusTone(status: ChainRunStatus): "success" | "danger" | "warning" | "brand" | "neutral" {
  if (status === "succeeded") return "success";
  if (status === "failed" || status === "blocked") return "danger";
  if (status === "waiting_input" || status === "waiting_permission" || status === "paused") return "warning";
  if (status === "running") return "brand";
  return "neutral";
}

export function RunListView() {
  const runs = useChains((state) => state.library.runs);
  const assets = useChains((state) => state.library.assets);
  const versions = useChains((state) => state.library.versions);
  const loading = useChains((state) => state.loading);
  const error = useChains((state) => state.error);
  const loadLibrary = useChains((state) => state.loadLibrary);
  const loadMoreRuns = useChains((state) => state.loadMoreRuns);
  const runTotal = useChains((state) => state.library.runTotal ?? state.library.runs.length);
  const metrics = useChains((state) => state.library.metrics);
  const openRun = useChains((state) => state.openRun);
  const showLibrary = useChains((state) => state.showLibrary);
  const [chainFilter, setChainFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");

  const chainNames = useMemo(() => new Map(assets.map((asset) => [asset.id, asset.name])), [assets]);
  const versionNumbers = useMemo(() => new Map(versions.map((version) => [version.id, version.versionNo])), [versions]);
  const sortedRuns = useMemo(() => [...runs].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()), [runs]);
  const filteredRuns = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    return sortedRuns.filter((run) => {
      if (chainFilter !== "all" && run.chainId !== chainFilter) return false;
      if (statusFilter === "active" && !ACTIVE_STATUSES.includes(run.status)) return false;
      if (statusFilter === "failed" && run.status !== "failed" && run.status !== "blocked") return false;
      if (statusFilter !== "all" && statusFilter !== "active" && statusFilter !== "failed" && run.status !== statusFilter) return false;
      if (!keyword) return true;
      const versionNo = run.chainVersionId ? versionNumbers.get(run.chainVersionId) : undefined;
      return [
        chainNames.get(run.chainId) ?? "",
        versionNo ? `v${versionNo}` : "",
        MODE_LABELS[run.mode],
        CHAIN_STATUS_LABELS[run.status],
        run.id,
        run.error?.message ?? "",
        JSON.stringify(run.input),
      ].join(" ").toLocaleLowerCase().includes(keyword);
    });
  }, [chainFilter, chainNames, query, sortedRuns, statusFilter, versionNumbers]);
  const activeCount = runs.filter((run) => ACTIVE_STATUSES.includes(run.status)).length;
  const hasFilters = chainFilter !== "all" || statusFilter !== "all" || query.trim().length > 0;

  const clearFilters = () => {
    setChainFilter("all");
    setStatusFilter("all");
    setQuery("");
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background text-foreground">
      <div className="mx-auto w-full max-w-6xl px-4 py-5 sm:px-6 lg:px-8">
        <button type="button" onClick={showLibrary} aria-label="返回链路库" className="mb-4 inline-flex items-center gap-1.5 rounded-md text-[11.5px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
          <ArrowLeft aria-hidden="true" className="size-3.5" />链路库
        </button>

        <header className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex items-center gap-2"><h1 className="text-[20px] font-semibold tracking-tight">运行记录</h1>{activeCount > 0 && <ChainBadge tone="brand"><LoaderCircle aria-hidden="true" className="mr-1 size-3 motion-safe:animate-spin" />{activeCount} 个进行中</ChainBadge>}</div>
            <p className="mt-1.5 text-[12px] text-muted-foreground">查看每次链路使用的状态、耗时、成本、产物和失败原因。</p>
          </div>
          <button type="button" onClick={() => void loadLibrary()} disabled={loading} aria-label="刷新运行记录" className={ghostButtonClass}><RefreshCw aria-hidden="true" className={cn("size-3.5", loading && "motion-safe:animate-spin")} />刷新</button>
        </header>

        <div className="mt-5 flex flex-col gap-2 lg:flex-row lg:items-center">
          <label className="relative min-w-0 flex-1">
            <span className="sr-only">搜索运行记录</span>
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索链路、版本、需求或错误…" className="w-full rounded-md border border-border bg-background py-2 pl-9 pr-3 text-[11.5px] placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand" />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Filter aria-hidden="true" className="size-3.5 text-muted-foreground" />
            <label><span className="sr-only">按链路筛选</span><select value={chainFilter} onChange={(event) => setChainFilter(event.target.value)} className={selectClass}><option value="all">全部链路</option>{assets.map((asset) => <option key={asset.id} value={asset.id}>{asset.name}{asset.status === "archived" ? "（已归档）" : ""}</option>)}</select></label>
            <label><span className="sr-only">按状态筛选</span><select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as StatusFilter)} className={selectClass}><option value="all">全部状态</option><option value="active">进行中与等待</option><option value="succeeded">已完成</option><option value="failed">失败与阻塞</option><option value="cancelled">已取消</option></select></label>
            {hasFilters && <button type="button" onClick={clearFilters} className="rounded-md px-2 py-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">清除筛选</button>}
          </div>
        </div>

        {error && (
          <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[12px] text-destructive" role="alert">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1">{error}</span><button type="button" onClick={() => void loadLibrary()} className="rounded border border-destructive/30 px-2 py-1 text-[10.5px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">重试</button>
          </div>
        )}

        <div className="mt-4" aria-live="polite">
          {loading && runs.length === 0 ? (
            <div className="space-y-2" role="status" aria-label="正在加载运行记录">
              <LoaderCircle aria-hidden="true" className="size-5 animate-spin text-brand" />
              {[0, 1, 2].map((item) => <div key={item} className="h-24 animate-pulse rounded-md border border-border bg-muted/30" />)}
            </div>
          ) : filteredRuns.length === 0 ? (
            <ChainEmptyState
              icon={History}
              title={runs.length === 0 ? "还没有运行记录" : "没有符合条件的运行"}
              description={runs.length === 0 ? "打开一条固定链路，输入具体需求并开始运行后，记录会出现在这里。" : "试试清除搜索词或切换链路、状态筛选。"}
              action={runs.length === 0 ? <button type="button" onClick={showLibrary} className={ghostButtonClass}>前往链路库</button> : <button type="button" onClick={clearFilters} className={ghostButtonClass}>清除筛选</button>}
            />
          ) : (
            <ul className="space-y-2" aria-label="运行记录列表">
              {filteredRuns.map((run) => {
                const versionNo = run.chainVersionId ? versionNumbers.get(run.chainVersionId) : null;
                const nodeRuns = nodeRunsOf(run);
                const completedNodes = nodeRuns.filter((node) => node.status === "succeeded").length;
                return (
                  <li key={run.id}>
                    <button type="button" onClick={() => void openRun(run.id)} aria-label={`打开运行详情：${chainNames.get(run.chainId) ?? "已删除链路"}，${CHAIN_STATUS_LABELS[run.status]}`} className="group flex w-full flex-col gap-3 rounded-md border border-border bg-background p-3 text-left hover:bg-accent/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand sm:flex-row sm:items-center">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <ChainStatusIcon status={run.status} className="mt-0.5 size-4" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="truncate text-[12.5px] font-medium">{chainNames.get(run.chainId) ?? "已删除链路"}</h2>
                            {versionNo !== null && versionNo !== undefined && <ChainBadge tone="neutral">v{versionNo}</ChainBadge>}
                            <ChainBadge tone="neutral">{MODE_LABELS[run.mode]}</ChainBadge>
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
                            <span>{formatDateTime(run.startedAt)}</span>
                            <span>节点 {completedNodes}/{nodeRuns.length} 完成</span>
                            <span>耗时 {run.status === "running" ? `${formatDuration(runDuration(run))}+` : formatDuration(runDuration(run))}</span>
                            <span>成本 {formatCost(run.usage.costUsd)}</span>
                          </div>
                          {run.error && <p className="mt-1.5 line-clamp-1 text-[10.5px] text-destructive">{run.error.message}</p>}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
                        <ChainBadge tone={statusTone(run.status)}><ChainStatusIcon status={run.status} />{CHAIN_STATUS_LABELS[run.status]}</ChainBadge>
                        <span className="inline-flex items-center gap-1 text-[10.5px] text-muted-foreground group-hover:text-foreground">打开详情<ArrowRight aria-hidden="true" className="size-3" /></span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-4 border-t border-border pt-3 text-[10.5px] text-muted-foreground" aria-label="运行统计">
          <span className="inline-flex items-center gap-1"><History aria-hidden="true" className="size-3" />共 {runTotal} 次{runs.length < runTotal ? `，已加载 ${runs.length}` : ""}</span>
          <span className="inline-flex items-center gap-1"><LoaderCircle aria-hidden="true" className="size-3" />进行中 {metrics?.activeRuns ?? activeCount}</span>
          <span className="inline-flex items-center gap-1"><CheckCircle2 aria-hidden="true" className="size-3" />已完成 {metrics?.succeededRuns ?? runs.filter((run) => run.status === "succeeded").length}</span>
          <span className="inline-flex items-center gap-1"><XCircle aria-hidden="true" className="size-3" />失败 {metrics?.failedRuns ?? runs.filter((run) => run.status === "failed").length}</span>
          {metrics?.successRate != null && <span>成功率 {Math.round(metrics.successRate * 100)}%</span>}
          {runs.length < runTotal && (
            <button type="button" onClick={() => void loadMoreRuns()} disabled={loading} className="ml-auto inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10.5px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-45">
              加载更多运行
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
