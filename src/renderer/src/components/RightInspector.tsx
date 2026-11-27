import { useMemo, type ReactNode } from "react";
import {
  Activity,
  Check,
  Circle,
  CircleDot,
  Coins,
  Database,
  FileCode2,
  Gauge,
  HardDrive,
} from "lucide-react";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";
import type { Message, SessionDiffEntry, TodoItem } from "@/lib/types";

/**
 * zustand 的 selector 每次都得返回同一个引用，现造空数组会让
 * useSyncExternalStore 判定快照一直在变，直接把 React 打成死循环（#185）。
 */
const EMPTY_TODOS: TodoItem[] = [];
const EMPTY_DIFFS: SessionDiffEntry[] = [];
const EMPTY_MESSAGES: Message[] = [];

const RING_SIZE = 64;
const RING_STROKE = 5;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}

function splitPath(file: string): { name: string; dir: string } {
  const segments = file.split(/[\\/]/).filter(Boolean);
  const name = segments.pop() ?? file;
  return { name, dir: segments.join("/") };
}

function SectionHeading({ title, meta }: { title: string; meta?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h2 className="text-[12px] font-semibold tracking-[0.01em]">{title}</h2>
      {meta ? (
        <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground">
          {meta}
        </span>
      ) : null}
    </div>
  );
}

function TodoRow({ todo }: { todo: TodoItem }) {
  const done = todo.status === "completed";
  const running = todo.status === "in_progress";
  const high = todo.priority?.toLowerCase() === "high";

  return (
    <div className="flex items-start gap-2 py-[3px]">
      <span className="mt-[2px] grid size-3.5 shrink-0 place-items-center">
        {done ? (
          <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" strokeWidth={3} />
        ) : running ? (
          <CircleDot className="size-3.5 text-blue-600 dark:text-blue-400" strokeWidth={2} />
        ) : (
          <Circle className="size-3 text-muted-foreground/45" strokeWidth={1.8} />
        )}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 text-[12.5px] leading-[1.45]",
          done && "text-muted-foreground line-through decoration-muted-foreground/40",
        )}
      >
        {todo.content}
      </span>
      {high && (
        <span className="mt-px shrink-0 rounded border border-border/70 px-1 text-[10px] font-medium leading-[1.6] text-muted-foreground">
          P1
        </span>
      )}
    </div>
  );
}

/** 右栏：本次任务进度、待办、改动文件、运行指标，数据全部来自引擎已有状态 */
export function RightInspector() {
  const todos = useApp((s) =>
    s.sessionId ? (s.engine.todos[s.sessionId] ?? EMPTY_TODOS) : EMPTY_TODOS,
  );
  const diffs = useApp((s) =>
    s.sessionId ? (s.engine.diffs[s.sessionId] ?? EMPTY_DIFFS) : EMPTY_DIFFS,
  );
  const messages = useApp((s) =>
    s.sessionId ? (s.engine.messages[s.sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const model = useApp((s) => s.model);
  const connected = useApp((s) => s.engine.connected);
  const projectDir = useApp((s) => s.projectDir);

  const completedCount = todos.filter((t) => t.status === "completed").length;
  const remaining = todos.length - completedCount;
  const percent = todos.length > 0 ? Math.round((completedCount / todos.length) * 100) : 0;
  const progressText =
    todos.length === 0 ? "暂无任务" : remaining === 0 ? "已全部完成" : "正在执行";

  const totalAdditions = diffs.reduce((n, d) => n + (d.additions ?? 0), 0);
  const totalDeletions = diffs.reduce((n, d) => n + (d.deletions ?? 0), 0);

  const stats = useMemo(() => {
    let cost = 0;
    let last: Message | undefined;
    for (const m of messages) {
      if (m.info.role !== "assistant") continue;
      cost += m.info.cost ?? 0;
      last = m;
    }

    const tokens = last?.info.tokens;
    const cached = tokens?.cache?.read ?? 0;
    const input = tokens?.input ?? 0;
    const output = tokens?.output ?? 0;
    const prompt = input + cached;
    const limit = model?.contextLimit ?? 0;
    const elapsed = last ? (last.info.time.completed ?? Date.now()) - last.info.time.created : 0;

    return {
      hasUsage: Boolean(last),
      cost,
      contextUsed: prompt,
      limit,
      ratio: limit > 0 ? prompt / limit : null,
      cacheHit: prompt > 0 ? cached / prompt : null,
      // 少于 400ms 的回合算出来的速度是噪音
      speed: output > 0 && elapsed > 400 ? output / (elapsed / 1000) : null,
      streaming: last ? !last.info.time.completed : false,
    };
  }, [messages, model]);

  const projectName = splitPath(projectDir).name;
  const ratio = stats.ratio;
  const contextTone =
    ratio == null ? "normal" : ratio > 0.9 ? "danger" : ratio > 0.7 ? "warn" : "normal";
  const dashoffset = RING_LENGTH * (1 - percent / 100);

  return (
    <aside
      aria-label="任务检查器"
      className="flex h-full w-[280px] shrink-0 flex-col border-l border-border bg-card/60"
    >
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {/* 本次任务 */}
        <section className="border-b border-border/70 px-4 py-3.5">
          <SectionHeading title="本次任务" />
          {todos.length === 0 ? (
            <p className="mt-2 text-[12.5px] text-muted-foreground/80">
              本次会话还没有待办
            </p>
          ) : (
          <div className="mt-2.5 flex items-center gap-4">
            <div className="relative size-16 shrink-0">
              <svg
                viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
                className="size-full -rotate-90"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                aria-label="任务完成进度"
              >
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={RING_STROKE}
                  className="text-border"
                />
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={RING_STROKE}
                  strokeLinecap="round"
                  strokeDasharray={RING_LENGTH}
                  strokeDashoffset={dashoffset}
                  className="text-brand transition-[stroke-dashoffset] duration-300"
                />
              </svg>
              <span className="pointer-events-none absolute inset-0 grid place-items-center font-mono text-[13px] font-semibold tabular-nums">
                {percent}%
              </span>
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[12px] font-medium tabular-nums">
                {completedCount} / {todos.length} 项
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                {remaining > 0 && todos.length > 0 && (
                  <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-brand" />
                )}
                <span>{progressText}</span>
              </div>
              <div className="mt-2 h-[3px] overflow-hidden rounded-full bg-border/70">
                <span
                  className="block h-full rounded-full bg-brand transition-[width] duration-300"
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          </div>
          )}
        </section>

        {/* 待办清单 */}
        <section className="border-b border-border/70 px-4 py-3.5">
          <SectionHeading title="待办清单" meta={remaining > 0 ? `${remaining} 待完成` : undefined} />
          {todos.length === 0 ? (
            <p className="py-0.5 text-[12.5px] text-muted-foreground/80">暂无待办</p>
          ) : (
            <div className="max-h-[240px] overflow-y-auto pr-1">
              {todos.map((todo, index) => (
                <TodoRow key={todo.id ?? `${todo.content}-${index}`} todo={todo} />
              ))}
            </div>
          )}
        </section>

        {/* 改动文件 */}
        <section className="border-b border-border/70 px-4 py-3.5">
          <SectionHeading title="改动文件" meta={diffs.length > 0 ? diffs.length : undefined} />
          {diffs.length === 0 ? (
            <p className="py-0.5 text-[12.5px] text-muted-foreground/80">暂无改动</p>
          ) : (
            <>
              <div className="max-h-[208px] overflow-y-auto pr-1">
                {diffs.map((diff) => {
                  const { name, dir } = splitPath(diff.file);
                  return (
                    <div
                      key={diff.file}
                      title={diff.file}
                      className="flex items-baseline gap-2 py-[4px]"
                    >
                      <FileCode2 className="size-3.5 shrink-0 self-center text-muted-foreground/60" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] font-semibold leading-[1.35]">
                          {name}
                        </span>
                        {dir && (
                          <span className="block truncate text-[11px] leading-[1.35] text-muted-foreground">
                            {dir}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{diff.additions ?? 0}
                        </span>{" "}
                        <span className="text-rose-600 dark:text-rose-400">
                          -{diff.deletions ?? 0}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/70 pt-1.5 text-[11.5px]">
                <span className="text-muted-foreground">合计</span>
                <span className="font-mono text-[11.5px] tabular-nums">
                  <span className="text-emerald-600 dark:text-emerald-400">
                    +{totalAdditions}
                  </span>{" "}
                  <span className="text-rose-600 dark:text-rose-400">-{totalDeletions}</span>
                </span>
              </div>
            </>
          )}
        </section>

        {/* 运行指标 */}
        <section className="border-b border-border/70 px-4 py-3.5">
          <SectionHeading title="运行指标" meta={<Activity className="size-3" />} />
          <div className="space-y-1.5">
            <div
              title={
                stats.limit > 0
                  ? `最近一次请求的提示词 ${stats.contextUsed.toLocaleString()} tokens，模型窗口 ${stats.limit.toLocaleString()}`
                  : "最近一次请求的提示词用量"
              }
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                  <Database className="size-3 shrink-0 opacity-70" />
                  上下文
                </span>
                <span
                  className={cn(
                    "shrink-0 font-mono text-[12px] tabular-nums",
                    contextTone === "warn" && "text-amber-700 dark:text-amber-400",
                    contextTone === "danger" && "text-destructive",
                  )}
                >
                  {stats.hasUsage ? fmtTokens(stats.contextUsed) : "—"}
                  <span className="text-muted-foreground/50"> / </span>
                  {stats.limit > 0 ? fmtTokens(stats.limit) : "—"}
                </span>
              </div>
              <div className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-border/70">
                <span
                  className={cn(
                    "block h-full rounded-full transition-[width]",
                    contextTone === "danger"
                      ? "bg-destructive"
                      : contextTone === "warn"
                        ? "bg-amber-500"
                        : "bg-brand",
                  )}
                  style={{ width: `${Math.min(100, Math.round((ratio ?? 0) * 100))}%` }}
                />
              </div>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                <HardDrive className="size-3 shrink-0 opacity-70" />
                缓存命中
              </span>
              <span className="shrink-0 font-mono text-[12px] tabular-nums">
                {stats.cacheHit == null ? "—" : `${Math.round(stats.cacheHit * 100)}%`}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                <Gauge className="size-3 shrink-0 opacity-70" />
                输出速度
              </span>
              <span
                title={stats.streaming ? "本轮生成中" : "最近一轮的平均输出速度"}
                className="shrink-0 font-mono text-[12px] tabular-nums"
              >
                {stats.speed == null ? "—" : `${stats.speed.toFixed(0)} tok/s`}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                <Coins className="size-3 shrink-0 opacity-70" />
                本次成本
              </span>
              <span
                title="本会话累计花费"
                className="shrink-0 font-mono text-[12px] tabular-nums"
              >
                ${stats.cost.toFixed(4)}
              </span>
            </div>
          </div>
        </section>
      </div>

      <footer className="flex items-center gap-1.5 border-t border-border/70 px-4 py-2 text-[11px] text-muted-foreground">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            connected ? "bg-emerald-500" : "bg-muted-foreground/40",
          )}
        />
        <span className="shrink-0">sidecar {connected ? "已连接" : "未连接"}</span>
        {projectName && (
          <span
            title={projectDir}
            className="ml-auto min-w-0 truncate font-mono text-[10.5px] text-muted-foreground/80"
          >
            {projectName}
          </span>
        )}
      </footer>
    </aside>
  );
}
