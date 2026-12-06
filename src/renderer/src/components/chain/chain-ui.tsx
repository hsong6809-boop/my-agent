import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  Ban,
  Bot,
  CheckCircle2,
  CircleDashed,
  Code2,
  Database,
  FilePenLine,
  FlaskConical,
  Inbox,
  LoaderCircle,
  LogIn,
  MessageSquareText,
  MinusCircle,
  Network,
  OctagonAlert,
  Pause,
  ShieldCheck,
  ShieldQuestion,
  SlidersHorizontal,
  Split,
  UserRound,
  Wrench,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import {
  CHAIN_NODE_LABELS,
  type ChainAssetStatus,
  type ChainNode,
  type ChainNodeStatus,
  type ChainNodeType,
  type ChainRunStatus,
} from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";

type BadgeTone = "fixed" | "draft" | "testing" | "brand" | "success" | "warning" | "danger" | "neutral";
type DisplayStatus = ChainRunStatus | ChainNodeStatus | ChainAssetStatus;

const BADGE_TONES: Record<BadgeTone, string> = {
  fixed: "border-foreground bg-foreground text-background",
  draft: "border-dashed border-violet-500/50 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  testing: "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  brand: "border-brand bg-brand text-brand-foreground",
  success: "border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:text-emerald-300",
  warning: "border-amber-600/40 bg-amber-600/10 text-amber-800 dark:text-amber-300",
  danger: "border-destructive/40 bg-destructive/10 text-destructive",
  neutral: "border-border bg-muted text-muted-foreground",
};

const NODE_ICONS: Record<ChainNodeType, LucideIcon> = {
  agent: Bot,
  script: Code2,
  processor: SlidersHorizontal,
  tool: Wrench,
  retrieval: Database,
  map: Split,
  input: LogIn,
  human: UserRound,
  subchain: Network,
  validator: ShieldCheck,
};

const STATUS_ICONS: Record<DisplayStatus, { icon: LucideIcon; className: string }> = {
  idle: { icon: CircleDashed, className: "text-muted-foreground" },
  pending: { icon: CircleDashed, className: "text-muted-foreground" },
  running: { icon: LoaderCircle, className: "text-brand motion-safe:animate-spin" },
  paused: { icon: Pause, className: "text-amber-700 dark:text-amber-300" },
  waiting_input: { icon: MessageSquareText, className: "text-amber-700 dark:text-amber-300" },
  waiting_permission: { icon: ShieldQuestion, className: "text-amber-700 dark:text-amber-300" },
  blocked: { icon: OctagonAlert, className: "text-destructive" },
  succeeded: { icon: CheckCircle2, className: "text-emerald-700 dark:text-emerald-400" },
  ready: { icon: CheckCircle2, className: "text-emerald-700 dark:text-emerald-400" },
  fixed: { icon: CheckCircle2, className: "text-emerald-700 dark:text-emerald-400" },
  failed: { icon: XCircle, className: "text-destructive" },
  cancelled: { icon: Ban, className: "text-muted-foreground" },
  skipped: { icon: MinusCircle, className: "text-muted-foreground" },
  draft: { icon: FilePenLine, className: "text-violet-700 dark:text-violet-300" },
  testing: { icon: FlaskConical, className: "text-violet-700 dark:text-violet-300" },
  archived: { icon: Archive, className: "text-muted-foreground" },
};

export function ChainBadge({
  children,
  tone = "neutral",
  className,
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[10.5px] font-medium leading-none", BADGE_TONES[tone], className)}>
      {children}
    </span>
  );
}

export function ChainNodeIcon({ type, className }: { type: ChainNodeType; className?: string }) {
  const Icon = NODE_ICONS[type];
  return <Icon aria-hidden="true" className={cn("size-3.5 shrink-0 text-muted-foreground", className)} />;
}

export function ChainStatusIcon({ status, className }: { status: DisplayStatus; className?: string }) {
  const { icon: Icon, className: tone } = STATUS_ICONS[status];
  return <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", tone, className)} />;
}

export function ChainEmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("rounded-lg border border-dashed border-border px-5 py-10 text-center", className)} role="status">
      <Icon aria-hidden="true" className="mx-auto size-6 text-muted-foreground" />
      <h3 className="mt-3 text-[13px] font-medium text-foreground">{title}</h3>
      <p className="mx-auto mt-1 max-w-md text-[12px] leading-relaxed text-muted-foreground">{description}</p>
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function ChainDialog({
  title,
  description,
  onClose,
  children,
  className,
}: {
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusable = () => Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    );
    (dialogRef.current?.querySelector<HTMLElement>("[data-autofocus]") ?? focusable()[0])?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusable();
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    // Esc 走统一的浮层消费栈，避免同时触发「中断任务」
    const releaseEscape = pushEscapeHandler(() => {
      closeRef.current();
      return true;
    });
    return () => {
      releaseEscape();
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        className={cn("flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground", className)}
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[15px] font-semibold tracking-tight">{title}</h2>
            {description && <p id={descriptionId} className="mt-1 text-[12px] leading-relaxed text-muted-foreground">{description}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="关闭弹层" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms > 0 && ms < 1000) return "不到 1 秒";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分` : `${hours} 小时`;
}

export function formatCost(cost: number | null | undefined): string {
  if (cost == null || !Number.isFinite(cost)) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(Math.max(0, cost));
}

export function summarizeNodeTypes(nodes: ReadonlyArray<Pick<ChainNode, "type">>): string {
  if (nodes.length === 0) return "暂无节点";
  const counts = new Map<ChainNodeType, number>();
  for (const node of nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
  return (Object.keys(CHAIN_NODE_LABELS) as ChainNodeType[])
    .filter((type) => counts.has(type))
    .map((type) => `${CHAIN_NODE_LABELS[type]} × ${counts.get(type)}`)
    .join(" · ");
}
