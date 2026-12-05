import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Ban,
  CircleAlert,
  Clock3,
  Coins,
  GitBranch,
  History,
  Layers,
  LoaderCircle,
  MessageSquareText,
  Pause,
  Play,
  RotateCcw,
  Square,
} from "lucide-react";
import { selectActiveRun, useChains } from "@/store/chain-store";
import {
  CHAIN_STATUS_LABELS,
  type ChainRun,
  type ChainRunMode,
  type ChainRunStatus,
} from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { ArtifactPanel } from "./ArtifactPanel";
import { RunTimeline } from "./RunTimeline";
import { nodeRunsOf, retryCountOf, runDurationMs, stringifyValue, summarizeValue } from "./NodeRunCard";
import { ChainBadge, ChainDialog, ChainEmptyState, ChainStatusIcon, formatCost, formatDuration } from "./chain-ui";

const ACTIVE_STATUSES: ChainRunStatus[] = ["idle", "running", "paused", "waiting_input", "waiting_permission", "blocked"];

const MODE_LABELS: Record<ChainRunMode, string> = {
  test: "测试运行",
  use: "正式使用",
};

const buttonClass = "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-[11.5px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-45";
const ghostButtonClass = cn(buttonClass, "border border-border bg-background text-foreground hover:bg-accent");
const primaryButtonClass = cn(buttonClass, "bg-brand text-brand-foreground hover:opacity-90");
const dangerButtonClass = cn(buttonClass, "border border-destructive/40 text-destructive hover:bg-destructive/10");

function statusTone(status: ChainRunStatus): "success" | "danger" | "warning" | "brand" | "neutral" {
  if (status === "succeeded") return "success";
  if (status === "failed" || status === "blocked") return "danger";
  if (status === "paused" || status === "waiting_input" || status === "waiting_permission") return "warning";
  if (status === "running") return "brand";
  return "neutral";
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function RunResultSummary({ run, onShowResult }: { run: ChainRun; onShowResult: () => void }) {
  const artifacts = run.artifacts ?? [];
  const output = summarizeValue(run.output, 420);

  if (run.status === "succeeded") {
    return (
      <section aria-label="成品摘要" className="rounded-lg border border-emerald-600/35 bg-emerald-500/5 p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 text-[12.5px] font-semibold"><GitBranch aria-hidden="true" className="size-3.5 text-brand" />成品摘要</h2>
            <p className="mt-1 text-[10.5px] text-muted-foreground">链路已运行完成，以下是本次运行的最终输出与产物入口。</p>
          </div>
          <button type="button" onClick={onShowResult} className={primaryButtonClass}>查看成品<ArrowRight aria-hidden="true" className="size-3.5" /></button>
        </div>
        <p className="mt-2.5 line-clamp-3 rounded border border-border bg-background px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">{output}</p>
        <details className="mt-2 rounded border border-border bg-background">
          <summary className="cursor-pointer px-2.5 py-1.5 text-[10.5px] font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">查看完整最终输出</summary>
          <pre className="max-h-64 overflow-auto border-t border-border px-2.5 py-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words">{stringifyValue(run.output)}</pre>
        </details>
        <p className="mt-2 text-[10px] text-muted-foreground">产物 {artifacts.length} 项 · 耗时 {formatDuration(runDurationMs(run))} · 成本 {formatCost(run.usage.costUsd)}</p>
      </section>
    );
  }

  if (run.status === "failed") {
    return (
      <section aria-label="运行失败摘要" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
        <div className="flex items-start gap-2">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div className="min-w-0">
            <h2 className="text-[12.5px] font-semibold text-destructive">本次运行失败</h2>
            <p className="mt-1 text-[10.5px] font-medium text-destructive">{run.error?.code ?? "RUN_FAILED"}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{run.error?.message ?? "链路执行中断，请查看失败节点日志后重试。"}</p>
          </div>
        </div>
      </section>
    );
  }

  if (run.status === "cancelled" || run.status === "blocked") {
    return (
      <section aria-label="运行结束摘要" className="rounded-lg border border-border bg-muted/25 p-3">
        <div className="flex items-start gap-2">
          <Ban aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <h2 className="text-[12.5px] font-semibold">{CHAIN_STATUS_LABELS[run.status]}</h2>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{run.error?.message ?? (run.status === "cancelled" ? "运行已取消，已完成节点的产物仍保留在产物面板中。" : "运行已阻塞，处理后可以重试失败节点。")}</p>
          </div>
        </div>
      </section>
    );
  }

  return null;
}

export function RunWorkspace() {
  const run = useChains(selectActiveRun);
  const selectedNodeId = useChains((state) => state.selectedNodeId);
  const versions = useChains((state) => state.library.versions);
  const assets = useChains((state) => state.library.assets);
  const selectNode = useChains((state) => state.selectNode);
  const controlRun = useChains((state) => state.controlRun);
  const createDraftFromVersion = useChains((state) => state.createDraftFromVersion);
  const showRuns = useChains((state) => state.showRuns);
  const showLibrary = useChains((state) => state.showLibrary);
  const [pending, setPending] = useState<"pause" | "resume" | "cancel" | "retry" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resultOpen, setResultOpen] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"cancel" | "recover" | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const active = run ? ACTIVE_STATUSES.includes(run.status) : false;

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const runId = run?.id ?? null;
  useEffect(() => {
    setResultOpen(false);
    setActionError(null);
  }, [runId]);

  const nodeRuns = useMemo(() => (run ? nodeRunsOf(run) : []), [run]);
  const waitingNodes = nodeRuns.filter((nodeRun) => nodeRun.status === "waiting_input" || nodeRun.status === "waiting_permission");
  const waitingNode = waitingNodes[0];
  const runningNodes = nodeRuns.filter((nodeRun) => nodeRun.status === "running");
  const succeededNodes = nodeRuns.filter((nodeRun) => nodeRun.status === "succeeded");
  const failedNodes = nodeRuns.filter((nodeRun) => nodeRun.status === "failed");
  const skippedNodes = nodeRuns.filter((nodeRun) => nodeRun.status === "skipped");
  const totalNodes = run?.definitionSnapshot.nodes.length ?? 0;
  const versionNo = run?.chainVersionId ? versions.find((version) => version.id === run.chainVersionId)?.versionNo : undefined;
  const chainName = run
    ? run.definitionSnapshot.name || assets.find((asset) => asset.id === run.chainId)?.name || "已删除链路"
    : "";
  const requiresRecoveryConfirmation = run?.status === "blocked"
    && ["APP_RESTART", "RUN_INTERRUPTED"].includes(run.blockedReason?.code ?? "");
  const canCreateDraft = Boolean(run?.chainVersionId)
    && assets.some((asset) => asset.id === run?.chainId && asset.status !== "archived");
  const currentName = runningNodes.length
    ? run?.definitionSnapshot.nodes.find((node) => node.id === runningNodes[0].nodeId)?.name ?? "未命名节点"
    : waitingNode
      ? run?.definitionSnapshot.nodes.find((node) => node.id === waitingNode.nodeId)?.name ?? "未命名节点"
      : null;

  const control = async (action: "pause" | "resume" | "cancel" | "retry", confirmedBy?: string) => {
    if (!run || pending) return;
    setPending(action);
    setActionError(null);
    try {
      await controlRun(run.id, action, confirmedBy);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
      setConfirmAction(null);
    }
  };

  if (!run) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-background p-6">
        <ChainEmptyState
          icon={History}
          title="还没有选中的运行"
          description="从运行记录里打开一次运行，或在链路库中使用一条固定链路，即可查看纵向执行时间线与产物。"
          action={<div className="flex flex-wrap justify-center gap-2"><button type="button" onClick={showRuns} className={ghostButtonClass}><History aria-hidden="true" className="size-3.5" />运行记录</button><button type="button" onClick={showLibrary} className={ghostButtonClass}><ArrowLeft aria-hidden="true" className="size-3.5" />链路库</button></div>}
        />
      </div>
    );
  }

  const canPause = run.status === "running";
  const canResume = run.status === "paused" || run.status === "blocked";
  const canCancel = ACTIVE_STATUSES.includes(run.status);
  const canRetry = run.status === "failed" || run.status === "blocked" || run.status === "cancelled";
  const stats = [
    { label: "Token", value: (run.usage.tokens ?? ((run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0))).toLocaleString("zh-CN"), icon: Coins, hint: `输入 ${(run.usage.inputTokens ?? 0).toLocaleString("zh-CN")} · 输出 ${(run.usage.outputTokens ?? 0).toLocaleString("zh-CN")}` },
    { label: "成本", value: formatCost(run.usage.costUsd), icon: Coins, hint: "本次运行累计花费" },
    { label: "耗时", value: formatDuration(runDurationMs(run, now)), icon: Clock3, hint: active ? "运行中，持续累计" : "从开始到结束" },
    { label: "并发", value: `${runningNodes.length} / ${run.definitionSnapshot.maxParallel || "—"}`, icon: Layers, hint: "当前并行节点 / 并行上限" },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      <header className="shrink-0 border-b border-border px-4 py-3 sm:px-6">
        <div className="mx-auto w-full max-w-7xl">
          <button type="button" onClick={showRuns} aria-label="返回运行记录" className="mb-2 inline-flex items-center gap-1.5 rounded-md text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
            <ArrowLeft aria-hidden="true" className="size-3.5" />运行记录
          </button>
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-[17px] font-semibold tracking-tight">{chainName}</h1>
                <ChainBadge tone={versionNo ? "neutral" : "draft"}>{versionNo ? `v${versionNo}` : "草稿运行"}</ChainBadge>
                <ChainBadge tone="neutral">{MODE_LABELS[run.mode]}</ChainBadge>
                <ChainBadge tone={statusTone(run.status)}><ChainStatusIcon status={run.status} />{CHAIN_STATUS_LABELS[run.status]}</ChainBadge>
              </div>
              <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
                <span>开始 {formatDateTime(run.startedAt)}</span>
                <span>节点 {succeededNodes.length}/{totalNodes} 完成</span>
                {currentName && <span>当前 {currentName}</span>}
                {retryCountOf(run) > 0 && <span>重试 {retryCountOf(run)} 次</span>}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canCreateDraft && (
                <button
                  type="button"
                  disabled={drafting}
                  onClick={async () => {
                    if (!run?.chainVersionId || drafting) return;
                    setDrafting(true);
                    setActionError(null);
                    try {
                      await createDraftFromVersion(run.chainVersionId);
                    } catch (cause) {
                      setActionError(cause instanceof Error ? cause.message : String(cause));
                      setDrafting(false);
                    }
                  }}
                  className={ghostButtonClass}
                >
                  {drafting ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <GitBranch aria-hidden="true" className="size-3.5" />}
                  {drafting ? "正在创建…" : "基于此版本修改"}
                </button>
              )}
              <button type="button" disabled={!canPause || pending !== null} onClick={() => void control("pause")} className={ghostButtonClass}>
                {pending === "pause" ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Pause aria-hidden="true" className="size-3.5" />}暂停
              </button>
              <button type="button" disabled={!canResume || pending !== null} onClick={() => requiresRecoveryConfirmation ? setConfirmAction("recover") : void control("resume")} className={primaryButtonClass}>
                {pending === "resume" ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Play aria-hidden="true" className="size-3.5" />}继续
              </button>
              <button type="button" disabled={!canCancel || pending !== null} onClick={() => setConfirmAction("cancel")} className={dangerButtonClass}>
                {pending === "cancel" ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Square aria-hidden="true" className="size-3.5" />}取消
              </button>
              <button type="button" disabled={!canRetry || pending !== null} onClick={() => void control("retry")} className={ghostButtonClass}>
                {pending === "retry" ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <RotateCcw aria-hidden="true" className="size-3.5" />}重试失败节点
              </button>
            </div>
          </div>
          {actionError && (
            <p role="alert" className="mt-2 flex items-start gap-1.5 rounded border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[10.5px] text-destructive">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3 shrink-0" />{actionError}
            </p>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto grid w-full max-w-7xl gap-4 2xl:grid-cols-[minmax(0,1fr)_340px] 2xl:items-start">
          <div className="min-w-0 space-y-3">
            {waitingNode && (
              <div role="status" className="flex items-start gap-2 rounded-md border border-amber-600/40 bg-amber-500/5 px-2.5 py-2 text-[10.5px] leading-relaxed text-amber-800 dark:text-amber-300">
                <MessageSquareText aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  链路停在「{run.definitionSnapshot.nodes.find((node) => node.id === waitingNode.nodeId)?.name ?? "未命名节点"}」，请在下方节点卡片内联完成{waitingNode.status === "waiting_permission" ? "权限确认" : "输入填写"}后继续运行。
                  {waitingNodes.length > 1 ? `当前共有 ${waitingNodes.length} 个节点在等待处理。` : ""}
                </span>
              </div>
            )}
            <RunResultSummary run={run} onShowResult={() => setResultOpen(true)} />
            <RunTimeline
              run={run}
              selectedNodeId={selectedNodeId}
              now={now}
              onSelectNode={selectNode}
            />
          </div>

          <aside className="min-w-0 space-y-3" aria-label="运行侧栏">
            <section aria-label="运行摘要" className="rounded-lg border border-border bg-card p-3">
              <h2 className="flex items-center gap-1.5 text-[12.5px] font-semibold"><Activity aria-hidden="true" className="size-3.5 text-brand" />运行摘要</h2>
              <dl className="mt-2 space-y-1.5 text-[10.5px]">
                {[
                  ["运行状态", CHAIN_STATUS_LABELS[run.status]],
                  ["运行模式", MODE_LABELS[run.mode]],
                  ["链路版本", versionNo ? `v${versionNo}` : "草稿快照"],
                  ["节点进度", `${succeededNodes.length}/${totalNodes} 完成`],
                  ["失败与跳过", `${failedNodes.length} 失败 · ${skippedNodes.length} 跳过`],
                  ["重试次数", `${retryCountOf(run)} 次`],
                  ["开始时间", formatDateTime(run.startedAt)],
                  ["结束时间", run.finishedAt ? formatDateTime(run.finishedAt) : active ? "运行中" : "—"],
                ].map(([label, value]) => (
                  <div key={String(label)} className="flex items-start justify-between gap-2">
                    <dt className="shrink-0 text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 text-right font-medium break-words">{value}</dd>
                  </div>
                ))}
              </dl>
              <div className="mt-2 border-t border-border/70 pt-2">
                <h3 className="text-[10.5px] font-medium text-muted-foreground">本次需求</h3>
                <p className="mt-1 line-clamp-4 text-[10.5px] leading-relaxed break-words">{summarizeValue(run.input, 240)}</p>
              </div>
              {selectedNodeId && (
                <p className="mt-2 rounded border border-brand/20 bg-brand-soft/40 px-2 py-1.5 text-[10px] leading-relaxed text-brand">
                  已选中「{run.definitionSnapshot.nodes.find((node) => node.id === selectedNodeId)?.name ?? selectedNodeId}」，详情见时间线中的节点卡片。
                </p>
              )}
              {nodeRuns.length === 0 && <p className="mt-2 text-[10px] text-muted-foreground">运行尚未产生节点记录。</p>}
            </section>

            <ArtifactPanel run={run} onShowResult={() => setResultOpen(true)} />
          </aside>
        </div>
      </div>

      <footer className="shrink-0 border-t border-border px-4 py-2 sm:px-6">
        <dl className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-5 gap-y-1.5" aria-label="运行统计">
          {stats.map(({ label, value, icon: Icon, hint }) => (
            <div key={label} className="flex items-baseline gap-1.5" title={hint}>
              <dt className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"><Icon aria-hidden="true" className="size-3" />{label}</dt>
              <dd className="font-mono text-[12px] font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
          {run.error && <span className="ml-auto text-[10px] text-destructive">{run.error.message}</span>}
        </dl>
      </footer>

      {confirmAction && (
        <ChainDialog
          title={confirmAction === "cancel" ? "取消这次运行？" : "确认恢复运行？"}
          description={confirmAction === "cancel" ? "取消后未完成节点会停止，已生成的产物仍会保留。" : "应用重启后，受影响节点会从节点边界重新执行，可能再次触发工具、脚本或外部副作用。"}
          onClose={() => { if (!pending) setConfirmAction(null); }}
          className="max-w-md"
        >
          <div className={cn("rounded-md border px-3 py-2.5 text-[11.5px] leading-relaxed", confirmAction === "cancel" ? "border-destructive/30 bg-destructive/5 text-destructive" : "border-amber-600/40 bg-amber-500/5 text-amber-900 dark:text-amber-200")}>
            {confirmAction === "cancel" ? "确定停止当前运行吗？这不会删除已完成节点的结果。" : `本次恢复将重跑 ${nodeRuns.filter((nodeRun) => nodeRun.error?.code === "APP_RESTART" || nodeRun.error?.code === "RUN_INTERRUPTED").length} 个受影响节点。请确认你接受可能的重复执行。`}
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" data-autofocus onClick={() => setConfirmAction(null)} disabled={pending !== null} className={ghostButtonClass}>返回</button>
            <button type="button" onClick={() => void control(confirmAction === "cancel" ? "cancel" : "resume", "local-user")} disabled={pending !== null} className={cn(buttonClass, confirmAction === "cancel" ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : "bg-brand text-brand-foreground hover:bg-brand/90")}>
              {pending === "cancel" || pending === "resume" ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : null}{pending === "cancel" || pending === "resume" ? "处理中…" : confirmAction === "cancel" ? "确认取消" : "确认恢复"}
            </button>
          </div>
        </ChainDialog>
      )}

      {resultOpen && (
        <ChainDialog title="成品" description={`${chainName} · ${versionNo ? `v${versionNo}` : "草稿快照"} · ${CHAIN_STATUS_LABELS[run.status]}`} onClose={() => setResultOpen(false)} className="max-w-3xl">
          <ArtifactPanel run={run} variant="result" />
        </ChainDialog>
      )}
    </div>
  );
}
