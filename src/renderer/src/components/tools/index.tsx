import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  GitBranch,
  Globe,
  List,
  ListChecks,
  Search,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { DiffView } from "@/components/DiffView";
import type {
  BashMetadata,
  BashToolInput,
  PatchMetadata,
  ReadMetadata,
  ReadToolInput,
  TodoItem,
  TodoWriteMetadata,
  ToolPart,
  ToolStatus,
} from "@/lib/types";

const STATUS_LABEL: Record<string, string> = {
  pending: "等待",
  running: "运行中",
  completed: "完成",
  error: "失败",
};

const STATUS_CLASS: Record<string, string> = {
  pending: "bg-muted text-muted-foreground",
  running: "bg-blue-500/10 dark:bg-blue-500/20 text-blue-700 dark:text-blue-300",
  completed: "bg-emerald-500/10 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400",
  error: "bg-destructive/10 text-destructive",
};

function duration(part: ToolPart): string {
  const start = part.state?.time?.start;
  const end = part.state?.time?.end;
  if (!start || !end) return "";
  const ms = end - start;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function firstLine(text: string, max = 120): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** 状态色竖轨：一眼看出这条工具调用是跑着、成了还是挂了 */
const STATUS_RAIL: Record<string, string> = {
  pending: "bg-border",
  running: "bg-blue-300 dark:bg-blue-500",
  completed: "bg-emerald-300 dark:bg-emerald-500",
  error: "bg-red-400 dark:bg-red-500",
};

/** 所有工具卡片的共同外壳：状态轨 + 标题行 + 可折叠体 */
function ToolShell({
  icon: Icon,
  name,
  summary,
  status,
  elapsed,
  startedAt,
  accessory,
  defaultOpen = false,
  collapsible = true,
  children,
}: {
  icon: LucideIcon;
  name: string;
  summary?: string;
  status: ToolStatus;
  elapsed?: string;
  /** 工具开始执行的时刻：running 时用它实时走秒，而不是干等一个静态时长 */
  startedAt?: number;
  accessory?: ReactNode;
  defaultOpen?: boolean;
  collapsible?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (status !== "running" || !startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [status, startedAt]);

  const liveElapsed =
    status === "running" && startedAt
      ? (() => {
          const ms = Math.max(0, now - startedAt);
          return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
        })()
      : elapsed;

  return (
    <div className="flex overflow-hidden rounded-lg border border-border/40 bg-muted/60 dark:border-transparent dark:bg-muted/25">
      <div className={cn("w-[3px] shrink-0", STATUS_RAIL[status] ?? "bg-border")} />
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => collapsible && setOpen((v) => !v)}
          className={cn(
            "flex w-full items-center gap-2 px-2.5 py-2 text-left",
            collapsible && "transition-colors hover:bg-accent/50",
          )}
        >
          {collapsible ? (
            open ? (
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
            )
          ) : (
            <span className="size-3.5 shrink-0" />
          )}
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-mono text-[12px] font-semibold tracking-tight">
            {name}
          </span>
          {summary && (
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
              {summary}
            </span>
          )}
          {accessory}
          {liveElapsed && (
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {liveElapsed}
            </span>
          )}
          <span
            className={cn(
              "shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium",
              STATUS_CLASS[status] ?? "bg-muted text-muted-foreground",
            )}
          >
            {STATUS_LABEL[status] ?? status}
          </span>
        </button>

        {open && (
          <div className="space-y-1.5 px-2.5 pb-2">
            {status === "pending" && (
              <div className="px-0.5 text-[12px] text-muted-foreground">正在生成调用参数…</div>
            )}
            {children}
          </div>
        )}
      </div>
    </div>
  );
}

function Pre({
  children,
  tone = "muted",
}: {
  children: string;
  tone?: "muted" | "error";
}) {
  return (
    <pre
      className={cn(
        "max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md px-2.5 py-2 font-mono text-[12px] leading-[1.65]",
        tone === "muted"
          ? "bg-background/70 text-foreground/85"
          : "bg-destructive/8 text-destructive",
      )}
    >
      {children}
    </pre>
  );
}

/* ------------------------------ bash ------------------------------ */

function BashTool({ part }: { part: ToolPart }) {
  const input = part.state.input as BashToolInput | undefined;
  const meta = part.state.metadata as BashMetadata | undefined;
  const output = meta?.output ?? part.state.output ?? "";
  const exit = meta?.exit;
  const failed = part.state.status === "error" || (typeof exit === "number" && exit !== 0);

  return (
    <ToolShell
      icon={Terminal}
      name="bash"
      summary={input?.description || firstLine(input?.command ?? "")}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
      defaultOpen={failed}
      accessory={
        typeof exit === "number" && exit !== 0 ? (
          <span className="shrink-0 rounded bg-destructive/10 px-1 text-[11px] text-destructive tabular-nums">
            exit {exit}
          </span>
        ) : undefined
      }
    >
      <div className="overflow-hidden rounded-md bg-terminal">
          {input?.command && (
            <div className="flex gap-2 px-2.5 pt-2 pb-1 font-mono text-[12px] leading-[1.6]">
              <span className="shrink-0 select-none text-terminal-dim">❯</span>
              <span className="break-all text-terminal-foreground">{input.command}</span>
            </div>
          )}
          {output && (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all px-2.5 pb-2 font-mono text-[12px] leading-[1.6] text-terminal-dim">
              {output}
            </pre>
          )}
          {part.state.error && (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all px-2.5 pb-2 font-mono text-[12px] leading-[1.6] text-red-300">
              {part.state.error}
            </pre>
          )}
          {!input?.command && !output && !part.state.error && (
            <div className="px-2.5 py-2 font-mono text-[12px] text-terminal-dim">（等待输出）</div>
          )}
        </div>
    </ToolShell>
  );
}

/* --------------------------- apply_patch --------------------------- */

const PATCH_LABEL: Record<string, string> = {
  add: "新增",
  update: "修改",
  delete: "删除",
};

function PatchTool({ part }: { part: ToolPart }) {
  const meta = part.state.metadata as PatchMetadata | undefined;
  const files = meta?.files ?? [];
  const totals = files.reduce(
    (acc, f) => ({ a: acc.a + (f.additions ?? 0), d: acc.d + (f.deletions ?? 0) }),
    { a: 0, d: 0 },
  );

  const summary =
    files.length === 0
      ? firstLine(part.state.output ?? "")
      : files.length === 1
        ? files[0].relativePath
        : `${files.length} 个文件`;

  return (
    <ToolShell
      icon={FileDiff}
      name="apply_patch"
      summary={summary}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
      defaultOpen
      accessory={
        totals.a || totals.d ? (
          <span className="shrink-0 font-mono text-[11px] tabular-nums">
            <span className="text-emerald-700 dark:text-emerald-400">+{totals.a}</span>{" "}
            <span className="text-rose-700 dark:text-rose-400">-{totals.d}</span>
          </span>
        ) : undefined
      }
    >
      {files.length > 0 ? (
        <div className="space-y-2">
          {files.map((file) => (
            <div key={file.relativePath + file.type} className="space-y-1">
              <div className="flex items-baseline gap-1.5 text-[12px]">
                <span className="rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">
                  {PATCH_LABEL[file.type] ?? file.type}
                </span>
                <span className="min-w-0 truncate font-mono">{file.relativePath}</span>
                <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums">
                  <span className="text-emerald-700 dark:text-emerald-400">+{file.additions}</span>{" "}
                  <span className="text-rose-700 dark:text-rose-400">-{file.deletions}</span>
                </span>
              </div>
              <DiffView diff={file.diff} />
            </div>
          ))}
        </div>
      ) : part.state.error ? (
        <Pre tone="error">{part.state.error}</Pre>
      ) : (
        <Pre>{part.state.output ?? ""}</Pre>
      )}
    </ToolShell>
  );
}

/* ------------------------------ read ------------------------------ */

function ReadTool({ part }: { part: ToolPart }) {
  const input = part.state.input as ReadToolInput | undefined;
  const meta = part.state.metadata as ReadMetadata | undefined;
  const path = input?.filePath ?? part.state.title ?? "";

  return (
    <ToolShell
      icon={FileText}
      name="read"
      summary={meta?.preview ? `${path} · ${firstLine(meta.preview, 60)}` : path}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
    >
      <Pre>{part.state.output ?? part.state.error ?? ""}</Pre>
    </ToolShell>
  );
}

/* ---------------------------- todowrite ---------------------------- */

export const TODO_MARK: Record<string, string> = {
  completed: "✓",
  in_progress: "◐",
  cancelled: "✕",
  pending: "○",
};

export function TodoList({ todos }: { todos: TodoItem[] }) {
  return (
    <ul className="space-y-1">
      {todos.map((todo, i) => (
        <li key={`${todo.content}-${i}`} className="flex items-start gap-2 text-[12.5px]">
          <span
            className={cn(
              "mt-[1px] shrink-0 font-mono",
              todo.status === "completed" && "text-emerald-600 dark:text-emerald-400",
              todo.status === "in_progress" && "text-blue-600 dark:text-blue-400",
              todo.status === "cancelled" && "text-muted-foreground",
              todo.status === "pending" && "text-muted-foreground/60",
            )}
          >
            {TODO_MARK[todo.status] ?? "○"}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1",
              todo.status === "completed" && "text-muted-foreground line-through",
              todo.status === "cancelled" && "text-muted-foreground line-through",
            )}
          >
            {todo.content}
          </span>
          {todo.priority === "high" && (
            <span className="shrink-0 text-[11px] text-amber-600 dark:text-amber-400">高</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function TodoTool({ part }: { part: ToolPart }) {
  const meta = part.state.metadata as TodoWriteMetadata | undefined;
  const todos = meta?.todos ?? (part.state.input as any)?.todos ?? [];
  const done = todos.filter((t: TodoItem) => t.status === "completed").length;

  return (
    <ToolShell
      icon={ListChecks}
      name="todowrite"
      summary={`${done}/${todos.length} 完成`}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
      defaultOpen
      collapsible={false}
    >
      <TodoList todos={todos} />
    </ToolShell>
  );
}

/* ----------------------------- 兜底 ----------------------------- */

/** grep / glob / list 这类"给一段文本结果"的工具 */
function SearchTool({ part, icon }: { part: ToolPart; icon: LucideIcon }) {
  const input = (part.state.input ?? {}) as Record<string, unknown>;
  const summary =
    [input.pattern, input.query, input.path, input.include]
      .filter((v) => typeof v === "string" && v)
      .join("  ") || part.state.title || "";

  return (
    <ToolShell
      icon={icon}
      name={part.tool}
      summary={summary}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
      defaultOpen={part.state.status === "error"}
    >
      {part.state.error ? (
        <Pre tone="error">{part.state.error}</Pre>
      ) : (
        <Pre>{part.state.output ?? ""}</Pre>
      )}
    </ToolShell>
  );
}

function WebfetchTool({ part }: { part: ToolPart }) {
  const input = (part.state.input ?? {}) as { url?: string };
  const meta = part.state.metadata as { title?: string } | undefined;
  return (
    <ToolShell
      icon={Globe}
      name="webfetch"
      summary={meta?.title || input.url || part.state.title || ""}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
      defaultOpen={part.state.status === "error"}
    >
      {part.state.error ? (
        <Pre tone="error">{part.state.error}</Pre>
      ) : (
        <Pre>{part.state.output ?? ""}</Pre>
      )}
    </ToolShell>
  );
}

/** task 工具：派生一个子会话去干活 */
function TaskTool({ part }: { part: ToolPart }) {
  const input = (part.state.input ?? {}) as {
    description?: string;
    prompt?: string;
    subagent_type?: string;
  };
  const output = part.state.output ?? "";
  return (
    <ToolShell
      icon={GitBranch}
      name="task"
      summary={input.description || firstLine(output) || "子任务"}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
      accessory={
        input.subagent_type ? (
          <span className="shrink-0 rounded bg-muted px-1 text-[11px] text-muted-foreground">
            {input.subagent_type}
          </span>
        ) : undefined
      }
    >
      {input.prompt && <Pre>{input.prompt}</Pre>}
      {output && (
        <div className="border-t border-border">
          <Pre>{output}</Pre>
        </div>
      )}
      {part.state.error && (
        <div className="border-t border-border">
          <Pre tone="error">{part.state.error}</Pre>
        </div>
      )}
    </ToolShell>
  );
}

function GenericTool({ part }: { part: ToolPart }) {
  const { input, output, error } = part.state;
  const summary =
    part.state.title || firstLine(part.state.output ?? "") || part.tool;

  return (
    <ToolShell
      icon={Wrench}
      name={part.tool}
      summary={summary}
      status={part.state.status}
      elapsed={duration(part)}
      startedAt={part.state.time?.start}
    >
      {input && Object.keys(input).length > 0 && (
        <Pre>{JSON.stringify(input, null, 2)}</Pre>
      )}
      {error && (
        <div className="border-t border-border">
          <Pre tone="error">{error}</Pre>
        </div>
      )}
      {output && (
        <div className="border-t border-border">
          <Pre>{output}</Pre>
        </div>
      )}
    </ToolShell>
  );
}

/* --------------------------- 分发注册表 --------------------------- */

const REGISTRY: Record<string, ComponentType<{ part: ToolPart }>> = {
  bash: BashTool,
  shell: BashTool,
  apply_patch: PatchTool,
  patch: PatchTool,
  edit: PatchTool,
  write: PatchTool,
  read: ReadTool,
  todowrite: TodoTool,
  grep: ({ part }) => <SearchTool part={part} icon={Search} />,
  glob: ({ part }) => <SearchTool part={part} icon={Search} />,
  list: ({ part }) => <SearchTool part={part} icon={List} />,
  find: ({ part }) => <SearchTool part={part} icon={Search} />,
  webfetch: WebfetchTool,
  fetch: WebfetchTool,
  task: TaskTool,
};

export function ToolCard({ part }: { part: ToolPart }) {
  // 必须走 JSX（而不是 Renderer({part}) 函数直调）：直调会让渲染器里的
  // hook 挂到 ToolCard 的 hook 链上，工具切换时 hook 顺序一变就崩
  const Renderer = REGISTRY[part.tool] ?? GenericTool;
  return <Renderer part={part} />;
}
