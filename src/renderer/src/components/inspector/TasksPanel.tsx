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
import { formatDuration, formatTokens, sessionMetrics } from "@/lib/metrics";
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

function splitPath(file: string): { name: string; dir: string } {
  const segments = file.split(/[\\/]/).filter(Boolean);
  const name = segments.pop() ?? file;
  return { name, dir: segments.join("/") };
}

function SectionHeading({ title, meta }: { title: string; meta?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h2 className="text-caption font-semibold tracking-[0.01em]">{title}</h2>
      {meta ? (
        <span className="flex items-center gap-1 font-mono text-caption tabular-nums text-muted-foreground">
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
          <Check className="size-3.5 text-success dark:text-success" strokeWidth={3} />
        ) : running ? (
          <CircleDot className="size-3.5 text-info dark:text-info" strokeWidth={2} />
        ) : (
          <Circle className="size-3 text-muted-foreground/45" strokeWidth={1.8} />
        )}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 text-body leading-[1.45]",
          done && "text-muted-foreground line-through decoration-muted-foreground/40",
        )}
      >
        {todo.content}
      </span>
      {high && (
        <span className="mt-px shrink-0 rounded border border-border/70 px-1 text-meta font-medium leading-[1.6] text-muted-foreground">
          P1
        </span>
      )}
    </div>
  );
}

/** 右栏任务面板：本次任务进度、待办、改动文件、运行指标，数据全部来自引擎已有状态 */
export function TasksPanel() {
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

  const completedCount = todos.filter((t) => t.status === "completed").length;
  const remaining = todos.length - completedCount;
  const percent = todos.length > 0 ? Math.round((completedCount / todos.length) * 100) : 0;
  const progressText =
    todos.length === 0 ? "暂无任务" : remaining === 0 ? "已全部完成" : "正在执行";

  const totalAdditions = diffs.reduce((n, d) => n + (d.additions ?? 0), 0);
  const totalDeletions = diffs.reduce((n, d) => n + (d.deletions ?? 0), 0);

  // 会话级累计：流式期间 store 每 16ms 合批一次，messages 引用一变就重算，
  // 正在跑的那条按已流出字符估算，回合结束后被真实 usage 校正。
  const stats = useMemo(
    () => sessionMetrics(messages, { now: Date.now(), contextLimit: model?.contextLimit }),
    [messages, model],
  );

  const ratio = stats.context.ratio;
  const contextTone =
    ratio == null ? "normal" : ratio > 0.9 ? "danger" : ratio > 0.7 ? "warn" : "normal";
  const dashoffset = RING_LENGTH * (1 - percent / 100);
  const promptTotal = stats.totals.input + stats.totals.cacheRead + stats.totals.cacheWrite;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {/* 本次任务 */}
        <section className="border-b border-border/70 px-4 py-3.5">
          <SectionHeading title="本次任务" />
          {todos.length === 0 ? (
            <p className="mt-2 text-body text-muted-foreground/80">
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
              <span className="pointer-events-none absolute inset-0 grid place-items-center font-mono text-body font-semibold tabular-nums">
                {percent}%
              </span>
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-mono text-caption font-medium tabular-nums">
                {completedCount} / {todos.length} 项
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-caption text-muted-foreground">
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
            <p className="py-0.5 text-body text-muted-foreground/80">暂无待办</p>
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
            <p className="py-0.5 text-body text-muted-foreground/80">暂无改动</p>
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
                      <FileCode2 className="size-3.5 shrink-0 self-center text-muted-2" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-semibold leading-[1.35]">
                          {name}
                        </span>
                        {dir && (
                          <span className="block truncate text-caption leading-[1.35] text-muted-foreground">
                            {dir}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 font-mono text-caption tabular-nums">
                        <span className="text-success dark:text-success">
                          +{diff.additions ?? 0}
                        </span>{" "}
                        <span className="text-destructive dark:text-destructive">
                          -{diff.deletions ?? 0}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/70 pt-1.5 text-caption">
                <span className="text-muted-foreground">合计</span>
                <span className="font-mono text-caption tabular-nums">
                  <span className="text-success dark:text-success">
                    +{totalAdditions}
                  </span>{" "}
                  <span className="text-destructive dark:text-destructive">-{totalDeletions}</span>
                </span>
              </div>
            </>
          )}
        </section>

        {/* 运行指标 */}
        <section className="border-b border-border/70 px-4 py-3.5">
          <SectionHeading
            title="运行指标"
            meta={
              <>
                {stats.hasUsage ? (
                  <span title="本会话累计 输入/输出 tokens">
                    ↑{formatTokens(stats.totals.input)} ↓{formatTokens(stats.totals.output)}
                  </span>
                ) : null}
                <Activity className="size-3" />
              </>
            }
          />
          <div className="space-y-1.5">
            <div
              title={
                stats.context.limit > 0
                  ? `当前上下文 ${stats.context.used.toLocaleString()} tokens（最近一次请求），模型窗口 ${stats.context.limit.toLocaleString()}；本会话累计提示词 ${promptTotal.toLocaleString()}`
                  : `当前上下文 ${stats.context.used.toLocaleString()} tokens（最近一次请求）`
              }
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="flex items-center gap-1.5 text-caption text-muted-foreground">
                  <Database className="size-3 shrink-0 opacity-70" />
                  上下文
                </span>
                <span
                  className={cn(
                    "shrink-0 font-mono text-caption tabular-nums",
                    contextTone === "warn" && "text-warning dark:text-warning",
                    contextTone === "danger" && "text-destructive",
                  )}
                >
                  {stats.hasUsage ? formatTokens(stats.context.used) : "—"}
                  <span className="text-muted-2"> / </span>
                  {stats.context.limit > 0 ? formatTokens(stats.context.limit) : "—"}
                  {ratio == null ? null : (
                    <span className="ml-1 text-muted-2">
                      {Math.round(ratio * 100)}%
                    </span>
                  )}
                </span>
              </div>
              <div className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-border/70">
                <span
                  className={cn(
                    "block h-full rounded-full transition-[width]",
                    contextTone === "danger"
                      ? "bg-destructive"
                      : contextTone === "warn"
                        ? "bg-warning"
                        : "bg-brand",
                  )}
                  style={{ width: `${Math.min(100, Math.round((ratio ?? 0) * 100))}%` }}
                />
              </div>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 text-caption text-muted-foreground">
                <HardDrive className="size-3 shrink-0 opacity-70" />
                缓存命中
              </span>
              <span
                title={`本会话累计：缓存读 ${stats.totals.cacheRead.toLocaleString()} / 提示词 ${promptTotal.toLocaleString()}`}
                className="shrink-0 font-mono text-caption tabular-nums"
              >
                {stats.cacheHit == null ? "—" : `${Math.round(stats.cacheHit * 100)}%`}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 text-caption text-muted-foreground">
                <Gauge className="size-3 shrink-0 opacity-70" />
                输出速度
              </span>
              <span
                title={`本会话累计：输出 ${formatTokens(stats.totals.output)} tokens / 耗时 ${formatDuration(stats.elapsedMs)}${stats.live ? "（生成中，含实时估算）" : ""}`}
                className="shrink-0 font-mono text-caption tabular-nums"
              >
                {stats.speed == null ? "—" : `${stats.live ? "≈" : ""}${stats.speed.toFixed(0)} tok/s`}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 text-caption text-muted-foreground">
                <Coins className="size-3 shrink-0 opacity-70" />
                本次成本
              </span>
              <span
                title="本会话累计花费"
                className="shrink-0 font-mono text-caption tabular-nums"
              >
                ${stats.totals.cost.toFixed(4)}
              </span>
            </div>
          </div>
        </section>
    </div>
  );
}
