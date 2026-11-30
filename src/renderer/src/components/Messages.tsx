import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Streamdown } from "streamdown";
import {
  AlertCircle,
  ArrowDown,
  Bot,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquare,
  Paperclip,
} from "lucide-react";
import type { Message, Part, ToolPart } from "@/lib/types";
import { ToolCard } from "@/components/tools";
import { useApp } from "@/store/app-store";
import { useInspector } from "@/store/inspector";
import { cn } from "@/lib/utils";

function Chevron({ open, className }: { open: boolean; className?: string }) {
  const Icon = open ? ChevronDown : ChevronRight;
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} />;
}

/**
 * 正文。流式阶段用纯文本：每个片段都完整解析一次 markdown 是长回复卡顿的主因，
 * 等本轮结束再交给 Streamdown 做正式排版。
 */
function TextPartView({ part, streaming }: { part: Part & { text?: string }; streaming: boolean }) {
  const text = part.text ?? "";
  if (!text.trim()) return null;
  if (streaming) {
    return (
      <div className="md-body">
        <p className="whitespace-pre-wrap break-words">{text}</p>
      </div>
    );
  }
  return (
    <div className="md-body">
      <Streamdown>{text}</Streamdown>
    </div>
  );
}

/** 思考块：从属层。用左侧竖线 + 缩进表达"这是内部推演，不是对用户说的话" */
function ReasoningPartView({
  part,
  defaultOpen = false,
}: {
  part: Part & { text?: string };
  defaultOpen?: boolean;
}) {
  // 手动操作优先；没手动过时，流式期间自动展开，结束后保持展开不回弹
  const [manual, setManual] = useState<boolean | null>(null);
  const [autoOpened, setAutoOpened] = useState(defaultOpen);

  useEffect(() => {
    if (defaultOpen) setAutoOpened(true);
  }, [defaultOpen]);

  const open = manual ?? (defaultOpen || autoOpened);
  const text = part.text ?? "";
  if (!text.trim()) return null;
  return (
    <div className="relative pl-3.5">
      <span className="absolute inset-y-1 left-0 w-[2px] rounded-full bg-border/90" />
      <button
        onClick={() => setManual(!open)}
        className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <Chevron open={open} className="size-3" />
        <span className="font-medium">思考</span>
        {!open && <span className="text-muted-foreground/60">· 已折叠</span>}
      </button>
      {open && (
        <div className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-[1.75] text-muted-foreground">
          {text}
        </div>
      )}
    </div>
  );
}

/** 附件 / 图片 */
function FilePartView({ part }: { part: Part & { url?: string; filename?: string; mime?: string } }) {
  const isImage = part.mime?.startsWith("image/") && part.url;
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 bg-muted/25">
      <div className="flex items-center gap-2 px-2.5 py-1.5 text-[12.5px]">
        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-mono">{part.filename ?? "附件"}</span>
        {part.mime && (
          <span className="shrink-0 text-[11px] text-muted-foreground">{part.mime}</span>
        )}
      </div>
      {isImage && (
        <img
          src={part.url}
          alt={part.filename ?? ""}
          className="max-h-64 w-full border-t border-border object-contain"
        />
      )}
    </div>
  );
}

/** 子会话：task 工具派生出来的并行 agent，点开看不到内部，但至少要让用户知道它跑了 */
function SubtaskPartView({ part }: { part: Part & { agent?: string; description?: string; prompt?: string } }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 bg-muted/25">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] transition-colors hover:bg-accent/60"
      >
        <Chevron open={open} />
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-mono font-medium">子会话</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">
          {part.description ?? part.agent ?? ""}
        </span>
      </button>
      {open && part.prompt && (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap border-t border-border bg-muted/40 px-2.5 py-2 font-mono text-[12px] leading-relaxed">
          {part.prompt}
        </pre>
      )}
    </div>
  );
}

/** agent 切换标记 */
function AgentPartView({ part }: { part: Part & { name?: string } }) {
  return (
    <div className="text-[12px] text-muted-foreground">
      切换到 agent <span className="font-mono">{part.name ?? "?"}</span>
    </div>
  );
}

function PatchPartView({ part }: { part: Part & { files?: string[] } }) {
  const count = part.files?.length ?? 0;
  if (!count) return null;
  return (
    <div className="text-[12px] text-muted-foreground">
      改动快照：<span className="font-mono">{part.files!.join(", ")}</span>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } catch {
          /* 剪贴板不可用时静默 */
        }
      }}
      className="rounded px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {done ? "已复制" : "复制"}
    </button>
  );
}

const MessageItem = memo(function MessageItem({
  message,
  streaming,
}: {
  message: Message;
  streaming: boolean;
}) {
  const { info, parts } = message;
  const isUser = info.role === "user";
  const send = useApp((s) => s.send);
  const sending = useApp((s) => s.sending);
  const editAndResend = useApp((s) => s.editAndResend);
  const revertTo = useApp((s) => s.revertTo);

  const plainText = parts
    .filter((p) => p.type === "text")
    .map((p) => (p as { text?: string }).text ?? "")
    .join("");

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(plainText);

  return (
    <div id={`msg-${info.id}`} className="group flex gap-3">
      {/* 时间线 gutter：竖线贯穿整行，节点标出这一轮的角色 */}
      <div className="relative w-6 shrink-0">
        <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border/70" />
        <span
          className={cn(
            "relative z-10 mt-4 flex size-6 items-center justify-center rounded-full border bg-background",
            isUser
              ? "border-brand/40 text-brand"
              : "border-border text-muted-foreground",
          )}
        >
          {isUser ? <MessageSquare className="size-3" /> : <Bot className="size-3.5" />}
        </span>
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-2 py-4">
        <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <span
            className={cn(
              "text-[12.5px] font-semibold tracking-tight",
              isUser ? "text-brand" : "text-foreground",
            )}
          >
            {isUser ? "你" : "助手"}
          </span>
        {!isUser && info.modelID && <span className="font-mono">{info.modelID}</span>}
        {!isUser && (info.tokens?.output ?? 0) > 0 && (
          <span className="tabular-nums">
            ↑{info.tokens?.input} ↓{info.tokens?.output}
          </span>
        )}
        {!isUser && typeof info.cost === "number" && info.cost > 0 && (
          <span className="tabular-nums">${info.cost.toFixed(4)}</span>
        )}
        <div className="ml-auto flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
          {plainText && <CopyButton text={plainText} />}
          {isUser && plainText && (
            <>
              <button
                disabled={sending}
                onClick={() => {
                  setDraft(plainText);
                  setEditing(true);
                }}
                className="rounded px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                编辑
              </button>
              <button
                disabled={sending}
                onClick={() => void send(plainText)}
                className="rounded px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                重发
              </button>
            </>
          )}
          {!isUser && (
            <button
              disabled={sending}
              onClick={() => void revertTo(info.id)}
              title="回滚到这条之前，撤销之后的改动"
              className="rounded px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              撤销到此处
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="rounded-lg border border-ring/50 bg-background p-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            className="w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none"
          />
          <div className="mt-1 flex justify-end gap-2">
            <button
              onClick={() => setEditing(false)}
              className="rounded-md border border-border px-2 py-0.5 text-[12.5px] transition-colors hover:bg-accent"
            >
              取消
            </button>
            <button
              disabled={sending || !draft.trim()}
              onClick={() => {
                setEditing(false);
                void editAndResend(info.id, draft);
              }}
              className="rounded-md bg-primary px-2.5 py-0.5 text-[12.5px] text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              回滚并重发
            </button>
          </div>
        </div>
      ) : (
        <div
          className={cn(
            "flex flex-col gap-2.5",
            // 用户发言给一层浅底 + 左侧色条，扫读时能一眼分出问与答；短的贴着内容宽
            isUser &&
              "w-fit max-w-full self-start rounded-lg border-l-[3px] border-brand bg-brand-soft/60 py-2.5 pr-4 pl-3 dark:border-brand dark:bg-muted/40",
          )}
        >
        {parts.map((part) => {
          switch (part.type) {
            case "text":
              return <TextPartView key={part.id} part={part} streaming={streaming} />;
            case "reasoning":
              return <ReasoningPartView key={part.id} part={part} defaultOpen={streaming} />;
            case "tool":
              return <ToolCard key={part.id} part={part as ToolPart} />;
            case "file":
              return <FilePartView key={part.id} part={part} />;
            case "subtask":
              return <SubtaskPartView key={part.id} part={part} />;
            case "agent":
              return <AgentPartView key={part.id} part={part} />;
            case "patch":
              return <PatchPartView key={part.id} part={part} />;
            default:
              return null;
          }
        })}
        {parts.length === 0 && <div className="text-[13px] text-muted-foreground">…</div>}
        </div>
      )}

      {info.error != null && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[13px] text-destructive">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertCircle className="size-3.5 shrink-0" />
            {info.finish === "aborted" ? "本轮已终止" : "本轮调用失败"}
          </div>
          <p className="mt-1 break-words">
            {info.finish === "aborted"
              ? "模型已停止生成。可以编辑上一条消息后重发，或在顶部错误条中重试。"
              : typeof info.error === "string"
                ? info.error
                : ((info.error as any)?.data?.message ??
                  (info.error as any)?.message ??
                  (info.error as any)?.name ??
                  "模型调用失败")}
          </p>
        </div>
      )}
      </div>
    </div>
  );
});

/** 运行中的三点头 + 已等待秒数：模型首个片段可能要等很久，没有计时会像卡死 */
function ThinkingRow({ startedAt }: { startedAt: number | null }) {
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!startedAt) return;
    const tick = () => setSeconds(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <div className="flex items-center gap-1.5 py-3 pl-9 text-[13px] text-muted-foreground">
      <span className="inline-flex items-center gap-1">
        <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground/50 [animation-delay:-300ms]" />
        <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground/50 [animation-delay:-150ms]" />
        <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground/50" />
      </span>
      思考中…
      {seconds > 0 && <span className="ml-1 font-mono text-[12px] tabular-nums opacity-60">{seconds}s</span>}
    </div>
  );
}

export interface MessageListProps {
  messages: Message[];
  busy?: boolean;
}

/**
 * 虚拟化后，超出窗口的行在 DOM 里根本不存在，`document.getElementById(`msg-${id}`)`
 * 会拿到 null（CommandPalette 现在就是这么定位的）。外部要跳转某条消息请改用本句柄：
 *
 *   const listRef = useRef<MessageListHandle>(null)
 *   <MessageList ref={listRef} messages={messages} busy={busy} />
 *   listRef.current?.scrollToMessage(id)   // 内部先把这条渲染出来，再居中
 *
 * 每行根节点上的 `id={`msg-${id}`}` 仍然保留：行已挂载时旧写法依旧有效。
 */
export interface MessageListHandle {
  /** 滚到指定消息并居中；返回 false 表示当前 messages 里没有这条 */
  scrollToMessage: (messageId: string) => boolean;
  /** 回到底部并恢复「吸底」跟随 */
  scrollToBottom: () => void;
}

const THINKING_KEY = "__thinking__";
const AT_BOTTOM_SLOP = 40;
/** 用户没动过指针/滚轮时，离底部不到这个距离的偏差只当成行高测量漂移 */
const DRIFT_TOLERANCE = 160;
const USER_INTENT_MS = 3000;

export const MessageList = forwardRef<MessageListHandle, MessageListProps>(function MessageList(
  { messages, busy = false },
  ref,
) {
  const boxRef = useRef<HTMLDivElement>(null);
  const openBrowser = useInspector((s) => s.openBrowser);
  // 吸底是「用户意图」而不是「当前偏移」：程序自己写的 scrollTop 也会触发 scroll，
  // 不能让它把跟随状态误判成「用户往上翻」
  const pinnedRef = useRef(true);
  const programmaticAtRef = useRef(0);
  const userIntentAtRef = useRef(0);
  const prevFirstIdRef = useRef<string | undefined>(undefined);
  const [showJump, setShowJump] = useState(false);
  const lastScrollAtRef = useRef(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 只有最后一条助手消息处于“正在生成”状态，其余消息一律走正式 markdown 渲染
  const streaming = busy;
  // 本轮开始等待的时刻，用来在空窗期给出计时反馈
  const [streamStartedAt, setStreamStartedAt] = useState<number | null>(null);

  useEffect(() => {
    setStreamStartedAt((prev) => (busy ? (prev ?? Date.now()) : null));
  }, [busy]);

  const count = messages.length + (busy ? 1 : 0);

  // 行高不定（markdown / 折叠的思考块 / 工具卡片 / diff），全部靠挂载后实测
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count,
    getScrollElement: () => boxRef.current,
    estimateSize: (i) => {
      if (i >= messages.length) return 48;
      return messages[i].info.role === "user" ? 72 : 168;
    },
    getItemKey: (i) => (i < messages.length ? messages[i].info.id : THINKING_KEY),
    overscan: 6,
  });

  const markProgrammatic = () => {
    programmaticAtRef.current = performance.now();
  };

  useEffect(
    () => () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    },
    [],
  );

  const noteIntent = () => {
    userIntentAtRef.current = performance.now();
  };

  const scrollToEnd = () => {
    const box = boxRef.current;
    if (!box) return;
    markProgrammatic();
    // scrollToEnd 会把「到底」记成在途命令，行高测量修正后自己再追一次
    virtualizer.scrollToEnd({ behavior: "auto" });
    // 首帧 scrollElement 还没注册、或本轮 totalSize 只是估值时兜一下
    requestAnimationFrame(() => {
      const el = boxRef.current;
      if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
    });
  };

  /**
   * 流式期间每个片段都会调用一次滚底，读 scrollHeight 会强制布局。
   * 这里按 60ms 窗口合并，保证跟手又不会把主线程拖垮。
   */
  const SCROLL_THROTTLE_MS = 60;
  const throttledScrollToEnd = () => {
    const now = performance.now();
    const elapsed = now - lastScrollAtRef.current;
    if (elapsed >= SCROLL_THROTTLE_MS) {
      lastScrollAtRef.current = now;
      scrollToEnd();
      return;
    }
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      if (!pinnedRef.current) return;
      lastScrollAtRef.current = performance.now();
      scrollToEnd();
    }, SCROLL_THROTTLE_MS - elapsed);
  };

  const unpin = () => {
    const box = boxRef.current;
    if (!box) return;
    // 内容没溢出就谈不上「往上翻」
    if (box.scrollHeight - box.clientHeight < AT_BOTTOM_SLOP) return;
    pinnedRef.current = false;
    setShowJump(true);
  };

  const centerOn = (messageId: string) => {
    const box = boxRef.current;
    const el = document.getElementById(`msg-${messageId}`);
    if (!box || !el) return;
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const off = (r.top + r.bottom) / 2 - (b.top + b.bottom) / 2;
    if (Math.abs(off) > 8) {
      markProgrammatic();
      el.scrollIntoView({ block: "center" });
    }
  };

  const scrollToBottom = () => {
    pinnedRef.current = true;
    setShowJump(false);
    scrollToEnd();
  };

  // 只在用户本来就贴着底部时才跟随新内容，否则让他安静地往上读
  useLayoutEffect(() => {
    const firstId = messages[0]?.info.id;
    if (prevFirstIdRef.current !== firstId) {
      // 换会话：从头开始跟到底，别把上个会话的滚动位置带过来
      prevFirstIdRef.current = firstId;
      pinnedRef.current = true;
      setShowJump(false);
      scrollToEnd();
      return;
    }
    if (pinnedRef.current) throttledScrollToEnd();
    else setShowJump(true);
    // 依赖只取内容：scrollToEnd 用到的 ref / virtualizer 实例都是稳定的
  }, [messages, busy]);

  const onScroll = () => {
    const box = boxRef.current;
    if (!box) return;
    const away = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (away < AT_BOTTOM_SLOP) {
      pinnedRef.current = true;
      setShowJump(false);
      return;
    }
    const now = performance.now();
    // 刚才那一下是我们自己写的 scrollTop（吸底 / 定位），不算用户意图
    if (now - programmaticAtRef.current < 250) return;
    // 指针/滚轮都没动过，这点偏差多半是行高测量修正带来的漂移，不是上翻
    if (now - userIntentAtRef.current > USER_INTENT_MS && away < DRIFT_TOLERANCE) return;
    pinnedRef.current = false;
    setShowJump(true);
  };

  useImperativeHandle(
    ref,
    () => ({
      scrollToMessage: (messageId: string) => {
        const index = messages.findIndex((m) => m.info.id === messageId);
        if (index < 0) return false;
        pinnedRef.current = false;
        // 目标行未挂载时只能按已测量 + 估算的偏移先滚进虚拟窗口
        markProgrammatic();
        virtualizer.scrollToIndex(index, { align: "center", behavior: "auto" });
        // 估值落点会随测量变化，几帧内以真实节点为准校正一次
        let frames = 0;
        const settle = () => {
          centerOn(messageId);
          const box = boxRef.current;
          if (box) {
            const atBottom =
              box.scrollHeight - box.scrollTop - box.clientHeight < AT_BOTTOM_SLOP;
            pinnedRef.current = atBottom;
            setShowJump(!atBottom);
          }
          if (++frames < 6) requestAnimationFrame(settle);
        };
        requestAnimationFrame(settle);
        return true;
      },
      scrollToBottom,
    }),
    // 句柄里要按 id 找下标，messages 变了就得换新的闭包
    [messages],
  );

  const items = virtualizer.getVirtualItems();

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={boxRef}
        onScroll={onScroll}
        onPointerDown={noteIntent}
        onClickCapture={(event) => {
          // markdown 里的 http 链接交给内置浏览器，不打断当前会话上下文
          const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
          if (!(anchor instanceof HTMLAnchorElement)) return;
          const href = anchor.getAttribute("href") ?? "";
          if (!/^https?:\/\//i.test(href)) return;
          event.preventDefault();
          event.stopPropagation();
          openBrowser(href);
        }}
        onWheel={(e) => {
          noteIntent();
          if (e.deltaY < 0) unpin();
        }}
        className="h-full overflow-y-auto px-6 py-2"
      >
        <div className="mx-auto w-full max-w-[920px]">
          {messages.length === 0 && (
            <div className="flex h-64 items-center justify-center text-[14px] text-muted-foreground">
              输入第一句话开始
            </div>
          )}
          <div
            style={{ position: "relative", height: virtualizer.getTotalSize(), width: "100%" }}
          >
            {items.map((item) => (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${item.start}px)`,
                }}
              >
                {item.index < messages.length ? (
                  <MessageItem
                    message={messages[item.index]}
                    streaming={
                      streaming &&
                      item.index === messages.length - 1 &&
                      messages[item.index].info.role === "assistant"
                    }
                  />
                ) : (
                  <ThinkingRow startedAt={streamStartedAt} />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {showJump && (
        <button
          onClick={scrollToBottom}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border bg-background px-3 py-1 text-[12.5px] shadow-sm transition-colors hover:bg-accent"
        >
          <ArrowDown className="size-3.5" />
          回到底部
        </button>
      )}
    </div>
  );
});
