import {
  Archive,
  Clock3,
  GitBranch,
  History,
  Layers3,
  Plus,
  Workflow,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import type { ChainRunStatus } from "@/lib/chain-types";
import { cn } from "@/lib/utils";

/** store 里是英文枚举，界面上统一走中文标签 */
const RUN_STATUS_LABEL: Record<ChainRunStatus, string> = {
  idle: "空闲",
  running: "运行中",
  paused: "已暂停",
  waiting_input: "等待输入",
  waiting_permission: "等待授权",
  blocked: "受阻",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export function ChainSidebar() {
  const assets = useChains((state) => state.library.assets);
  const drafts = useChains((state) => state.library.drafts);
  const runs = useChains((state) => state.library.runs);
  const view = useChains((state) => state.view);
  const selectedDraftId = useChains((state) => state.selectedDraftId);
  const selectedRunId = useChains((state) => state.selectedRunId);
  const openDraft = useChains((state) => state.openDraft);
  const openRun = useChains((state) => state.openRun);
  const showLibrary = useChains((state) => state.showLibrary);
  const showRuns = useChains((state) => state.showRuns);
  const openNewChain = useChains((state) => state.openNewChain);
  const requestAsset = useChains((state) => state.requestAsset);

  const fixed = assets.filter((asset) => asset.status === "fixed" && !asset.archivedAt);
  const activeDrafts = drafts.filter((draft) => !assets.find((asset) => asset.id === draft.chainId)?.archivedAt);
  const recentRuns = runs.slice(0, 8);

  return (
    <aside className="flex h-full min-h-0 w-[272px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
      <div className="space-y-2 p-2.5">
        <button
          onClick={openNewChain}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2.5 text-body font-medium text-primary-foreground transition-opacity hover:opacity-90"
        >
          <Plus className="size-4" />
          新建链路
        </button>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={showLibrary}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-body transition-colors",
              view === "library" || view === "design"
                ? "border-brand/40 bg-brand/10 text-brand"
                : "border-border text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
            )}
          >
            <Layers3 className="size-3.5" />
            链路库
          </button>
          <button
            onClick={showRuns}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-body transition-colors",
              view === "runs" || view === "run"
                ? "border-brand/40 bg-brand/10 text-brand"
                : "border-border text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
            )}
          >
            <History className="size-3.5" />
            运行记录
          </button>
        </div>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3" aria-label="链路导航">
        <SidebarSection title="固定链路" count={fixed.length} icon={Workflow} empty="还没有固定链路" />
        <div className="space-y-0.5">
          {fixed.map((asset) => {
            const version = asset.defaultVersionId
              ? useChains.getState().library.versions.find((item) => item.id === asset.defaultVersionId)
              : null;
            return (
              <button
                key={asset.id}
                onClick={() => requestAsset(asset.id)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-sidebar-accent/60"
              >
                <Workflow className="size-4 shrink-0 text-brand" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium">{asset.name}</span>
                  <span className="block truncate text-caption text-muted-foreground">
                    {version ? `v${version.versionNo}` : "固定版本"} · {asset.reuseCount ?? 0} 次复用
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <SidebarSection title="临时链路" count={activeDrafts.length} icon={GitBranch} empty="没有临时草稿" />
        <div className="space-y-0.5">
          {activeDrafts.map((draft) => (
            <button
              key={draft.id}
              onClick={() => void openDraft(draft.id)}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg border border-dashed px-2 py-2 text-left transition-colors",
                selectedDraftId === draft.id && view === "design"
                  ? "border-brand/50 bg-brand/10"
                  : "border-border/70 hover:bg-sidebar-accent/60",
              )}
            >
              <GitBranch className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium">{draft.definition.name || "未命名链路"}</span>
                <span className="block truncate text-caption text-muted-foreground">
                  {draft.definition.nodes.length} 个节点 · {draft.testReports[0]?.eligibleToFix ? "待固定" : "草稿"}
                </span>
              </span>
            </button>
          ))}
        </div>

        <SidebarSection title="最近运行" count={runs.length} icon={Clock3} empty="还没有运行记录" />
        <div className="space-y-0.5">
          {recentRuns.map((run) => (
            <button
              key={run.id}
              onClick={() => void openRun(run.id)}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors",
                selectedRunId === run.id && view === "run" ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60",
              )}
            >
              <Clock3 className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body">{run.definitionSnapshot.name}</span>
                <span className="block truncate text-caption text-muted-foreground">
                  {new Date(run.startedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              </span>
              <span className="text-meta text-muted-foreground">{RUN_STATUS_LABEL[run.status] ?? run.status}</span>
            </button>
          ))}
        </div>
      </nav>

      <div className="border-t border-border/60 p-2.5 text-caption leading-5 text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <Archive className="size-3.5" />
          归档不会删除运行记录
        </div>
      </div>
    </aside>
  );
}

function SidebarSection({
  title,
  count,
  icon: Icon,
  empty,
}: {
  title: string;
  count: number;
  icon: typeof Workflow;
  empty: string;
}) {
  return (
    <div className="flex items-baseline justify-between px-2 pb-1.5 pt-3">
      <span className="flex items-center gap-1.5 text-caption font-medium tracking-wide text-muted-foreground">
        <Icon className="size-3.5" />
        {title}
      </span>
      <span className="text-caption tabular-nums text-muted-2">{count}</span>
      {count === 0 && <span className="sr-only">{empty}</span>}
    </div>
  );
}
