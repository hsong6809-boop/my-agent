import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Streamdown } from "streamdown";
import { MARKDOWN_COMPONENTS, MARKDOWN_CONTROLS } from "@/components/CodeBlock";
import {
  AlertCircle,
  ArrowDown,
  Bot,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquare,
  Paperclip,
  Undo2,
} from "lucide-react";
import type { Message, Part, PatchPart, SubtaskPart, ToolPart } from "@/lib/types";
import { describeSubagentCard, type SubagentCard, type SubagentCardInput } from "@/lib/runtime-types";
import { describeActivity, formatElapsed, type Activity } from "@/lib/activity";
import { ToolCard } from "@/components/tools";
import { useApp } from "@/store/app-store";
import { useInspector } from "@/store/inspector";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";
import { splitAssistantParts } from "@/lib/message-fold";
import {
  foldMessages,
  foldSummaryTone,
  foldTerminalLabel,
  summarizeProcessParts,
  type FoldTerminal,
  type MessageRow,
} from "@/lib/message-fold";
import {
  anchorShowsJump,
  anchorWritesOffset,
  resolveAfterSend,
  resolveInitialAnchor,
  type AnchorDecision,
} from "@/lib/scroll-anchor";

function Chevron({ open, className }: { open: boolean; className?: string }) {
  const Icon = open ? ChevronDown : ChevronRight;
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} />;
}

export interface RollbackSummary {
  /** 从这条消息算起（含）到末尾会被一起回滚的消息条数 */
  messages: number;
  /** 这些消息里的改动快照涉及的文件数（去重） */
  files: number;
}

/**
 * 「撤销到此处」的真实后果：确认文案要写清回滚几条消息、几个文件，
 * 而不是让用户点下去才知道动了什么。从尾部往前扫一遍，逐个记下当时的计数。
 */
export function rollbackSummaries(messages: Message[]): Map<string, RollbackSummary> {
  const summaries = new Map<string, RollbackSummary>();
  const files = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    for (const part of messages[index].parts) {
      if (part.type !== "patch") continue;
      for (const file of (part as PatchPart).files ?? []) files.add(file);
    }
    summaries.set(messages[index].info.id, {
      messages: messages.length - index,
      files: files.size,
    });
  }
  return summaries;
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
      <Streamdown components={MARKDOWN_COMPONENTS} controls={MARKDOWN_CONTROLS}>
        {text}
      </Streamdown>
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
        className="flex items-center gap-1.5 text-body text-muted-foreground transition-colors hover:text-foreground"
      >
        <Chevron open={open} className="size-3" />
        <span className="font-medium">思考</span>
        {!open && <span className="text-muted-2">· 已折叠</span>}
      </button>
      {open && (
        <div className="mt-1.5 whitespace-pre-wrap text-body leading-[1.75] text-muted-foreground">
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
      <div className="flex items-center gap-2 px-2.5 py-1.5 text-body">
        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-mono">{part.filename ?? "附件"}</span>
        {part.mime && (
          <span className="shrink-0 text-caption text-muted-foreground">{part.mime}</span>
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

/** 子代理卡片的状态色：运行中 brand、完成 success、失败 destructive */
const SUBAGENT_BADGE: Record<SubagentCard["tone"], string> = {
  running: "bg-brand/10 text-brand",
  success: "bg-success/10 text-success",
  failed: "bg-destructive/10 text-destructive",
  idle: "bg-muted text-muted-foreground",
};

const SUBAGENT_DOT: Record<SubagentCard["tone"], string> = {
  running: "animate-pulse bg-brand",
  success: "bg-success",
  failed: "bg-destructive",
  idle: "bg-muted-foreground/50",
};

function subagentInputOf(part: Part): SubagentCardInput {
  if (part.type === "subtask") {
    const subtask = part as SubtaskPart;
    return { agent: subtask.agent, description: subtask.description, prompt: subtask.prompt };
  }
  const tool = part as ToolPart;
  return {
    status: tool.state?.status,
    input: tool.state?.input,
    output: tool.state?.output,
    metadata: tool.state?.metadata,
    time: tool.state?.time,
    agent: typeof tool.state?.input?.agent === "string" ? (tool.state.input.agent as string) : undefined,
  };
}

/**
 * 子代理是被委派出去的分支，不是一次工具调用：缩进 + 左侧竖向引导线表示
 * 「从这里分叉出去」，头部是子代理自己的标识、名字、状态和步数。
 */
export function SubagentBranch({ part, interrupted = false }: { part: Part; interrupted?: boolean }) {
  const [open, setOpen] = useState(false);
  const card = describeSubagentCard({ ...subagentInputOf(part), interrupted });
  const [now, setNow] = useState(() => Date.now());
  // ended 之后绝不能再走秒：中断掉的委派已经在引擎那边没了，跳下去只是骗人
  const running = card.tone === "running" && !card.ended;

  useEffect(() => {
    if (!running || card.startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [running, card.startedAt]);

  const elapsedMs =
    running && card.startedAt !== undefined ? Math.max(0, now - card.startedAt) : card.elapsedMs;
  const prompt = part.type === "subtask" ? (part as SubtaskPart).prompt : undefined;
  const tool = part.type === "tool" ? (part as ToolPart) : undefined;
  const body = tool?.state?.output ?? "";
  const error = tool?.state?.error ?? "";

  return (
    <div className="relative ml-2 pl-3.5">
      <span className="absolute inset-y-1 left-0 w-[2px] rounded-full bg-border/90" aria-hidden="true" />
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left text-body transition-colors hover:text-foreground"
      >
        <Chevron open={open} className="size-3" />
        <GitBranch className={cn("size-3.5 shrink-0", running ? "text-brand" : "text-muted-foreground")} />
        <span className="shrink-0 font-medium">{card.title}</span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-caption",
            SUBAGENT_BADGE[card.tone],
          )}
        >
          <span className={cn("size-1 rounded-full", SUBAGENT_DOT[card.tone])} />
          {card.statusLabel}
        </span>
        {card.steps !== undefined && (
          <span className="shrink-0 text-caption text-muted-2 tabular-nums">{card.steps} 步</span>
        )}
        {elapsedMs !== undefined && (
          <span className="shrink-0 text-caption text-muted-2 tabular-nums">
            {elapsedMs < 1000 ? `${elapsedMs}ms` : formatElapsed(elapsedMs / 1000)}
          </span>
        )}
        {!open && card.detail && (
          <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{card.detail}</span>
        )}
      </button>
      {open && (
        <div className="mt-1.5 flex flex-col gap-1.5">
          {prompt && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 px-2.5 py-2 font-mono text-caption leading-relaxed">
              {prompt}
            </pre>
          )}
          {card.detail && (
            <div className="text-caption leading-relaxed text-muted-foreground">{card.detail}</div>
          )}
          {error && <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-caption leading-relaxed text-destructive">{error}</pre>}
          {body && !error && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-caption leading-relaxed text-muted-foreground">
              {body}
            </pre>
          )}
          <div className="text-caption text-muted-2">
            子代理自己的步骤在主界面右栏「子代理」面板里展开。
          </div>
        </div>
      )}
    </div>
  );
}

/** agent 切换标记 */
function AgentPartView({ part }: { part: Part & { name?: string } }) {
  return (
    <div className="text-caption text-muted-foreground">
      切换到 agent <span className="font-mono">{part.name ?? "?"}</span>
    </div>
  );
}

function PatchPartView({ part }: { part: Part & { files?: string[] } }) {
  const count = part.files?.length ?? 0;
  if (!count) return null;
  return (
    <div className="text-caption text-muted-foreground">
      改动快照：<span className="font-mono">{part.files!.join(", ")}</span>
    </div>
  );
}

/** 委派出去的子代理（task 工具）走分支块，其余工具调用仍用工具卡 */
function isSubagentPart(part: Part): boolean {
  if (part.type === "subtask") return true;
  return part.type === "tool" && (part as ToolPart).tool === "task";
}

function PartView({ part, streaming, interrupted = false }: { part: Part; streaming: boolean; interrupted?: boolean }) {
  if (isSubagentPart(part)) return <SubagentBranch part={part} interrupted={interrupted} />;
  switch (part.type) {
    case "text":
      return <TextPartView part={part} streaming={streaming} />;
    case "reasoning":
      return <ReasoningPartView part={part} defaultOpen={streaming} />;
    case "tool":
      return <ToolCard part={part as ToolPart} />;
    case "file":
      return <FilePartView part={part} />;
    case "agent":
      return <AgentPartView part={part} />;
    case "patch":
      return <PatchPartView part={part} />;
    default:
      return null;
  }
}

/**
 * 一回合结束后的「过程」折叠块：把本回合所有思考、工具调用、子代理等合并成一层，
 * 默认整体折叠到最紧凑，而不是让每个思考/工具各自折叠。
 * 被中断/失败的回合折叠形态完全一样，只是摘要行换成语义色并标出终止原因。
 */
function ProcessGroup({ parts, terminal }: { parts: Part[]; terminal?: FoldTerminal | null }) {
  const [open, setOpen] = useState(false);
  const summary = summarizeProcessParts(parts).label;
  const label = foldTerminalLabel(terminal);
  const tone = foldSummaryTone(terminal);

  return (
    <div className="relative pl-3.5">
      <span className="absolute inset-y-1 left-0 w-[2px] rounded-full bg-border/70" />
      <button
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "flex items-center gap-1.5 text-body transition-colors hover:text-foreground",
          tone === "destructive"
            ? "text-destructive"
            : tone === "warning"
              ? "text-warning"
              : "text-muted-foreground",
        )}
      >
        <Chevron open={open} className="size-3" />
        <span className="font-medium">过程</span>
        <span className={cn("opacity-80", !tone && "text-muted-2")}>· {summary}</span>
        {label && <span className="font-medium">· {label}</span>}
        {!open && <span className={cn(!tone && "text-muted-2")}>· 已折叠</span>}
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-2.5">
          {parts.map((part) => (
            <PartView key={part.id} part={part} streaming={false} interrupted={terminal === "aborted"} />
          ))}
        </div>
      )}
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
      className="rounded px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {done ? "已复制" : "复制"}
    </button>
  );
}

const MessageItem = memo(function MessageItem({
  message,
  streaming,
  processParts,
  visibleParts,
  foldTerminal = null,
  foldAnswerless = false,
  rollbackCount = 0,
  rollbackFiles = 0,
  onReverted,
}: {
  message: Message;
  streaming: boolean;
  /** 跨消息折叠时，本轮全部过程 parts（来自前面几条助手消息） */
  processParts?: Part[];
  /** 跨消息折叠时，本条消息里需要显示的回答 parts */
  visibleParts?: Part[];
  /** 折叠的这一轮是中断/失败收尾的，摘要行要用语义色 */
  foldTerminal?: FoldTerminal | null;
  /** 这一轮没有输出任何最终结论 */
  foldAnswerless?: boolean;
  /** 回滚到这条会连带撤销的消息条数（含本条） */
  rollbackCount?: number;
  /** 这次回滚会撤销的文件改动数 */
  rollbackFiles?: number;
  /** 回滚成功后通知列表层弹「已回滚 · 撤销」 */
  onReverted?: () => void;
}) {
  const { info } = message;
  const parts = visibleParts ?? message.parts;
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
  const [confirmingRevert, setConfirmingRevert] = useState(false);
  const editRef = useRef<HTMLTextAreaElement | null>(null);
  // 本轮结束后把过程合并成一个折叠块；流式期间保持展开
  const fold = processParts
    ? { processParts, visibleParts: parts, folding: true }
    : !isUser && !streaming
      ? splitAssistantParts(parts)
      : null;

  // 内联编辑接管 Esc：否则 Esc 会落到底层的「中断任务」，编辑没取消反而把任务掐了
  useEffect(() => {
    if (!editing) return;
    const release = pushEscapeHandler(() => {
      setEditing(false);
      return true;
    });
    const el = editRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    return release;
  }, [editing]);

  // 确认条也是浮层：Esc 只收起确认条，不回滚也不中断任务
  useEffect(() => {
    if (!confirmingRevert) return;
    return pushEscapeHandler(() => {
      setConfirmingRevert(false);
      return true;
    });
  }, [confirmingRevert]);

  const submitEdit = () => {
    if (sending || !draft.trim()) return;
    setEditing(false);
    void editAndResend(info.id, draft);
  };

  const runRevert = () => {
    setConfirmingRevert(false);
    void (async () => {
      await revertTo(info.id);
      onReverted?.();
    })();
  };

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
        <div className="flex items-center gap-2 text-caption text-muted-foreground">
          <span
            className={cn(
              "text-body font-semibold tracking-tight",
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
                className="rounded px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                编辑
              </button>
              <button
                disabled={sending}
                onClick={() => void send(plainText)}
                className="rounded px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                重发
              </button>
            </>
          )}
          {!isUser && (
            <button
              disabled={sending}
              onClick={() => setConfirmingRevert((value) => !value)}
              aria-expanded={confirmingRevert}
              title="回滚到这条之前，撤销之后的改动（会先确认）"
              className="rounded px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              撤销到此处
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="rounded-lg border border-ring/50 bg-background p-2">
          <textarea
            ref={editRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submitEdit();
              }
            }}
            rows={3}
            aria-label="编辑这条消息"
            className="w-full resize-none bg-transparent text-title leading-relaxed outline-none"
          />
          <div className="mt-1 flex items-center justify-end gap-2">
            <span className="mr-auto text-meta text-muted-foreground">
              Esc 取消 · Ctrl/⌘ + Enter 发送
            </span>
            <button
              onClick={() => setEditing(false)}
              className="rounded-md border border-border px-2 py-0.5 text-body transition-colors hover:bg-accent"
            >
              取消
            </button>
            <button
              disabled={sending || !draft.trim()}
              onClick={submitEdit}
              className="rounded-md bg-primary px-2.5 py-0.5 text-body text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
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
        {fold?.folding ? (
          <>
            <ProcessGroup parts={fold.processParts} terminal={foldTerminal} />
            {fold.visibleParts.map((part) => (
              <PartView key={part.id} part={part} streaming={streaming} interrupted={foldTerminal === "aborted"} />
            ))}
            {fold.visibleParts.length === 0 && foldAnswerless && (
              <div
                className={cn(
                  "text-body",
                  foldTerminal === "failed" ? "text-destructive" : "text-warning",
                )}
              >
                {foldTerminal === "failed"
                  ? "本轮调用失败，没有输出最终结论"
                  : "本轮已中断，没有输出最终结论"}
              </div>
            )}
          </>
        ) : (
          parts.map((part) => (
            <PartView key={part.id} part={part} streaming={streaming} />
          ))
        )}
        {parts.length === 0 && !foldAnswerless && <div className="text-body text-muted-foreground">…</div>}
        </div>
      )}

      {confirmingRevert && (
        <div
          role="group"
          aria-label="确认撤销到此处"
          className="flex flex-wrap items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1.5"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <p className="min-w-0 flex-1 text-caption text-foreground">
            将回滚 {rollbackCount > 0 ? rollbackCount : 1} 条消息
            {rollbackFiles > 0 ? `、${rollbackFiles} 个文件改动` : "（不涉及文件改动）"}
            ；执行后 8 秒内可撤销。
          </p>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setConfirmingRevert(false)}
              className="rounded-md border border-border bg-background px-2 py-0.5 text-caption transition-colors hover:bg-accent"
            >
              取消
            </button>
            <button
              type="button"
              disabled={sending}
              onClick={runRevert}
              className="rounded-md bg-destructive px-2.5 py-0.5 text-caption font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              确认回滚
            </button>
          </div>
        </div>
      )}

      {info.error != null && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">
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

/** 列表里的一行：单条消息，或一整个已经折叠好的回合 */
function RowView({
  row,
  streaming,
  rollbacks,
  onReverted,
}: {
  row: MessageRow;
  streaming: boolean;
  rollbacks: Map<string, RollbackSummary>;
  onReverted: () => void;
}) {
  if (row.kind === "folded") {
    const summary = rollbacks.get(row.answer.info.id);
    return (
      <MessageItem
        message={row.answer}
        streaming={false}
        processParts={row.processParts}
        visibleParts={row.answerParts}
        foldTerminal={row.terminal}
        foldAnswerless={row.answerless}
        rollbackCount={summary?.messages}
        rollbackFiles={summary?.files}
        onReverted={onReverted}
      />
    );
  }
  const summary = rollbacks.get(row.message.info.id);
  return (
    <MessageItem
      message={row.message}
      streaming={streaming && row.message.info.role === "assistant"}
      rollbackCount={summary?.messages}
      rollbackFiles={summary?.files}
      onReverted={onReverted}
    />
  );
}

/**
 * 运行状态行：显示引擎此刻真正在做的事。
 * 计时只算当前阶段（since 由活动 part 自己的 start 决定），「本轮」总时长另外弱化显示——
 * 之前只有一行写死的「思考中」+ 整轮累计秒数，600 秒看着像卡死，其实早就换了好几个阶段。
 */
function ActivityRow({ activity }: { activity: Activity | null }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!activity) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activity]);

  if (!activity) return null;

  const stageSeconds = Math.max(0, (now - activity.since) / 1000);
  const turnSeconds = Math.max(0, (now - activity.turnStartedAt) / 1000);
  const label = describeActivity(activity);
  const waiting = activity.kind === "approval";
  const stopping = activity.kind === "stopping";
  // 引擎静默超过 2 分钟：明确说出来，别让人以为「还在思考」。
  // 起点取「最近一次事件」和「本轮开始」里更晚的那个，避免新一轮刚开始就误报静默。
  const lastBeat = Math.max(activity.lastEventAt ?? 0, activity.turnStartedAt);
  const silentSeconds = Math.max(0, (now - lastBeat) / 1000);

  return (
    <div className="flex flex-col gap-1 py-3 pl-9 text-body text-muted-foreground">
      <div className="flex items-baseline gap-1.5">
        <span className="inline-flex translate-y-[-1px] items-center gap-1">
          <span className={cn("size-1.5 animate-bounce rounded-full [animation-delay:-300ms]", waiting ? "bg-warning" : stopping ? "bg-destructive/60" : "bg-muted-foreground/50")} />
          <span className={cn("size-1.5 animate-bounce rounded-full [animation-delay:-150ms]", waiting ? "bg-warning" : stopping ? "bg-destructive/60" : "bg-muted-foreground/50")} />
          <span className={cn("size-1.5 animate-bounce rounded-full", waiting ? "bg-warning" : stopping ? "bg-destructive/60" : "bg-muted-foreground/50")} />
        </span>
        <span className={cn(waiting && "text-warning dark:text-warning", stopping && "text-destructive/90")}>{label}</span>
        <span className="font-mono text-caption tabular-nums opacity-60">{formatElapsed(stageSeconds)}</span>
        {turnSeconds - stageSeconds > 15 && (
          <span className="text-caption opacity-40">· 本轮 {formatElapsed(turnSeconds)}</span>
        )}
        {silentSeconds > 120 && (
          <span className="text-caption text-warning dark:text-warning">
            · 已 {formatElapsed(silentSeconds)} 没有引擎输出
          </span>
        )}
      </div>
      {activity.kind === "thinking" && activity.preview && (
        <div className="max-w-[820px] truncate pl-[18px] text-caption leading-relaxed text-muted-2">
          {activity.preview}
        </div>
      )}
    </div>
  );
}

export interface MessageListProps {
  messages: Message[];
  busy?: boolean;
  /** 当前阶段；busy 时由 App 推导后传进来 */
  activity?: Activity | null;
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

const ACTIVITY_KEY = "__activity__";
const AT_BOTTOM_SLOP = 40;
/** 用户没动过指针/滚轮时，离底部不到这个距离的偏差只当成行高测量漂移 */
const DRIFT_TOLERANCE = 160;
const USER_INTENT_MS = 3000;
/** 回滚后的撤销窗口：过期就自动收起，不再提供回退 */
const UNDO_WINDOW_MS = 8000;

/** 最新一条用户消息的 id：判断「是不是自己发的」只认它 */
function lastUserMessageId(messages: Message[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].info.role === "user") return messages[index].info.id;
  }
  return null;
}

export const MessageList = forwardRef<MessageListHandle, MessageListProps>(function MessageList(
  { messages, busy = false, activity = null },
  ref,
) {
  const boxRef = useRef<HTMLDivElement>(null);
  const openBrowser = useInspector((s) => s.openBrowser);
  const unrevert = useApp((s) => s.unrevert);
  // 吸底是「用户意图」而不是「当前偏移」：程序自己写的 scrollTop 也会触发 scroll，
  // 不能让它把跟随状态误判成「用户往上翻」
  const pinnedRef = useRef(true);
  const programmaticAtRef = useRef(0);
  const userIntentAtRef = useRef(0);
  // 上一次决策时看到的会话与最后一条用户消息，用来区分「换会话」「自己发的」「新内容到达」
  const prevAnchorRef = useRef<{ session: string | null; userId: string | null }>({
    session: null,
    userId: null,
  });
  /** 已经按末条定位过的会话，同一会话只定位一次 */
  const anchoredForKeyRef = useRef<string | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [undoVisible, setUndoVisible] = useState(false);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollAtRef = useRef(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 只有最后一条助手消息处于“正在生成”状态，其余消息一律走正式 markdown 渲染
  const streaming = busy;

  /**
   * 渲染行：一回合里引擎会产出好几条助手消息，必须按回合合并后再折，
   * 否则只有最后一条能折，前面的思考和工具调用仍然全部展开。
   * 引擎中断时消息没有任何收尾标记，靠 interruptedTurns 认出这一轮已经终止。
   */
  const interruptedTurns = useApp((s) => s.interruptedTurns);
  const interruptedIds = useMemo(
    () => new Set(Object.keys(interruptedTurns)),
    [interruptedTurns],
  );
  const rows = useMemo(
    () => foldMessages(messages, { foldingDisabled: busy, interruptedMessageIds: interruptedIds }),
    [messages, busy, interruptedIds],
  );
  const rollbacks = useMemo(() => rollbackSummaries(messages), [messages]);

  const count = rows.length + (busy ? 1 : 0);
  // 会话身份取自消息本身：App 切 sessionId 后、历史还没落地时拿到的是一份空表，
  // 这时候要当成「没就绪」，不能拿上个会话的末条下标去定位
  const sessionKey = messages[0]?.info.sessionID ?? null;
  const lastUserId = lastUserMessageId(messages);

  // 行高不定（markdown / 折叠的思考块 / 工具卡片 / diff），全部靠挂载后实测
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count,
    getScrollElement: () => boxRef.current,
    estimateSize: (i) => {
      if (i >= rows.length) return 48;
      const row = rows[i];
      if (row.kind === "folded") return 240;
      return row.message.info.role === "user" ? 72 : 168;
    },
    getItemKey: (i) => {
      if (i >= rows.length) return ACTIVITY_KEY;
      const row = rows[i];
      return row.kind === "folded" ? `fold:${row.id}` : row.message.info.id;
    },
    overscan: 6,
    // 聊天流：只要还贴着底，行高被重新测量（折叠块展开/收起、子代理卡、diff 变高）
    // 或末尾追加了新行，就让引擎把 offset 一起追到底，别再靠人手补 scrollTop
    anchorTo: "end",
    followOnAppend: true,
  });

  const markProgrammatic = () => {
    programmaticAtRef.current = performance.now();
  };

  useEffect(
    () => () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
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
    // anchorTo:"end" 会在行高被测量修正后自己把 offset 追到底，这里只负责第一跳。
    // 不要再裸写 scrollTop：那是按估值高度算的，而且引擎会把这次写当成外部滚动，
    // 把「跟着测量走」的在途命令丢掉，落点就永远差一截。
    virtualizer.scrollToEnd({ behavior: "auto" });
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

  /** 回滚成功后开一个 8 秒窗口：这段时间内点「撤销」就调 unrevert 把改动恢复回来 */
  // 稳定引用：消息行是 memo 的，这个回调每次新建会让所有行跟着重渲染
  const showUndoToast = useCallback(() => {
    setUndoVisible(true);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null;
      setUndoVisible(false);
    }, UNDO_WINDOW_MS);
  }, []);

  const runUndo = () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setUndoVisible(false);
    void unrevert();
  };

  /**
   * 一次 commit 只做一次位置决策，顺序固定：
   * 换会话（数据就绪后定位末条）→ 自己发送（强制吸底）→ 跟随 / 保持。
   * 决策是纯函数（lib/scroll-anchor），这里只负责把它落到 virtualizer 上。
   */
  const applyAnchor = (decision: AnchorDecision) => {
    if (decision.kind === "none") return;
    pinnedRef.current = decision.pinned;
    if (!anchorWritesOffset(decision)) {
      setShowJump(anchorShowsJump(decision));
      return;
    }
    setShowJump(false);
    // 流式片段一帧一次地走到这里，沿用 60ms 合并，别每片都写一次 offset
    if (decision.kind === "follow") throttledScrollToEnd();
    else scrollToEnd();
  };

  useLayoutEffect(() => {
    const previous = prevAnchorRef.current;
    prevAnchorRef.current = { session: sessionKey, userId: lastUserId };

    const initial = resolveInitialAnchor({
      sessionKey,
      ready: messages.length > 0,
      rowCount: count,
      anchoredForKey: anchoredForKeyRef.current,
    });
    if (initial.kind !== "none") {
      anchoredForKeyRef.current = sessionKey;
      applyAnchor(initial);
      return;
    }

    applyAnchor(
      resolveAfterSend({
        sessionKey,
        previousSessionKey: previous.session,
        lastUserId,
        previousUserId: previous.userId,
        rowCount: count,
        pinned: pinnedRef.current,
      }),
    );
    // 依赖只取内容：applyAnchor 用到的 ref / virtualizer 实例都是稳定的
  }, [messages, busy, rows, count, sessionKey, lastUserId]);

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
        const index = rows.findIndex((row) =>
          row.kind === "message"
            ? row.message.info.id === messageId
            : row.answer.info.id === messageId || row.hiddenIds.includes(messageId),
        );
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
    // 句柄里要按 id 找下标，rows 变了就得换新的闭包
    [rows],
  );

  const items = virtualizer.getVirtualItems();

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={boxRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-label="会话消息"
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
            <div className="flex h-64 items-center justify-center text-title text-muted-foreground">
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
                {item.index < rows.length ? (
                  <RowView
                    row={rows[item.index]}
                    streaming={streaming && item.index === rows.length - 1}
                    rollbacks={rollbacks}
                    onReverted={showUndoToast}
                  />
                ) : (
                  <ActivityRow activity={activity} />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {showJump && (
        <button
          onClick={scrollToBottom}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border bg-background px-3 py-1 text-body shadow-sm transition-colors hover:bg-accent"
        >
          <ArrowDown className="size-3.5" />
          回到底部
        </button>
      )}

      {undoVisible && (
        <div
          role="status"
          className="absolute right-4 bottom-3 z-[var(--z-toast,70)] flex items-center gap-2 rounded-lg border border-border bg-popover px-3 py-1.5 text-caption text-popover-foreground shadow-lg"
        >
          <span>已回滚</span>
          <span className="text-muted-2">·</span>
          <button
            type="button"
            onClick={runUndo}
            className="flex items-center gap-1 rounded-md bg-primary px-2 py-0.5 font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            <Undo2 className="size-3" />
            撤销
          </button>
        </div>
      )}
    </div>
  );
});
