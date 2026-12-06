import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, ExternalLink, LoaderCircle, RefreshCw, Users } from "lucide-react";
import { useApp } from "@/store/app-store";
import { useInspector } from "@/store/inspector";
import { foldMessages, summarizeProcessParts } from "@/lib/message-fold";
import { cn } from "@/lib/utils";
import type { Message, Part, ToolPart } from "@/lib/types";

/**
 * 子代理面板：列出当前会话派生出来的子会话（引擎 task 工具派生的那些），
 * 点开可以在面板里直接看它跑到哪一步，也可以跳到主界面完整看。
 * 进度来自引擎事件：子会话的 message.part.* 事件本来就按 sessionID 落在 engine.messages 里，
 * 所以这里不需要额外轮询，只有「打开前补一次历史」。
 */

type ChildStatus = "run" | "done" | "failed" | "idle" | "ended";

const STATUS_LABEL: Record<ChildStatus, string> = {
  run: "运行中",
  done: "已完成",
  failed: "失败",
  idle: "空闲",
  ended: "已结束",
};

const STATUS_CLASS: Record<ChildStatus, string> = {
  run: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
  done: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  failed: "bg-destructive/10 text-destructive",
  idle: "bg-muted text-muted-foreground",
  ended: "bg-muted text-muted-foreground",
};

const EMPTY_MESSAGES: Message[] = [];

function elapsed(start?: number, end?: number): string {
  if (!start) return "";
  const ms = Math.max(0, (end ?? Date.now()) - start);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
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

function StepRow({ part }: { part: Part }) {
  if (part.type === "reasoning") {
    const text = ((part as { text?: string }).text ?? "").trim();
    if (!text) return null;
    return (
      <div className="rounded-md bg-muted/40 px-2 py-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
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
      <div className="whitespace-pre-wrap break-words px-0.5 text-[12px] leading-relaxed">
        {text.slice(0, 320)}
        {text.length > 320 ? "…" : ""}
      </div>
    );
  }
  if (part.type === "tool") {
    const tool = part as ToolPart;
    const status = tool.state?.status ?? "pending";
    const cost = elapsed(tool.state?.time?.start, tool.state?.time?.end);
    return (
      <div className="flex items-center gap-1.5 rounded-md border border-border/50 px-2 py-1 text-[11.5px]">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            status === "running" ? "animate-pulse bg-blue-500" : status === "completed" ? "bg-emerald-500" : status === "error" ? "bg-destructive" : "bg-muted-foreground/50",
          )}
        />
        <span className="shrink-0 font-mono font-medium">{tool.tool}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{toolSummary(tool)}</span>
        {cost && <span className="shrink-0 tabular-nums text-muted-foreground/70">{cost}</span>}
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
        className="flex w-full items-center gap-1 text-left text-[11.5px] text-muted-foreground transition-colors hover:text-foreground"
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
          <div className="truncate text-[12px] font-medium">{session?.title || childId}</div>
          <div className="truncate font-mono text-[10.5px] text-muted-foreground">{childId}</div>
        </div>
        <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px]", STATUS_CLASS[status])}>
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
          <div className="flex items-center gap-1.5 px-1 py-2 text-[11.5px] text-muted-foreground">
            <LoaderCircle className="size-3 animate-spin" />
            正在读取子代理会话…
          </div>
        )}
        {!loading && rows.length === 0 && (
          <div className="px-1 py-2 text-[11.5px] text-muted-foreground">这个子代理还没有产生任何步骤。</div>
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
  const loadSessionMessages = useApp((s) => s.loadSessionMessages);
  const [remote, setRemote] = useState<Array<{ id: string; title?: string; time?: { updated?: number } }>>([]);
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
    const byId = new Map<string, { id: string; title: string; updatedAt: number }>();
    for (const item of remote) {
      if (!item?.id) continue;
      byId.set(item.id, {
        id: item.id,
        title: item.title ?? "",
        updatedAt: item.time?.updated ?? 0,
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
      });
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [remote, sessions, sessionId]);

  if (openId) return <ChildDetail childId={openId} onBack={() => setOpenId(null)} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <span className="text-[11.5px] text-muted-foreground">
          本会话派生 {children.length} 个子代理
          {children.some((child) => statusMap[child.id] === "busy") && (
            <span className="ml-1 text-blue-600 dark:text-blue-300">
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
          <div className="px-1 py-2 text-[11.5px] text-muted-foreground">先打开一个会话。</div>
        )}
        {sessionId && children.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-[11.5px] text-muted-foreground">
            <Users className="size-5 opacity-40" />
            当前会话还没有派生子代理。
            <span className="text-[10.5px] opacity-70">
              子代理是 agent 用 task 工具并行跑的子会话，出现后会显示在这里。
            </span>
          </div>
        )}
        {children.map((child) => {
          // 列表里只区分「在跑」和「已结束」：没加载过它的消息，
          // 就不去猜成功还是失败，点开详情才给准确结论
          const status: ChildStatus = statusMap[child.id] === "busy" ? "run" : "ended";
          return (
            <button
              key={child.id}
              onClick={() => {
                setOpenId(child.id);
                void loadSessionMessages(child.id);
              }}
              className="mb-1 flex w-full flex-col gap-0.5 rounded-md border border-border/60 px-2 py-1.5 text-left transition-colors hover:bg-accent/50"
            >
              <div className="flex items-center gap-1.5">
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    status === "run" ? "animate-pulse bg-blue-500" : "bg-muted-foreground/40",
                  )}
                />
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
                  {child.title || child.id}
                </span>
                <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[10px]", STATUS_CLASS[status])}>
                  {STATUS_LABEL[status]}
                </span>
              </div>
              <div className="truncate pl-3 font-mono text-[10.5px] text-muted-foreground">{child.id}</div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
