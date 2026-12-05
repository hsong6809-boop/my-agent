import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  Download,
  FilePenLine,
  Filter,
  GitBranch,
  History,
  Layers3,
  LoaderCircle,
  MessageSquareText,
  PencilLine,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  Workflow,
  X,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import type { SessionInfo } from "@/lib/types";
import type { SkillRecord } from "@/lib/runtime-types";
import {
  CHAIN_NODE_LABELS,
  CHAIN_STATUS_LABELS,
  type ChainAsset,
  type ChainAssetStatus,
  type ChainCreateInput,
  type ChainDraft,
  type ChainNodeType,
  type ChainVersion,
} from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import {
  ChainBadge,
  ChainDialog,
  ChainEmptyState,
  ChainNodeIcon,
  ChainStatusIcon,
  formatCost,
  formatDuration,
  summarizeNodeTypes,
} from "./chain-ui";
import { ChainCapabilityCard } from "./ChainCapabilityCard";
import { VersionPanel } from "./VersionPanel";

const ONBOARDING_KEY = "chain-library-onboarding-v1";
type AssetFilter = "all" | "fixed" | "testing" | "ready" | "draft" | "archived";
type Confirmation = { type: "archive" | "delete"; asset: ChainAsset };

const buttonClass = "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-45";
const smallButtonClass = "inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[10.5px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-45";
const ghostButtonClass = cn(buttonClass, "border border-border bg-background text-foreground hover:bg-accent");
const primaryButtonClass = cn(buttonClass, "bg-brand text-brand-foreground hover:bg-brand/90");
const smallGhostButtonClass = cn(smallButtonClass, "border border-border bg-background text-foreground hover:bg-accent");
const fieldClass = "w-full rounded-md border border-border bg-background px-3 py-2 text-[12.5px] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";
const selectClass = "rounded-md border border-border bg-background py-2 pl-3 pr-8 text-[11.5px] text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

const ASSET_STATUS: Record<ChainAssetStatus, { label: string; tone: "fixed" | "draft" | "testing" | "neutral" }> = {
  draft: { label: "草稿", tone: "draft" },
  testing: { label: "测试中", tone: "testing" },
  ready: { label: "待固定", tone: "testing" },
  fixed: { label: "已固定", tone: "fixed" },
  archived: { label: "已归档", tone: "neutral" },
};

const EXAMPLES = [
  {
    title: "对标漫剧剧本",
    description: "从题材参考到分集正文，并检查钩子与一致性。",
    requirement: "制作对标漫剧剧本的链路：从题材和参考剧本出发，完成人物设定、分集大纲、场纲和分集正文，检查开场钩子、节奏、人物动机与前后一致性，输出可继续制作的剧本和问题清单。",
  },
  {
    title: "用户反馈改进",
    description: "汇总反馈、归纳问题并形成产品改进方案。",
    requirement: "把一批用户反馈整理成产品改进方案的链路：去重和分类反馈，识别高频问题与影响范围，提出有依据的改进建议，并输出优先级、验收标准和负责人建议。",
  },
  {
    title: "长文多平台改写",
    description: "拆解长文，生成多平台内容并自动质检。",
    requirement: "把一篇长文拆解为多平台内容的链路：提炼核心观点，生成公众号、短视频和社交媒体版本，检查事实一致性、平台长度与表达风格，输出内容包和质检报告。",
  },
];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function versionFor(asset: ChainAsset, versionsByChain: Map<string, ChainVersion[]>): ChainVersion | undefined {
  const versions = versionsByChain.get(asset.id) ?? [];
  return versions.find((version) => version.id === asset.defaultVersionId) ?? versions[0];
}

function matchesAssetFilter(asset: ChainAsset, filter: AssetFilter): boolean {
  if (filter === "archived") return asset.status === "archived";
  // 固定链路区只列已固定资产；待固定、测试中与草稿由下面的草稿区呈现。
  if (filter === "fixed" || filter === "all") return asset.status === "fixed";
  return false;
}

function NodeSummary({ nodes }: { nodes: ChainVersion["definition"]["nodes"] }) {
  if (nodes.length === 0) return <span className="text-[10.5px] text-muted-foreground">暂无节点</span>;
  const counts = new Map<ChainNodeType, number>();
  for (const node of nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap gap-1.5" aria-hidden="true">
        {(Object.keys(CHAIN_NODE_LABELS) as ChainNodeType[]).filter((type) => counts.has(type)).map((type) => <ChainNodeIcon key={type} type={type} />)}
      </div>
      <p className="mt-1 truncate text-[10.5px] text-muted-foreground" title={summarizeNodeTypes(nodes)}>{summarizeNodeTypes(nodes)}</p>
    </div>
  );
}

function AssetCard({
  asset,
  version,
  onUse,
  onVersions,
  onEdit,
  onExport,
  onArchive,
  onDelete,
  busy,
}: {
  asset: ChainAsset;
  version?: ChainVersion;
  onUse: () => void;
  onVersions: () => void;
  onEdit: () => void;
  onExport: () => void;
  onArchive: () => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const status = ASSET_STATUS[asset.status];
  return (
    <article className="flex min-w-0 flex-col rounded-lg border border-border bg-background p-4">
      <button type="button" onClick={onUse} aria-label={`${asset.status === "archived" ? "查看" : "使用"}链路：${asset.name}`} className="min-w-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate text-[13.5px] font-semibold">{asset.name}</h3>
          <ChainBadge tone={status.tone}><ChainStatusIcon status={asset.status} />{status.label}</ChainBadge>
        </div>
        <p className="mt-2 line-clamp-2 min-h-10 text-[11.5px] leading-relaxed text-muted-foreground">{asset.description || version?.definition.description || "已验证的可复用工作流。"}</p>
      </button>

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {version && <ChainBadge tone="brand">v{version.versionNo}</ChainBadge>}
        {asset.defaultVersionId === version?.id && <ChainBadge tone="neutral">默认版本</ChainBadge>}
        {asset.tags.slice(0, 2).map((tag) => <ChainBadge key={tag} tone="neutral"><Tag aria-hidden="true" className="mr-1 size-3" />{tag}</ChainBadge>)}
      </div>

      <div className="mt-3 border-t border-border pt-3"><NodeSummary nodes={version?.definition.nodes ?? []} /></div>

      <dl className="mt-3 grid grid-cols-2 gap-2 text-[10.5px]">
        <div><dt className="text-muted-foreground">最近运行</dt><dd className="mt-1 flex items-center gap-1.5">{asset.lastRunStatus ? <><ChainStatusIcon status={asset.lastRunStatus} /><span>{CHAIN_STATUS_LABELS[asset.lastRunStatus]}</span></> : <><CircleDashed aria-hidden="true" className="size-3.5 text-muted-foreground" /><span className="text-muted-foreground">暂无运行</span></>}</dd></div>
        <div><dt className="text-muted-foreground">复用次数</dt><dd className="mt-1 font-medium text-foreground">{asset.reuseCount ?? 0} 次</dd></div>
      </dl>
      <p className="mt-2 text-[10px] text-muted-foreground">更新于 {formatDateTime(asset.updatedAt)}{asset.lastRunAt ? ` · 最近运行 ${formatDateTime(asset.lastRunAt)}` : ""}</p>

      <div className="mt-auto flex flex-wrap gap-1.5 border-t border-border pt-3">
        <button type="button" onClick={onUse} aria-label={`${asset.status === "archived" ? "查看" : "使用"}链路：${asset.name}`} className={cn(smallButtonClass, asset.status === "archived" ? "border border-border hover:bg-accent" : "bg-brand text-brand-foreground hover:bg-brand/90")}><Play aria-hidden="true" className="size-3" />{asset.status === "archived" ? "查看" : "使用链路"}</button>
        <button type="button" onClick={onVersions} aria-label={`查看 ${asset.name} 的版本历史`} className={smallGhostButtonClass}><History aria-hidden="true" className="size-3" />版本</button>
        <button type="button" onClick={onEdit} disabled={!version || busy} aria-label={`修改链路 ${asset.name} 并创建草稿`} className={smallGhostButtonClass}><PencilLine aria-hidden="true" className="size-3" />修改</button>
        <button type="button" onClick={onExport} disabled={busy} aria-label={`导出链路 ${asset.name}`} className={smallGhostButtonClass}>{busy ? <LoaderCircle aria-hidden="true" className="size-3 animate-spin" /> : <Download aria-hidden="true" className="size-3" />}导出</button>
        {asset.status !== "archived" && <button type="button" onClick={onArchive} disabled={busy} aria-label={`归档链路 ${asset.name}`} className={smallGhostButtonClass}><Archive aria-hidden="true" className="size-3" />归档</button>}
        <button type="button" onClick={onDelete} disabled={busy} aria-label={`删除链路 ${asset.name}`} className={cn(smallButtonClass, "text-destructive hover:bg-destructive/10")}><Trash2 aria-hidden="true" className="size-3" />删除</button>
      </div>
    </article>
  );
}

function DraftCard({ draft, asset, parentVersion, onOpen }: { draft: ChainDraft; asset?: ChainAsset; parentVersion?: ChainVersion; onOpen: () => void }) {
  const latestReport = draft.testReports[0];
  const ready = latestReport?.eligibleToFix === true;
  return (
    <article className="flex min-w-0 flex-col rounded-lg border border-dashed border-border bg-background p-4">
      <button type="button" onClick={onOpen} aria-label={`继续设计链路：${draft.definition.name}`} className="min-w-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
        <div className="flex flex-wrap items-center gap-2"><h3 className="min-w-0 flex-1 truncate text-[13.5px] font-semibold">{draft.definition.name || asset?.name || "未命名链路"}</h3><ChainBadge tone="draft"><FilePenLine aria-hidden="true" className="mr-1 size-3" />{ready ? "待固定" : latestReport ? "测试中" : "草稿"}</ChainBadge></div>
        <p className="mt-2 line-clamp-2 min-h-10 text-[11.5px] leading-relaxed text-muted-foreground">{draft.definition.description || "正在与链路架构师一起设计、测试和修正。"}</p>
      </button>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {parentVersion && <ChainBadge tone="neutral">基于 v{parentVersion.versionNo}</ChainBadge>}
        {draft.sourceAgentSessionId && <ChainBadge tone="brand"><Bot aria-hidden="true" className="mr-1 size-3" />来自 Agent 会话</ChainBadge>}
        {draft.sourceSkillId && <ChainBadge tone="brand"><Sparkles aria-hidden="true" className="mr-1 size-3" />来自 Skill</ChainBadge>}
      </div>
      <div className="mt-3 border-t border-dashed border-border pt-3"><NodeSummary nodes={draft.definition.nodes} /></div>
      <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
        {latestReport ? <span>最近通过率 {Math.round(latestReport.passRate * 100)}% · 平均成本 {formatCost(latestReport.averageCostUsd)} · 最差耗时 {formatDuration(latestReport.worstDurationMs)}</span> : <span>{draft.definition.nodes.length} 个节点 · 尚未试跑</span>}
      </div>
      <p className="mt-2 text-[10px] text-muted-foreground">更新于 {formatDateTime(draft.updatedAt)}</p>
      <div className="mt-auto border-t border-dashed border-border pt-3"><button type="button" onClick={onOpen} aria-label={`继续设计 ${draft.definition.name}`} className={cn(smallButtonClass, "w-full border border-border hover:bg-accent")}><FilePenLine aria-hidden="true" className="size-3" />继续设计<ChevronRight aria-hidden="true" className="ml-auto size-3" /></button></div>
    </article>
  );
}

function FirstRunGuide({ onCreate, onRuns, onDismiss }: { onCreate: () => void; onRuns: () => void; onDismiss: () => void }) {
  const steps = [
    { icon: Layers3, title: "选择固定链路", description: "从经过验证的工作流开始，草稿不会被当作正式能力。" },
    { icon: MessageSquareText, title: "输入具体需求", description: "描述本次任务和可选参数，不需要重新设计流程。" },
    { icon: Play, title: "观察流转与产物", description: "查看节点状态、人工确认、成本耗时和最终成品。" },
  ];
  return (
    <section className="mb-6 rounded-lg border border-brand/35 bg-brand-soft/25 p-4 sm:p-5" aria-labelledby="first-guide-heading">
      <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 id="first-guide-heading" className="text-[13px] font-semibold">三步开始使用链路</h2><p className="mt-1 text-[11.5px] text-muted-foreground">链路库保存已验证的工作流；临时草稿只在设计区出现。</p></div><button type="button" onClick={onDismiss} aria-label="关闭首次引导" className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><X aria-hidden="true" className="size-4" /></button></div>
      <ol className="mt-4 grid gap-3 md:grid-cols-3">{steps.map((step, index) => <li key={step.title} className="rounded-md border border-border bg-background p-3"><div className="flex items-center gap-2"><span className="flex size-5 items-center justify-center rounded-sm bg-brand text-[10px] font-semibold text-brand-foreground">{index + 1}</span><step.icon aria-hidden="true" className="size-3.5 text-muted-foreground" /><h3 className="text-[11.5px] font-medium">{step.title}</h3></div><p className="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">{step.description}</p></li>)}</ol>
      <div className="mt-4 flex flex-wrap gap-2"><button type="button" onClick={onCreate} aria-label="新建第一条链路" className={primaryButtonClass}><Plus aria-hidden="true" className="size-3.5" />新建第一条链路</button><button type="button" onClick={onRuns} aria-label="查看运行记录" className={ghostButtonClass}><History aria-hidden="true" className="size-3.5" />查看运行记录</button></div>
    </section>
  );
}

export function ChainLibraryView() {
  const assets = useChains((state) => state.library.assets);
  const drafts = useChains((state) => state.library.drafts);
  const versions = useChains((state) => state.library.versions);
  const loading = useChains((state) => state.loading);
  const error = useChains((state) => state.error);
  const notice = useChains((state) => state.notice);
  const loadLibrary = useChains((state) => state.loadLibrary);
  const newChainOpen = useChains((state) => state.newChainOpen);
  const requestedAssetId = useChains((state) => state.requestedAssetId);
  const requestAsset = useChains((state) => state.requestAsset);
  const clearRequestedAsset = useChains((state) => state.clearRequestedAsset);
  const openNewChain = useChains((state) => state.openNewChain);
  const openDraft = useChains((state) => state.openDraft);
  const createDraftFromVersion = useChains((state) => state.createDraftFromVersion);
  const exportChain = useChains((state) => state.exportChain);
  const importChain = useChains((state) => state.importChain);
  const archive = useChains((state) => state.archive);
  const remove = useChains((state) => state.remove);
  const showLibrary = useChains((state) => state.showLibrary);
  const showRuns = useChains((state) => state.showRuns);
  const clearNotice = useChains((state) => state.clearNotice);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AssetFilter>("all");
  const [selectedChainId, setSelectedChainId] = useState<string | null>(null);
  const [versionPanelId, setVersionPanelId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [showGuide, setShowGuide] = useState(() => {
    try { return window.localStorage.getItem(ONBOARDING_KEY) !== "done"; } catch { return true; }
  });
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (newChainOpen) {
      setSelectedChainId(null);
      setVersionPanelId(null);
    }
  }, [newChainOpen]);
  useEffect(() => {
    const handleOpenAsset = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string" && detail) requestAsset(detail);
    };
    window.addEventListener("chain:open-asset", handleOpenAsset);
    return () => window.removeEventListener("chain:open-asset", handleOpenAsset);
  }, [requestAsset]);
  useEffect(() => {
    if (!requestedAssetId) return;
    setSelectedChainId(requestedAssetId);
    setVersionPanelId(null);
    setConfirmation(null);
    clearRequestedAsset();
  }, [clearRequestedAsset, requestedAssetId]);

  const dismissGuide = useCallback(() => {
    setShowGuide(false);
    try { window.localStorage.setItem(ONBOARDING_KEY, "done"); } catch { /* Storage can be unavailable in embedded views. */ }
  }, []);

  const assetMap = useMemo(() => new Map(assets.map((asset) => [asset.id, asset])), [assets]);
  const versionsByChain = useMemo(() => {
    const map = new Map<string, ChainVersion[]>();
    for (const version of versions) {
      const list = map.get(version.chainId) ?? [];
      list.push(version);
      map.set(version.chainId, list);
    }
    for (const list of map.values()) list.sort((a, b) => b.versionNo - a.versionNo);
    return map;
  }, [versions]);
  const versionById = useMemo(() => new Map(versions.map((version) => [version.id, version])), [versions]);
  const keyword = query.trim().toLocaleLowerCase();

  const visibleAssets = useMemo(() => assets.filter((asset) => {
    if (!matchesAssetFilter(asset, filter)) return false;
    if (!keyword) return true;
    const version = versionFor(asset, versionsByChain);
    return [asset.name, asset.description, ...asset.tags, summarizeNodeTypes(version?.definition.nodes ?? [])].join(" ").toLocaleLowerCase().includes(keyword);
  }), [assets, filter, keyword, versionsByChain]);

  const visibleDrafts = useMemo(() => drafts.filter((draft) => {
    if (filter === "fixed" || filter === "archived") return false;
    if (assetMap.get(draft.chainId)?.status === "archived") return false;
    const latestReport = draft.testReports[0];
    const stage = latestReport ? (latestReport.eligibleToFix ? "ready" : "testing") : "draft";
    if (filter !== "all" && filter !== stage) return false;
    if (!keyword) return true;
    const asset = assetMap.get(draft.chainId);
    return [draft.definition.name, draft.definition.description, asset?.name ?? "", ...asset?.tags ?? [], summarizeNodeTypes(draft.definition.nodes)].join(" ").toLocaleLowerCase().includes(keyword);
  }), [assetMap, drafts, filter, keyword]);

  const handleExport = async (asset: ChainAsset) => {
    setBusyId(asset.id);
    setActionError(null);
    try {
      const json = await exportChain(asset.id);
      const version = versionFor(asset, versionsByChain);
      const filename = `${asset.name.replace(/[\\/:*?"<>|]/g, "-").trim() || "chain"}-v${version?.versionNo ?? "latest"}.json`;
      const result = await window.agent.exportFile(filename, json);
      if (result.error) throw new Error(result.error);
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleEdit = async (asset: ChainAsset) => {
    const version = versionFor(asset, versionsByChain);
    if (!version) return;
    setBusyId(asset.id);
    setActionError(null);
    try {
      await createDraftFromVersion(version.id);
      setVersionPanelId(null);
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleImport = async (file: File) => {
    setImporting(true);
    setActionError(null);
    try {
      await importChain(await file.text());
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setImporting(false);
    }
  };

  const confirmAction = async () => {
    if (!confirmation) return;
    setBusyId(confirmation.asset.id);
    setActionError(null);
    try {
      if (confirmation.type === "archive") await archive(confirmation.asset.id);
      else await remove(confirmation.asset.id);
      setConfirmation(null);
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const clearFilters = () => { setQuery(""); setFilter("all"); };
  const firstVisit = showGuide && !loading && !error && assets.length === 0 && drafts.length === 0;

  return (
    <>
      {selectedChainId ? (
        <ChainCapabilityCard chainId={selectedChainId} onBack={() => { setSelectedChainId(null); showLibrary(); }} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto bg-background text-foreground">
          <div className="mx-auto w-full max-w-7xl px-4 py-5 sm:px-6 lg:px-8">
            <header className="flex flex-col gap-4 border-b border-border pb-5 lg:flex-row lg:items-start lg:justify-between">
              <div><div className="flex items-center gap-2"><Workflow aria-hidden="true" className="size-5 text-brand" /><h1 className="text-[20px] font-semibold tracking-tight">链路库</h1></div><p className="mt-1.5 text-[12px] text-muted-foreground">保存经过验证的工作流，针对具体需求反复运行。</p></div>
              <div className="flex flex-wrap gap-2"><button type="button" onClick={showRuns} aria-label="查看运行记录" className={ghostButtonClass}><History aria-hidden="true" className="size-3.5" />运行记录</button><button type="button" onClick={() => importRef.current?.click()} disabled={importing} aria-label="导入链路 JSON" className={ghostButtonClass}>{importing ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Upload aria-hidden="true" className="size-3.5" />}导入</button><button type="button" onClick={openNewChain} aria-label="新建链路" className={primaryButtonClass}><Plus aria-hidden="true" className="size-3.5" />新建链路</button><input ref={importRef} type="file" accept="application/json,.json" className="hidden" aria-label="选择链路 JSON 文件" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void handleImport(file); }} /></div>
            </header>

            {notice && <div className="mt-4 flex items-center gap-2 rounded-md border border-emerald-600/35 bg-emerald-600/5 px-3 py-2 text-[11.5px] text-emerald-800 dark:text-emerald-300" role="status"><CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" /><span className="min-w-0 flex-1">{notice}</span><button type="button" onClick={clearNotice} aria-label="关闭提示" className="rounded p-0.5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><X aria-hidden="true" className="size-3.5" /></button></div>}
            {(error || actionError) && <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[12px] text-destructive" role="alert"><AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1">{actionError ?? error}</span>{error && !actionError && <button type="button" onClick={() => void loadLibrary()} aria-label="重新加载链路库" className="rounded border border-destructive/30 px-2 py-1 text-[10.5px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">重试</button>}{actionError && <button type="button" onClick={() => setActionError(null)} aria-label="关闭错误提示" className="rounded p-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><X aria-hidden="true" className="size-3.5" /></button>}</div>}

            <div className="mt-5 flex flex-col gap-2 lg:flex-row lg:items-center">
              <label className="relative min-w-0 flex-1"><span className="sr-only">搜索链路</span><Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" /><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、描述、标签或节点类型…" className="w-full rounded-md border border-border bg-background py-2 pl-9 pr-3 text-[11.5px] placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand" /></label>
              <div className="flex items-center gap-2"><Filter aria-hidden="true" className="size-3.5 text-muted-foreground" /><label><span className="sr-only">筛选链路</span><select value={filter} onChange={(event) => setFilter(event.target.value as AssetFilter)} className={selectClass}><option value="all">全部状态</option><option value="fixed">已固定</option><option value="ready">待固定</option><option value="testing">测试中</option><option value="draft">草稿</option><option value="archived">已归档</option></select></label>{(query || filter !== "all") && <button type="button" onClick={clearFilters} aria-label="清除链路筛选" className="rounded-md px-2 py-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">清除筛选</button>}</div>
            </div>

            {firstVisit && <div className="mt-5"><FirstRunGuide onCreate={openNewChain} onRuns={showRuns} onDismiss={dismissGuide} /></div>}

            {loading && assets.length === 0 && drafts.length === 0 ? (
              <div className="mt-6 grid gap-3 sm:grid-cols-2 2xl:grid-cols-3" role="status" aria-label="正在加载链路库"><LoaderCircle aria-hidden="true" className="size-5 animate-spin text-brand" />{[0, 1, 2].map((item) => <div key={item} className="h-56 animate-pulse rounded-lg border border-border bg-muted/25" />)}</div>
            ) : (
              <div className="mt-6 space-y-7">
                <section aria-labelledby="fixed-chains-heading">
                  <div className="mb-3 flex items-end justify-between gap-3"><div><h2 id="fixed-chains-heading" className="text-[13px] font-semibold">固定链路</h2><p className="mt-0.5 text-[10.5px] text-muted-foreground">已通过测试，可直接用于具体任务。</p></div><span className="text-[10.5px] text-muted-foreground">{visibleAssets.length} 条</span></div>
                  {visibleAssets.length ? <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">{visibleAssets.map((asset) => <AssetCard key={asset.id} asset={asset} version={versionFor(asset, versionsByChain)} busy={busyId === asset.id} onUse={() => setSelectedChainId(asset.id)} onVersions={() => setVersionPanelId(asset.id)} onEdit={() => void handleEdit(asset)} onExport={() => void handleExport(asset)} onArchive={() => setConfirmation({ type: "archive", asset })} onDelete={() => setConfirmation({ type: "delete", asset })} />)}</div> : <ChainEmptyState icon={Workflow} title={assets.length === 0 ? "还没有固定链路" : "没有符合条件的固定链路"} description={assets.length === 0 ? "从需求、Agent 会话或 Skill 创建临时链路，测试通过并确认后即可固定。" : "试试清除搜索词或切换状态筛选。"} action={assets.length === 0 ? <button type="button" onClick={openNewChain} className={primaryButtonClass}><Plus aria-hidden="true" className="size-3.5" />新建链路</button> : <button type="button" onClick={clearFilters} className={ghostButtonClass}>清除筛选</button>} />}
                </section>

                <section aria-labelledby="draft-chains-heading">
                  <div className="mb-3 flex items-end justify-between gap-3"><div><div className="flex items-center gap-2"><h2 id="draft-chains-heading" className="text-[13px] font-semibold">临时草稿</h2><ChainBadge tone="draft"><FilePenLine aria-hidden="true" className="mr-1 size-3" />设计区</ChainBadge></div><p className="mt-0.5 text-[10.5px] text-muted-foreground">虚线卡片尚未固定，修改不会影响正式版本。</p></div><span className="text-[10.5px] text-muted-foreground">{visibleDrafts.length} 个</span></div>
                  {visibleDrafts.length ? <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">{visibleDrafts.map((draft) => <DraftCard key={draft.id} draft={draft} asset={assetMap.get(draft.chainId)} parentVersion={draft.parentVersionId ? versionById.get(draft.parentVersionId) : undefined} onOpen={() => void openDraft(draft.id)} />)}</div> : <ChainEmptyState icon={FilePenLine} title={drafts.length === 0 ? "还没有临时草稿" : "没有符合条件的草稿"} description={drafts.length === 0 ? "新建链路、修改固定链路，或从 Agent 会话与 Skill 沉淀，都会先进入设计区。" : "试试清除搜索词或切换状态筛选。"} action={drafts.length === 0 ? <button type="button" onClick={openNewChain} className={ghostButtonClass}><Plus aria-hidden="true" className="size-3.5" />新建链路</button> : <button type="button" onClick={clearFilters} className={ghostButtonClass}>清除筛选</button>} />}
                </section>
              </div>
            )}
          </div>
        </div>
      )}

      {versionPanelId && <VersionPanel chainId={versionPanelId} onClose={() => setVersionPanelId(null)} />}
      {confirmation && <ConfirmationDialog confirmation={confirmation} busy={busyId === confirmation.asset.id} error={actionError} onClose={() => { if (busyId !== confirmation.asset.id) setConfirmation(null); }} onConfirm={() => void confirmAction()} />}
      {newChainOpen && <NewChainDialog onCreated={dismissGuide} />}
    </>
  );
}

function NewChainDialog({ onCreated }: { onCreated: () => void }) {
  const createChain = useChains((state) => state.createChain);
  const closeNewChain = useChains((state) => state.closeNewChain);
  const [requirement, setRequirement] = useState("");
  const [mode, setMode] = useState<"requirement" | "session" | "skill">("requirement");
  const [source, setSource] = useState<ChainCreateInput["source"] | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [sourceQuery, setSourceQuery] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const loadSource = useCallback(async () => {
    if (mode === "requirement") return;
    setSourceLoading(true);
    setSourceError(null);
    try {
      if (mode === "session") {
        const [result, meta] = await Promise.all([window.agent.listAllSessions(), window.agent.meta()]);
        if (!result.ok) throw new Error("无法读取 Agent 会话列表");
        const projectDir = typeof meta?.projectDir === "string" ? meta.projectDir.trim() : "";
        const sessions = (result.sessions ?? []).filter((session) => !projectDir || session.directory === projectDir);
        setSessions(sessions.sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0)));
      } else {
        setSkills([...(await window.agent.listSkills())].sort((a, b) => b.updatedAt - a.updatedAt));
      }
    } catch (cause) {
      setSourceError(messageOf(cause));
      if (mode === "session") setSessions([]);
      else setSkills([]);
    } finally {
      setSourceLoading(false);
    }
  }, [mode]);

  useEffect(() => { void loadSource(); }, [loadSource]);

  const openSource = (nextMode: "session" | "skill") => {
    setMode(nextMode);
    setSource(null);
    setSourceQuery("");
    setSourceError(null);
    if (!requirement.trim()) {
      setRequirement(nextMode === "session"
        ? "从这个 Agent 会话中提炼可复用的工作流程，保留关键步骤、人工判断和验收标准。"
        : "把这个 Skill 升级为可测试、可版本化的链路，明确节点、依赖、输入输出和验收标准。");
    }
  };

  const chooseSource = (nextSource: NonNullable<ChainCreateInput["source"]>) => {
    setSource(nextSource);
    setSubmitError(null);
  };

  const create = async () => {
    if (!requirement.trim() || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await createChain({ requirement: requirement.trim(), ...(source ? { source } : {}) });
      closeNewChain();
      onCreated();
    } catch (cause) {
      setSubmitError(messageOf(cause));
      setSubmitting(false);
    }
  };

  const sourceKeyword = sourceQuery.trim().toLocaleLowerCase();
  const visibleSessions = sessions.filter((session) => [session.title, session.slug, session.directory, session.id].join(" ").toLocaleLowerCase().includes(sourceKeyword));
  const visibleSkills = skills.filter((skill) => [skill.name, skill.description, skill.location].join(" ").toLocaleLowerCase().includes(sourceKeyword));
  const selectedSourceName = source?.type === "session"
    ? sessions.find((session) => session.id === source.id)?.title ?? source.id
    : skills.find((skill) => skill.name === source?.id)?.name ?? source?.id;

  return (
    <ChainDialog
      title="新建链路"
      description="先描述要制作的工作流。系统会创建临时草稿，测试通过并由你确认后才会固定。"
      onClose={closeNewChain}
      className="max-w-2xl"
    >
      {mode === "requirement" ? (
        <div>
          <label htmlFor="new-chain-requirement" className="text-[12px] font-medium">你想制作什么链路？<span className="ml-1 text-destructive" aria-hidden="true">*</span></label>
          <textarea
            id="new-chain-requirement"
            data-autofocus
            value={requirement}
            onChange={(event) => setRequirement(event.target.value)}
            rows={6}
            placeholder="描述目标、输入、产出、人工步骤和验收标准。例如：把主题资料制作成对标漫剧剧本…"
            className={cn(fieldClass, "mt-2 resize-y leading-relaxed")}
          />
          <p className="mt-1.5 text-[10.5px] text-muted-foreground">描述越具体，架构师越容易生成可测试的节点与验收用例。</p>

          <div className="mt-4">
            <h3 className="text-[11.5px] font-medium">试试这些示例</h3>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {EXAMPLES.map((example) => (
                <button key={example.title} type="button" onClick={() => { setRequirement(example.requirement); setSubmitError(null); }} aria-label={`使用示例：${example.title}`} className="rounded-md border border-border p-3 text-left hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
                  <span className="flex items-center gap-1.5 text-[11.5px] font-medium"><Sparkles aria-hidden="true" className="size-3.5 text-brand" />{example.title}</span>
                  <span className="mt-1.5 block text-[10.5px] leading-relaxed text-muted-foreground">{example.description}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="mt-5 border-t border-border pt-4">
            <h3 className="text-[11.5px] font-medium">也可以从已有能力沉淀</h3>
            <p className="mt-1 text-[10.5px] text-muted-foreground">先选择来源，再补充这条链路应该达成目标。</p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <button type="button" onClick={() => openSource("session")} aria-label="从 Agent 会话沉淀链路" className="flex items-center gap-3 rounded-md border border-border p-3 text-left hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><Bot aria-hidden="true" className="size-4 shrink-0 text-brand" /><span className="min-w-0 flex-1"><span className="block text-[11.5px] font-medium">从 Agent 会话沉淀</span><span className="mt-0.5 block text-[10px] text-muted-foreground">重构一次满意的工作过程</span></span><ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground" /></button>
              <button type="button" onClick={() => openSource("skill")} aria-label="从 Skill 升级为链路" className="flex items-center gap-3 rounded-md border border-border p-3 text-left hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><Sparkles aria-hidden="true" className="size-4 shrink-0 text-brand" /><span className="min-w-0 flex-1"><span className="block text-[11.5px] font-medium">从 Skill 升级</span><span className="mt-0.5 block text-[10px] text-muted-foreground">把指导文档拆成工作流</span></span><ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground" /></button>
            </div>
          </div>
        </div>
      ) : (
        <div>
          <button type="button" onClick={() => { setMode("requirement"); setSource(null); setSourceQuery(""); }} aria-label="返回需求输入" className="mb-3 inline-flex items-center gap-1 rounded-md text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><ArrowRight aria-hidden="true" className="size-3 rotate-180" />返回需求输入</button>
          <h3 className="text-[13px] font-semibold">{mode === "session" ? "选择一个 Agent 会话" : "选择一个 Skill"}</h3>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{mode === "session" ? "仅列出当前项目会话；架构师会读取会话过程与产物，识别重复步骤、人工决策和验证动作。" : "架构师会把 Skill 的指导内容拆成节点、依赖、输入输出和测试用例。"}</p>
          <label className="relative mt-3 block"><span className="sr-only">搜索{mode === "session" ? "会话" : "Skill"}</span><Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" /><input data-autofocus type="search" value={sourceQuery} onChange={(event) => setSourceQuery(event.target.value)} placeholder={mode === "session" ? "搜索标题、项目路径或会话 ID…" : "搜索名称、描述或位置…"} className={cn(fieldClass, "pl-9")} /></label>

          {source && <div className="mt-3 flex items-center gap-2 rounded-md border border-brand/40 bg-brand-soft/30 px-3 py-2 text-[11px]" role="status"><Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" /><span className="min-w-0 flex-1 truncate">已选择：{selectedSourceName}</span><button type="button" onClick={() => setSource(null)} aria-label="取消选择来源" className="rounded p-0.5 text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><X aria-hidden="true" className="size-3.5" /></button></div>}

          {sourceError && <div className="mt-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11.5px] text-destructive" role="alert"><AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1">{sourceError}</span><button type="button" onClick={() => void loadSource()} className="inline-flex items-center gap-1 rounded border border-destructive/30 px-2 py-1 text-[10px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><RefreshCw aria-hidden="true" className="size-3" />重试</button></div>}

          <div className="mt-3 max-h-[36vh] min-h-32 space-y-2 overflow-y-auto" aria-live="polite">
            {sourceLoading ? (
              <div className="flex items-center justify-center gap-2 py-10 text-[11.5px] text-muted-foreground" role="status"><LoaderCircle aria-hidden="true" className="size-4 animate-spin text-brand" />正在读取{mode === "session" ? "会话" : "Skill"}…</div>
            ) : mode === "session" ? (
              visibleSessions.length ? visibleSessions.map((session) => {
                const selected = source?.type === "session" && source.id === session.id;
                return <button key={session.id} type="button" aria-pressed={selected} aria-label={`选择会话：${session.title ?? session.id}`} onClick={() => chooseSource({ type: "session", id: session.id })} className={cn("flex w-full items-start gap-3 rounded-md border p-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand", selected ? "border-brand bg-brand-soft/30" : "border-border hover:bg-accent/35")}><MessageSquareText aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1"><span className="block truncate text-[11.5px] font-medium">{session.title || session.slug || session.id}</span><span className="mt-1 block truncate font-mono text-[10px] text-muted-foreground">{session.directory || session.id}</span>{session.time?.updated && <span className="mt-0.5 block text-[10px] text-muted-foreground">更新于 {formatDateTime(new Date(session.time.updated).toISOString())}</span>}</span>{selected && <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />}</button>;
              }) : <ChainEmptyState icon={MessageSquareText} title="没有找到会话" description="调整搜索词，或先在 Agent 模式完成一次工作。" />
            ) : visibleSkills.length ? visibleSkills.map((skill) => {
              const selected = source?.type === "skill" && source.id === skill.name;
              return <button key={skill.name} type="button" aria-pressed={selected} aria-label={`选择 Skill：${skill.name}`} onClick={() => chooseSource({ type: "skill", id: skill.name })} className={cn("flex w-full items-start gap-3 rounded-md border p-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand", selected ? "border-brand bg-brand-soft/30" : "border-border hover:bg-accent/35")}><Sparkles aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1"><span className="flex flex-wrap items-center gap-2"><span className="truncate font-mono text-[11.5px] font-medium">{skill.name}</span><ChainBadge tone="neutral">v{skill.version}</ChainBadge>{!skill.enabled && <ChainBadge tone="warning">已停用</ChainBadge>}</span><span className="mt-1 block line-clamp-2 text-[10.5px] leading-relaxed text-muted-foreground">{skill.description || "暂无描述"}</span></span>{selected && <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />}</button>;
            }) : <ChainEmptyState icon={Sparkles} title="没有找到 Skill" description="调整搜索词，或先在技能页面创建一个 Skill。" />
            }
          </div>
        </div>
      )}

      {(submitError || sourceError && mode === "requirement") && <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11.5px] text-destructive" role="alert"><AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />{submitError}</div>}

      <div className="mt-5 border-t border-border pt-4">
        {mode !== "requirement" && (
          <>
            <label htmlFor="new-chain-requirement-confirm" className="text-[11px] font-medium">链路需求</label>
            <textarea id="new-chain-requirement-confirm" value={requirement} onChange={(event) => setRequirement(event.target.value)} rows={3} className={cn(fieldClass, "mt-1.5 resize-y text-[11.5px]")} />
          </>
        )}
        <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between"><p className="text-[10px] leading-relaxed text-muted-foreground">创建后进入设计会话，不会直接发布为固定链路。</p><button type="button" onClick={() => void create()} disabled={!requirement.trim() || submitting} aria-label="创建临时链路草稿" className={primaryButtonClass}>{submitting ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <GitBranch aria-hidden="true" className="size-3.5" />}{submitting ? "正在创建…" : "创建临时链路"}</button></div>
      </div>
    </ChainDialog>
  );
}

function ConfirmationDialog({
  confirmation,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  confirmation: Confirmation;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const deleting = confirmation.type === "delete";
  return (
    <ChainDialog
      title={deleting ? "删除链路" : "归档链路"}
      description={`${confirmation.asset.name} · 请确认后再继续。`}
      onClose={onClose}
      className="max-w-md"
    >
      <div className="flex items-start gap-3 rounded-md border border-amber-600/40 bg-amber-600/5 p-3">
        {deleting ? <Trash2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" /> : <Archive aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />}
        <div className="text-[11.5px] leading-relaxed"><p className="font-medium">{deleting ? "链路将从库中移除。" : "链路将退出正常列表，并标记为已归档。"}</p><p className="mt-1 text-muted-foreground">{deleting ? "此操作不可恢复，但历史运行和产物仍会保留。" : "归档不会删除运行记录和产物，你仍可在“已归档”筛选中查看。"}</p></div>
      </div>
      {error && <div className="mt-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-destructive" role="alert"><AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />{error}</div>}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" data-autofocus onClick={onClose} disabled={busy} aria-label="取消并关闭确认弹层" className={ghostButtonClass}>取消</button>
        <button type="button" onClick={onConfirm} disabled={busy} aria-label={deleting ? "确认删除链路" : "确认归档链路"} className={cn(buttonClass, deleting ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : "border border-amber-600/50 text-amber-800 hover:bg-amber-600/10 dark:text-amber-300")}>{busy ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : deleting ? <Trash2 aria-hidden="true" className="size-3.5" /> : <Archive aria-hidden="true" className="size-3.5" />}{busy ? "处理中…" : deleting ? "确认删除" : "确认归档"}</button>
      </div>
    </ChainDialog>
  );
}
