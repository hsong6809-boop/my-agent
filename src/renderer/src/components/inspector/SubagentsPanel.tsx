import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, ExternalLink, GitBranch, LoaderCircle, RefreshCw, Users } from "lucide-react";
import { useApp } from "@/store/app-store";
import { useInspector } from "@/store/inspector";
import { foldMessages, summarizeProcessParts } from "@/lib/message-fold";
import { describeSubagentCard, type SubagentTone } from "@/lib/runtime-types";
import { cn } from "@/lib/utils";
import type { Message, Part, ToolPart } from "@/lib/types";

/**
 * 子代理面板：列出当前会话派生出来的子代理（引擎派发出去并行跑的分支会话），
 * 点开可以在面板里直接看它跑到哪一步，也可以跳到主界面完整看。
 * 进度来自引擎事件：子会话的 message.part.* 事件本来就按 sessionID 落在 engine.messages 里，
 * 所以这里不需要额外轮询，只有「打开前补一次历史」。
 */

type ChildStatus = "run" | "done" | "failed" | "idle" | "ended";

const SUBAGENT_TONE_CLASS: Record<SubagentTone, string> = {
  running: "bg-brand/10 text-brand",
  success: "bg-success/10 text-success",
  failed: "bg-destructive/10 text-destructive",
  idle: "bg-muted text-muted-foreground",
};

const STATUS_LABEL: Record<ChildStatus, string> = {
  run: "运行中",
  done: "已完成",
  failed: "失败",
  idle: "空闲",
  ended: "已结束",
};

const STATUS_CLASS: Record<ChildStatus, string> = {
  run: "bg-brand/10 text-brand",
  done: "bg-success/10 text-success dark:text-success",
  failed: "bg-destructive/10 text-destructive",
  idle: "bg-muted text-muted-foreground",
  ended: "bg-muted text-muted-foreground",
};

const EMPTY_MESSAGES: Message[] = [];

function span(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 终态耗时：只由「终态时间 - 开始时间」决定，拿不到就不显示，绝不按当前时间重算 */
function spanOf(start?: number, end?: number): string {
  if (!start || !end) return "";
  return span(Math.max(0, end - start));
}

/** 运行中才走秒 */
function liveSpan(start?: number): string {
  if (!start) return "";
  return span(Math.max(0, Date.now() - start));
}

function toolSummary(part: ToolPart): string {
  const input = part.state?.input as Record<string, unknown> | undefined;
  const command = typeof input?.command === "string" ? input.command : "";
  const file = typeof input?.filePath === "string" ? input.filePath : typeof input?.path === "string" ? input.path : "";
  const query = typeof input?.query === "string" ? input.query : typeof input?.pattern === "string" ? input.pattern : "";
  return (command || file || query || "").split("\n")[0]?.slice(0, 90) ?? "";
}

function statusOf(messages: Message[], live: boolean): ChildStatus {
  if (live) return "run";
  const last = [...messages].reverse().find((message) => message.info.role === "assistant");
  if (!last) return "idle";
  if (last.info.error) return "failed";
  if (last.info.time?.completed) return "done";
  return "idle";
}

/** 子代理自己跑了多少步：工具调用次数，消息还没加载过时返回 undefined（不猜） */
function stepCountOf(messages: Message[] | undefined): number | undefined {
  if (!messages?.length) return undefined;
  let steps = 0;
  for (const message of messages) {
    for (const part of message.parts) if (part.type === "tool") steps += 1;
  }
  return steps;
}

function StepRow({ part }: { part: Part }) {
  if (part.type === "reasoning") {
    const text = ((part as { text?: string }).text ?? "").trim();
    if (!text) return null;
    return (
      <div className="rounded-md bg-muted/40 px-2 py-1.5 text-caption leading-relaxed text-muted-foreground">
        <span className="mr-1 opacity-60">思考</span>
        {text.slice(0, 160)}
        {text.length > 160 ? "…" : ""}
      </div>
    );
  }
  if (part.type === "text") {
    const text = ((part as { text?: string }).text ?? "").trim();
    if (!text) return null;
    return (
      <div className="whitespace-pre-wrap break-words px-0.5 text-caption leading-relaxed">
        {text.slice(0, 320)}
        {text.length > 320 ? "…" : ""}
      </div>
    );
  }
  if (part.type === "tool") {
    const tool = part as ToolPart;
    const status = tool.state?.status ?? "pending";
    const toolStart = tool.state?.time?.start;
    const toolEnd = tool.state?.time?.end;
    // 子代理里再派生的子代理：仍然是分支，不是一次工具调用
    if (tool.tool === "task") {
      const card = describeSubagentCard({
        status,
        input: tool.state?.input,
        output: tool.state?.output,
        metadata: tool.state?.metadata,
        time: tool.state?.time,
      });
      const cost = card.elapsedMs !== undefined ? span(card.elapsedMs) : status === "running" ? liveSpan(toolStart) : "";
      return (
        <div className="relative ml-1 pl-2.5 text-caption">
          <span className="absolute inset-y-0.5 left-0 w-[2px] rounded-full bg-border/90" aria-hidden="true" />
          <div className="flex items-center gap-1.5">
            <GitBranch className="size-3 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-medium">{card.title}</span>
            <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-meta", SUBAGENT_TONE_CLASS[card.tone])}>
              {card.statusLabel}
            </span>
            {cost && <span className="shrink-0 tabular-nums text-muted-2">{cost}</span>}
          </div>
        </div>
      );
    }
    const toolCost = status === "running" ? liveSpan(toolStart) : spanOf(toolStart, toolEnd);
    return (
      <div className="flex items-center gap-1.5 rounded-md border border-border/50 px-2 py-1 text-caption">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            status === "running" ? "animate-pulse bg-brand" : status === "completed" ? "bg-success" : status === "error" ? "bg-destructive" : "bg-muted-foreground/50",
          )}
        />
        <span className="shrink-0 font-mono font-medium">{tool.tool}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{toolSummary(tool)}</span>
        {toolCost && <span className="shrink-0 tabular-nums text-muted-2">{toolCost}</span>}
      </div>
    );
  }
  return null;
}

/**
 * 一轮结束后的「过程」折叠块：跟主会话用同一套折叠规则和文案，
 * 只是这里空间窄，过程内部用紧凑的步骤行渲染。
 */
function ProcessFold({ processParts, visibleParts }: { processParts: Part[]; visibleParts: Part[] }) {
  const [open, setOpen] = useState(false);
  const { label } = summarizeProcessParts(processParts);
  return (
    <div className="rounded-md border border-border/40 bg-muted/25 px-2 py-1.5">
      <button
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1 text-left text-caption text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="font-medium">过程</span>
        <span className="opacity-70">· {label}</span>
        {!open && <span className="opacity-60">· 已折叠</span>}
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5">
          {processParts.map((part) => (
            <StepRow key={part.id} part={part} />
          ))}
        </div>
      )}
      <div className="mt-1.5 space-y-1.5">
        {visibleParts.map((part) => (
          <StepRow key={part.id} part={part} />
        ))}
      </div>
    </div>
  );
}

function ChildDetail({ childId, onBack }: { childId: string; onBack: () => void }) {
  const session = useApp((s) => s.engine.sessions[childId]);
  const messages = useApp((s) => s.engine.messages[childId] ?? EMPTY_MESSAGES);
  const live = useApp((s) => s.engine.status[childId] === "busy");
  const loadSessionMessages = useApp((s) => s.loadSessionMessages);
  const openSessionIn = useApp((s) => s.openSessionIn);
  const projectId = useApp((s) => s.projectId);
  const setOpen = useInspector((s) => s.setOpen);
  const boxRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void loadSessionMessages(childId, { force: true }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [childId, loadSessionMessages]);

  // 新步骤到达时贴着底部跟，除非用户往上翻了
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }, [messages]);

  const status = statusOf(messages, live);
  // 和主会话同一套规则：已完成的一轮把思考和工具调用折成一块，正在跑的那轮保持展开
  const rows = useMemo(() => foldMessages(messages, { foldingDisabled: live }), [messages, live]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
        <button
          onClick={onBack}
          title="返回子代理列表"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-caption font-medium">{session?.title || childId}</div>
          <div className="truncate font-mono text-meta text-muted-foreground">{childId}</div>
        </div>
        <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-meta", STATUS_CLASS[status])}>
          {STATUS_LABEL[status]}
        </span>
        <button
          onClick={() => {
            if (!projectId) return;
            void openSessionIn(projectId, childId);
            setOpen(false);
          }}
          title="在主界面打开这个会话"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ExternalLink className="size-3.5" />
        </button>
      </div>

      <div ref={boxRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 py-2">
        {loading && rows.length === 0 && (
          <div className="flex items-center gap-1.5 px-1 py-2 text-caption text-muted-foreground">
            <LoaderCircle className="size-3 animate-spin" />
            正在读取子代理会话…
          </div>
        )}
        {!loading && rows.length === 0 && (
          <div className="px-1 py-2 text-caption text-muted-foreground">这个子代理还没有产生任何步骤。</div>
        )}
        {rows.map((row) =>
          row.kind === "folded" ? (
            <ProcessFold key={`fold:${row.id}`} processParts={row.processParts} visibleParts={row.answerParts} />
          ) : (
            <div key={row.message.info.id} className="space-y-1.5">
              {row.message.parts.map((part) => (
                <StepRow key={part.id} part={part} />
              ))}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

export function SubagentsPanel() {
  const sessionId = useApp((s) => s.sessionId);
  const sessions = useApp((s) => s.engine.sessions);
  const statusMap = useApp((s) => s.engine.status);
  const messagesBySession = useApp((s) => s.engine.messages);
  const loadSessionMessages = useApp((s) => s.loadSessionMessages);
  const [remote, setRemote] = useState<Array<{ id: string; title?: string; time?: { created?: number; updated?: number } }>>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async () => {
    if (!sessionId) {
      setRemote([]);
      return;
    }
    setRefreshing(true);
    try {
      const res = await window.agent.get<unknown>(`/session/${sessionId}/children`);
      if (res.ok) {
        const list = Array.isArray(res.data)
          ? res.data
          : ((res.data as { children?: unknown })?.children ?? []);
        setRemote(Array.isArray(list) ? (list as typeof remote) : []);
      }
    } finally {
      setRefreshing(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setOpenId(null);
    void refresh();
  }, [refresh]);

  const children = useMemo(() => {
    const byId = new Map<string, { id: string; title: string; updatedAt: number; createdAt: number }>();
    for (const item of remote) {
      if (!item?.id) continue;
      byId.set(item.id, {
        id: item.id,
        title: item.title ?? "",
        updatedAt: item.time?.updated ?? 0,
        createdAt: item.time?.created ?? item.time?.updated ?? 0,
      });
    }
    // 事件里实时到的会话优先覆盖（标题可能刚生成）
    for (const info of Object.values(sessions)) {
      if (info.parentID !== sessionId) continue;
      const previous = byId.get(info.id);
      byId.set(info.id, {
        id: info.id,
        title: info.title || previous?.title || "",
        updatedAt: info.time?.updated ?? previous?.updatedAt ?? 0,
        createdAt: info.time?.created ?? previous?.createdAt ?? 0,
      });
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [remote, sessions, sessionId]);

  if (openId) return <ChildDetail childId={openId} onBack={() => setOpenId(null)} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <span className="text-caption text-muted-foreground">
          本会话派生 {children.length} 个子代理
          {children.some((child) => statusMap[child.id] === "busy") && (
            <span className="ml-1 text-info dark:text-info">
              · {children.filter((child) => statusMap[child.id] === "busy").length} 个在跑
            </span>
          )}
        </span>
        <button
          onClick={() => void refresh()}
          disabled={refreshing || !sessionId}
          title="刷新子代理列表"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {!sessionId && (
          <div className="px-1 py-2 text-caption text-muted-foreground">先打开一个会话。</div>
        )}
        {sessionId && children.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-caption text-muted-foreground">
            <Users className="size-5 opacity-40" />
            当前会话还没有派生子代理。
            <span className="text-meta opacity-70">
              子代理是 agent 派出去并行执行的分支会话，出现后会显示在这里。
            </span>
          </div>
        )}
        {children.map((child) => {
          // 列表里只区分「在跑」和「已结束」：没加载过它的消息，
          // 就不去猜成功还是失败，点开详情才给准确结论
          const status: ChildStatus = statusMap[child.id] === "busy" ? "run" : "ended";
          const steps = stepCountOf(messagesBySession[child.id]);
          // 在跑才走秒；已结束的用「终态时间 - 创建时间」，会话记录里没有终态时间就不显示
          const cost = status === "run" ? liveSpan(child.createdAt) : spanOf(child.createdAt, child.updatedAt);
          return (
            <div key={child.id} className="relative mb-1 ml-1 pl-3">
              <span className="absolute inset-y-1 left-0 w-[2px] rounded-full bg-border/90" aria-hidden="true" />
              <button
                onClick={() => {
                  setOpenId(child.id);
                  void loadSessionMessages(child.id);
                }}
                className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-body transition-colors hover:bg-accent/50"
              >
                <GitBranch className={cn("size-3.5 shrink-0", status === "run" ? "text-brand" : "text-muted-foreground")} />
                <span className="min-w-0 flex-1 truncate text-caption font-medium">
                  {child.title || child.id}
                </span>
                <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-meta", STATUS_CLASS[status])}>
                  {STATUS_LABEL[status]}
                </span>
                {steps !== undefined && (
                  <span className="shrink-0 text-meta text-muted-2 tabular-nums">{steps} 步</span>
                )}
                {cost && <span className="shrink-0 text-meta text-muted-2 tabular-nums">{cost}</span>}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
