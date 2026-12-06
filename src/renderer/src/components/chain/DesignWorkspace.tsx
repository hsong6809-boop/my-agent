import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FlaskConical,
  Layers3,
  List,
  MessageSquareText,
  PanelRightOpen,
  Workflow,
  X,
} from "lucide-react";
import { selectSelectedDraft, useChains } from "@/store/chain-store";
import { normalizeChainTestReport, type ChainDraft, type ChainStage } from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";
import { ArchitectPanel } from "./ArchitectPanel";
import { ChainCanvas } from "./ChainCanvas";
import { ChainSidebar } from "./ChainSidebar";
import { NodeInspector } from "./NodeInspector";
import { TestPanel } from "./TestPanel";
import { FixPanel } from "./FixPanel";
import { ChainBadge, summarizeNodeTypes } from "./chain-ui";

/** 链路五阶段：库和运行是视图级跳转，设计/测试/固定是同一草稿内的阶段 */
type WorkspaceStep = "library" | ChainStage | "run";

const STEPS: Array<{ id: WorkspaceStep; label: string }> = [
  { id: "library", label: "库" },
  { id: "design", label: "设计" },
  { id: "test", label: "测试" },
  { id: "fix", label: "固定" },
  { id: "run", label: "运行" },
];

type MobilePanel = "architect" | "canvas" | "list";

function useWideWorkspace() {
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1536px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1536px)");
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return wide;
}

function unpassedCount(draft: ChainDraft) {
  const raw = draft.testReports[0];
  const report = raw ? normalizeChainTestReport(raw) : null;
  const validationIsNewer = draft.validationReport && (!report || draft.validationReport.checkedAt > report.createdAt);
  if (!report || validationIsNewer) return draft.validationReport?.errors.length ?? 0;
  const failedGates = Object.values(report.gates).filter((gate) => !gate.passed).length;
  const failedCases = report.cases.filter((testCase) => !testCase.passed).length;
  return failedGates + failedCases;
}

function InspectorContent({
  draft,
  onClose,
  drawer = false,
}: {
  draft: ChainDraft;
  onClose: () => void;
  drawer?: boolean;
}) {
  const selectedNodeId = useChains((state) => state.selectedNodeId);
  const node = draft.definition.nodes.find((item) => item.id === selectedNodeId);
  if (!node) {
    return (
      <aside className={cn("flex h-full w-[320px] max-w-[90vw] shrink-0 flex-col border-border bg-card", drawer ? "border-l" : "border-l")} aria-label="节点检查器">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <PanelRightOpen className="size-3.5 text-muted-foreground" />
          <h2 className="flex-1 text-body font-semibold">节点检查器</h2>
          <button type="button" onClick={onClose} aria-label="关闭节点检查器" className="rounded p-1 text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-brand"><X className="size-3.5" /></button>
        </header>
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <PanelRightOpen className="mb-3 size-7 text-muted-2" />
          <p className="text-body font-medium">选择一个节点</p>
          <p className="mt-1.5 text-caption leading-relaxed text-muted-foreground">在画布或列表中选择节点，查看并修改它的类型化配置。</p>
        </div>
      </aside>
    );
  }
  return <NodeInspector draft={draft} node={node} onClose={onClose} />;
}

function InspectorDrawer({ draft, onClose }: { draft: ChainDraft; onClose: () => void }) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const focusable = () => Array.from(panel?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
    ) ?? []);
    focusable()[0]?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusable();
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    // Esc 走统一的浮层消费栈，避免同时触发「中断任务」
    const releaseEscape = pushEscapeHandler(() => {
      closeRef.current();
      return true;
    });
    return () => {
      releaseEscape();
      document.removeEventListener("keydown", onKeyDown);
      previousFocus?.focus();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-[var(--z-overlay,50)] xl:hidden">
      <button type="button" aria-label="关闭节点检查器" onClick={onClose} className="absolute inset-0 bg-black/25 focus-visible:outline-none" />
      <aside ref={panelRef} role="dialog" aria-modal="true" aria-label="节点检查器" className="absolute inset-y-0 right-0 flex w-[320px] max-w-[92vw] border-l border-border bg-card shadow-xl">
        <InspectorContent draft={draft} onClose={onClose} drawer />
      </aside>
    </div>
  );
}

function StageOverview({
  stage,
  onShowCanvas,
}: {
  stage: Exclude<ChainStage, "design">;
  onShowCanvas: () => void;
}) {
  if (stage === "test") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 justify-end border-b border-border bg-card px-4 py-2">
          <button type="button" onClick={onShowCanvas} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-caption font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
            <Workflow className="size-3.5" />查看链路图
          </button>
        </div>
        <TestPanel />
      </div>
    );
  }

  return <FixPanel />;
}

export function DesignWorkspace() {
  const draft = useChains(selectSelectedDraft);
  const stage = useChains((state) => state.stage);
  const setStage = useChains((state) => state.setStage);
  const selectedNodeId = useChains((state) => state.selectedNodeId);
  const inspectorOpen = useChains((state) => state.inspectorOpen);
  const setInspectorOpen = useChains((state) => state.setInspectorOpen);
  const error = useChains((state) => state.error);
  const showLibrary = useChains((state) => state.showLibrary);
  const showRuns = useChains((state) => state.showRuns);
  const wide = useWideWorkspace();
  const [canvasView, setCanvasView] = useState<"graph" | "list">("graph");
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>("canvas");
  const [testCanvasOpen, setTestCanvasOpen] = useState(false);
  const failedCount = useMemo(() => draft ? unpassedCount(draft) : 0, [draft]);
  const hasChecks = Boolean(draft?.validationReport || draft?.testReports.length);
  const showEditor = stage === "design" || (stage === "test" && testCanvasOpen);
  const selectedNode = draft?.definition.nodes.find((node) => node.id === selectedNodeId) ?? null;

  // 工作台只在 design 视图挂载，因此「当前阶段」就是草稿阶段
  const goStep = (id: WorkspaceStep) => {
    if (id === "library") showLibrary();
    else if (id === "run") showRuns();
    else setStage(id);
  };

  useEffect(() => {
    if (stage !== "test") setTestCanvasOpen(false);
  }, [stage]);

  const stepBar = (
    <nav
      aria-label="链路阶段"
      className="order-3 flex w-full items-center gap-0.5 overflow-x-auto rounded-md border border-border bg-background p-0.5 sm:order-none sm:w-auto"
    >
      {STEPS.map((item, position) => (
        <span key={item.id} className="flex shrink-0 items-center">
          {position > 0 && <ChevronRight className="size-3 shrink-0 text-muted-2" aria-hidden="true" />}
          <button
            type="button"
            aria-current={stage === item.id ? "step" : undefined}
            onClick={() => goStep(item.id)}
            className={cn(
              "flex h-7 shrink-0 items-center justify-center gap-1 rounded px-2.5 text-caption font-medium transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
              stage === item.id
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span className="text-meta tabular-nums">{position + 1}</span>
            {item.label}
          </button>
        </span>
      ))}
    </nav>
  );

  const backToLibrary = (
    <button
      type="button"
      onClick={showLibrary}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <Layers3 className="size-3.5" />
      返回链库
    </button>
  );

  if (!draft) {
    return (
      <section className="flex h-full min-h-0 flex-1 items-center justify-center bg-background p-6" aria-label="链路设计工作台">
        <div className="max-w-sm text-center">
          <Workflow className="mx-auto mb-4 size-9 text-muted-2" />
          <h1 className="text-title font-semibold">选择一条临时链路</h1>
          <p className="mt-2 text-caption leading-relaxed text-muted-foreground">从链路库打开草稿，或创建一个新链路开始设计。已固定版本不会被设计修改覆盖。</p>
          <div className="mt-4 flex justify-center">{backToLibrary}</div>
        </div>
      </section>
    );
  }

  const closeInspector = () => setInspectorOpen(false);
  const changeCanvasView = (view: "graph" | "list") => {
    setCanvasView(view);
    if (view === "graph") setMobilePanel("canvas");
  };

  return (
    <section aria-label="链路设计工作台" className="flex h-full min-h-0 min-w-0 flex-1 bg-background">
      {/* 链路常驻导航：与工作台同高，窄窗让位给头部阶段条与底部视图切换 */}
      <div className="hidden min-h-0 2xl:block">
        <ChainSidebar />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-card px-3 py-2 sm:px-4">
          {backToLibrary}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-title font-semibold tracking-tight">{draft.definition.name}</h1>
              <ChainBadge tone="draft">临时草稿</ChainBadge>
            </div>
            <p className="mt-0.5 truncate text-meta text-muted-foreground">{draft.definition.nodes.length} 个节点 · {summarizeNodeTypes(draft.definition.nodes)}</p>
          </div>
          <div className={cn("flex items-center gap-1.5 text-meta", failedCount > 0 ? "text-destructive" : hasChecks ? "text-success dark:text-success" : "text-muted-foreground")} role="status" aria-live="polite">
            {failedCount > 0 ? <AlertCircle className="size-3.5" /> : hasChecks ? <CheckCircle2 className="size-3.5" /> : <CircleDashed className="size-3.5" />}
            <span>{failedCount > 0 ? `${failedCount} 项未通过` : hasChecks ? "当前检查通过" : "尚未校验"}</span>
          </div>
          {stepBar}
        </header>

        {error && (
          <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-destructive/20 bg-destructive/5 px-4 py-1.5 text-caption text-destructive">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        )}

        <div className="hidden min-h-0 flex-1 2xl:flex">
          {stage === "design" && <ArchitectPanel />}
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            {showEditor ? (
              <ChainCanvas key={draft.id} draft={draft} view={canvasView} onViewChange={changeCanvasView} />
            ) : (
              <StageOverview stage={stage} onShowCanvas={() => setTestCanvasOpen(true)} />
            )}
          </main>
          {wide && showEditor && inspectorOpen && selectedNode && (
            <aside className="w-[320px] shrink-0 border-l border-border" aria-label="节点检查器侧栏">
              <InspectorContent draft={draft} onClose={closeInspector} />
            </aside>
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col 2xl:hidden">
          <nav aria-label="窄屏工作台视图" className="flex h-10 shrink-0 items-center gap-1 border-b border-border bg-card px-2">
            <button type="button" aria-pressed={mobilePanel === "architect"} onClick={() => setMobilePanel("architect")} className={cn("inline-flex h-7 items-center gap-1 rounded px-2 text-meta focus-visible:outline-2 focus-visible:outline-brand", mobilePanel === "architect" ? "bg-accent font-medium" : "text-muted-foreground")}>
              <MessageSquareText className="size-3" />架构师
            </button>
            <button type="button" aria-pressed={mobilePanel === "canvas"} onClick={() => { setMobilePanel("canvas"); if (stage === "test") setTestCanvasOpen(false); }} className={cn("inline-flex h-7 items-center gap-1 rounded px-2 text-meta focus-visible:outline-2 focus-visible:outline-brand", mobilePanel === "canvas" ? "bg-accent font-medium" : "text-muted-foreground")}>
              {showEditor ? <Workflow className="size-3" /> : <FlaskConical className="size-3" />}
              {showEditor ? "画布" : stage === "test" ? "报告" : "固定"}
            </button>
            {stage === "design" && (
              <button type="button" aria-pressed={mobilePanel === "list"} onClick={() => setMobilePanel("list")} className={cn("inline-flex h-7 items-center gap-1 rounded px-2 text-meta focus-visible:outline-2 focus-visible:outline-brand", mobilePanel === "list" ? "bg-accent font-medium" : "text-muted-foreground")}>
                <List className="size-3" />列表
              </button>
            )}
            <span className="flex-1" />
            {selectedNode && (
              <button type="button" onClick={() => setInspectorOpen(true)} aria-label="打开节点检查器" className="inline-flex h-7 items-center gap-1 rounded px-2 text-meta text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-brand">
                <PanelRightOpen className="size-3" />检查器<ChevronRight className="size-3" />
              </button>
            )}
          </nav>
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {mobilePanel === "architect" ? (
              <div className="min-h-0 flex-1 overflow-hidden"><ArchitectPanel /></div>
            ) : showEditor ? (
              <ChainCanvas key={`${draft.id}-${mobilePanel}`} draft={draft} view={mobilePanel === "list" ? "list" : canvasView} onViewChange={changeCanvasView} />
            ) : (
              <StageOverview stage={stage} onShowCanvas={() => { setTestCanvasOpen(true); setMobilePanel("canvas"); }} />
            )}
          </main>
        </div>

        {!wide && inspectorOpen && selectedNode && <InspectorDrawer draft={draft} onClose={closeInspector} />}
      </div>
    </section>
  );
}
