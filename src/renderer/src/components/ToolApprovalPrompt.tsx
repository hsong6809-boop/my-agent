import { useMemo, useState } from "react";
import { ChevronRight, Clock, Crosshair, ShieldAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { sessionTitleOf, useApp } from "@/store/app-store";
import type { SessionInfo } from "@/lib/types";
import {
  approvalScopeOptions,
  splitApprovalQueue,
  useApproval,
  type ApprovalRequest,
  type ApprovalScope,
} from "@/store/approval";

const FIELD_FOLD_CHARS = 2000;
const MAX_DISPLAY_BYTES = 128 * 1024;
// LCS 表格的单元上限：超过就退化成整段删除+整段新增，避免大文件把渲染线程拖死。
const MAX_LCS_CELLS = 250_000;
const SENSITIVE_KEY = /(?:password|passwd|token|secret|credential)/i;
const WRITE_TOOLS = new Set(["project_agents_write", "profile_update"]);
const CONTENT_FIELDS = ["content", "text", "body"];
const OLD_CONTENT_FIELDS = ["oldContent", "previousContent", "oldText", "originalContent", "before"];
const MASK = "[已脱敏]";
/** 真正的内容体才走等宽：命令、代码、文件正文。参数名和普通取值用正文样式读得更顺。 */
const MONO_FIELDS = /^(command|cmd|script|code|source|content|text|body|snippet|patch|diff|stdin|query|oldContent|previousContent|oldText|originalContent|before)$/i;

type DiffOp = { kind: "hunk" | "ctx" | "add" | "del"; text: string };
type RiskTone = "warning" | "destructive" | "info";

const RISK_META: Record<string, { label: string; tone: RiskTone }> = {
  critical: { label: "极高风险", tone: "destructive" },
  high: { label: "高风险", tone: "warning" },
  medium: { label: "中风险", tone: "warning" },
  low: { label: "低风险", tone: "info" },
};

const RISK_STYLE: Record<RiskTone, { frame: string; rail: string; strip: string; icon: string; badge: string }> = {
  warning: {
    frame: "border-warning/40",
    rail: "bg-warning",
    strip: "border-warning/30 bg-warning/10",
    icon: "bg-warning/20 text-warning",
    badge: "bg-warning text-warning-foreground",
  },
  destructive: {
    frame: "border-destructive/40",
    rail: "bg-destructive",
    strip: "border-destructive/30 bg-destructive/10",
    icon: "bg-destructive/15 text-destructive",
    badge: "bg-destructive text-destructive-foreground",
  },
  info: {
    frame: "border-info/40",
    rail: "bg-info",
    strip: "border-info/30 bg-info/10",
    icon: "bg-info/15 text-info",
    badge: "bg-info text-info-foreground",
  },
};

/** 影响对象优先于其它参数：这几个字段决定「这条审批会动到哪儿」 */
const TARGET_FIELDS: Array<{ keys: string[]; label: string }> = [
  { keys: ["path", "filePath", "file", "targetPath"], label: "目标文件" },
  { keys: ["url", "href"], label: "目标地址" },
  { keys: ["command", "cmd"], label: "要执行的命令" },
  { keys: ["ref", "selector"], label: "页面元素" },
  { keys: ["dir", "cwd"], label: "工作目录" },
];

function textOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function maskedArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args ?? {}).map(([key, value]) => [key, SENSITIVE_KEY.test(key) ? MASK : value]),
  );
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

function riskOf(risk: string): { label: string; tone: RiskTone } {
  const key = risk.trim().toLowerCase();
  return RISK_META[key] ?? { label: risk ? `风险 ${risk}` : "风险未知", tone: "warning" };
}

/** 写文件类工具：project_agents_write、profile_update，或任何带 content/text/body 的 high 风险工具。 */
function writePayload(request: ApprovalRequest): { key: string; text: string } | null {
  const writeTool = WRITE_TOOLS.has(request.tool)
    || (request.risk === "high" && CONTENT_FIELDS.some((field) => textOf(request.args?.[field]) != null));
  if (!writeTool) return null;
  for (const field of CONTENT_FIELDS) {
    const value = textOf(request.args?.[field]);
    if (value != null) return { key: field, text: SENSITIVE_KEY.test(field) ? MASK : value };
  }
  // profile_update 这类没有整块正文的写工具，把脱敏后的参数当作全文展示。
  return { key: "参数全文", text: JSON.stringify(maskedArgs(request.args), null, 2) };
}

function previousValue(args: Record<string, unknown> | undefined): string | null {
  for (const field of OLD_CONTENT_FIELDS) {
    const value = textOf(args?.[field]);
    if (value != null) return value;
  }
  return null;
}

function targetOf(args: Record<string, unknown>): { key: string; label: string; value: unknown } | null {
  for (const field of TARGET_FIELDS) {
    for (const key of field.keys) {
      const value = args[key];
      if (value == null || value === "" || typeof value === "object") continue;
      return { key, label: field.label, value };
    }
  }
  return null;
}

function isMonoField(key: string, text: string): boolean {
  return MONO_FIELDS.test(key) || text.includes("\n");
}

function diffMiddle(before: string[], after: string[], ops: DiffOp[]): void {
  if (!before.length || !after.length || before.length * after.length > MAX_LCS_CELLS) {
    for (const line of before) ops.push({ kind: "del", text: line });
    for (const line of after) ops.push({ kind: "add", text: line });
    return;
  }
  const cols = after.length + 1;
  const lcs = new Uint32Array((before.length + 1) * cols);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      lcs[i * cols + j] = before[i] === after[j]
        ? lcs[(i + 1) * cols + j + 1] + 1
        : Math.max(lcs[(i + 1) * cols + j], lcs[i * cols + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      ops.push({ kind: "ctx", text: before[i] });
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * cols + j] >= lcs[i * cols + j + 1]) {
      ops.push({ kind: "del", text: before[i] });
      i += 1;
    } else {
      ops.push({ kind: "add", text: after[j] });
      j += 1;
    }
  }
  while (i < before.length) {
    ops.push({ kind: "del", text: before[i] });
    i += 1;
  }
  while (j < after.length) {
    ops.push({ kind: "add", text: after[j] });
    j += 1;
  }
}

/** 只需展示改动：去掉公共前后缀，带一行上下文和 @@ 头。 */
function buildUnifiedDiff(oldText: string, newText: string): DiffOp[] {
  const before = oldText.split("\n");
  const after = newText.split("\n");
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > head && afterEnd > head && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  const start = head > 0 ? head - 1 : 0;
  const oldSpan = Math.max(0, (beforeEnd < before.length ? beforeEnd + 1 : beforeEnd) - start);
  const newSpan = Math.max(0, (afterEnd < after.length ? afterEnd + 1 : afterEnd) - start);
  const ops: DiffOp[] = [{ kind: "hunk", text: `@@ -${start + 1},${oldSpan} +${start + 1},${newSpan} @@` }];
  if (head > start) ops.push({ kind: "ctx", text: before[head - 1] });
  diffMiddle(before.slice(head, beforeEnd), after.slice(head, afterEnd), ops);
  if (beforeEnd < before.length) ops.push({ kind: "ctx", text: before[beforeEnd] });
  return ops;
}

function FieldValue({ text, mono }: { text: string; mono?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const foldable = text.length > FIELD_FOLD_CHARS;
  const shown = foldable && !expanded ? `${text.slice(0, FIELD_FOLD_CHARS)}…` : text;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div
        className={cn(
          "min-w-0 text-body break-all whitespace-pre-wrap text-foreground",
          mono && "font-mono leading-relaxed",
        )}
      >
        {shown}
      </div>
      {foldable && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="min-h-7 self-start rounded-md border border-warning/50 px-2 text-caption text-warning transition-colors hover:bg-warning/10"
        >
          {expanded ? "收起" : `展开全部（共 ${text.length} 字符）`}
        </button>
      )}
    </div>
  );
}

/** 字段分块：字段名单独一行做标签，值独占一行按内容类型决定是否等宽 */
function FieldBlock({
  label,
  hint,
  text,
  mono,
  icon,
}: {
  label: string;
  hint?: string;
  text: string;
  mono?: boolean;
  icon?: boolean;
}) {
  return (
    <div className="rounded-lg border border-border bg-background px-2.5 py-2">
      <div className="mb-1 flex items-center gap-1 text-caption text-muted-foreground">
        {icon && <Crosshair className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="font-medium">{label}</span>
        {hint && <span className="font-mono text-meta">· {hint}</span>}
      </div>
      <FieldValue text={text} mono={mono} />
    </div>
  );
}

function DiffBlock({ ops }: { ops: DiffOp[] }) {
  return (
    <div className="max-h-80 overflow-auto rounded-lg border border-border bg-background py-1 font-mono text-body leading-relaxed">
      {ops.map((op, index) => (
        <div
          key={index}
          className={cn(
            "flex gap-1.5 px-2",
            op.kind === "hunk" && "select-none bg-muted text-caption text-muted-foreground",
            op.kind === "add" && "bg-success/10",
            op.kind === "del" && "bg-destructive/10",
          )}
        >
          <span
            className={cn(
              "w-2.5 shrink-0 select-none",
              op.kind === "add" && "text-success",
              op.kind === "del" && "text-destructive",
            )}
          >
            {op.kind === "add" ? "+" : op.kind === "del" ? "-" : " "}
          </span>
          <span className="break-all whitespace-pre-wrap">{op.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

function ApprovalCard({ request, sessions }: { request: ApprovalRequest; sessions: SessionInfo[] }) {
  const approve = useApproval((s) => s.approve);
  const reject = useApproval((s) => s.reject);
  const [scope, setScope] = useState<ApprovalScope>("once");

  const options = useMemo(() => approvalScopeOptions(request), [request]);
  const selected = options.find((option) => option.value === scope) ?? options[0];
  const sessionLabel = sessionTitleOf(sessions, request.sessionId);
  const args = useMemo(() => maskedArgs(request.args), [request.args]);
  const entries = Object.entries(args);
  const payload = writePayload(request);
  const previous = previousValue(request.args);
  const diff = useMemo(
    () => (payload && previous != null && previous !== payload.text ? buildUnifiedDiff(previous, payload.text) : null),
    [payload, previous],
  );
  const bytes = useMemo(() => utf8Bytes(JSON.stringify(args)), [args]);
  const oversized = bytes > MAX_DISPLAY_BYTES;
  const contentKey = payload && payload.key !== "参数全文" ? payload.key : null;
  const risk = riskOf(request.risk);
  const riskStyle = RISK_STYLE[risk.tone];
  const target = targetOf(args);
  // 差异已经完整表达改了什么，旧正文不再作为普通参数重复一遍
  const paramEntries = entries.filter(([key]) =>
    key !== contentKey && key !== target?.key && !(diff && OLD_CONTENT_FIELDS.includes(key)));
  const emptyArgs = !target && !paramEntries.length && !payload;

  return (
    <article
      role="alertdialog"
      aria-label="高风险操作确认"
      className={cn(
        "relative overflow-hidden rounded-xl border bg-card shadow-sm",
        riskStyle.frame,
      )}
    >
      {/* 左侧风险引导条：滚过去也能看出这条卡片不是普通确认 */}
      <span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-1", riskStyle.rail)} />
      {/* 风险条：一眼看出这不是普通确认 */}
      <header className={cn("flex items-start gap-2.5 border-b px-3.5 py-2.5", riskStyle.strip)}>
        <span className={cn("mt-0.5 grid size-6 shrink-0 place-items-center rounded-md", riskStyle.icon)}>
          <ShieldAlert className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="text-title font-semibold text-foreground">需要你确认</h3>
            <span className={cn("rounded-md px-1.5 py-0.5 text-caption font-semibold", riskStyle.badge)}>
              {risk.label}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-caption text-muted-foreground">
            <span>工具</span>
            <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-caption text-foreground">
              {request.tool}
            </span>
            {request.sessionId && (
              <span className="rounded border border-border bg-background px-1.5 py-0.5 text-caption text-foreground">
                会话「{sessionLabel}」
              </span>
            )}
            {request.origin && <span className="truncate">· {request.origin}</span>}
          </div>
        </div>
      </header>

      <div className="flex flex-col gap-3 px-3.5 py-3">
        {oversized ? (
          <div className="flex items-start gap-2 rounded-lg border border-warning/50 bg-warning/10 px-2.5 py-2 text-body text-foreground">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <span>
              内容过大，请在文件系统核对（{formatBytes(bytes)}，展示上限 {formatBytes(MAX_DISPLAY_BYTES)}）
            </span>
          </div>
        ) : (
          <>
            {target && (
              <FieldBlock
                label={`影响对象 · ${target.label}`}
                hint={target.key}
                text={formatValue(target.value)}
                mono={isMonoField(target.key, formatValue(target.value))}
                icon
              />
            )}
            {paramEntries.length > 0 && (
              <section className="flex flex-col gap-1.5">
                <h4 className="text-caption font-semibold text-muted-foreground">调用参数</h4>
                {paramEntries.map(([key, value]) => {
                  const text = formatValue(value);
                  return (
                    <FieldBlock
                      key={key}
                      label={key}
                      text={text}
                      mono={SENSITIVE_KEY.test(key) ? false : isMonoField(key, text)}
                    />
                  );
                })}
              </section>
            )}
            {payload && (
              <section className="flex flex-col gap-1.5">
                <h4 className="text-caption font-semibold text-muted-foreground">
                  <span className="font-mono text-meta">{payload.key}</span>
                  <span className="ml-1">{diff ? "写入内容差异" : "写入内容全文"}</span>
                </h4>
                {diff ? <DiffBlock ops={diff} /> : <FieldBlock label="文件内容" text={payload.text} mono />}
              </section>
            )}
            {emptyArgs && <p className="text-caption text-muted-foreground">该工具没有附加参数。</p>}
          </>
        )}

        {request.callId && (
          <div className="text-caption break-all text-muted-foreground">
            {`调用 ID：${request.callId}`}
          </div>
        )}

        {/* 记住范围只剩这一组单选：两个规则相反的旧入口合并掉，不可选的档位就地说明原因 */}
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-caption font-semibold text-muted-foreground">记住范围</legend>
          {options.map((option) => {
            const disabled = Boolean(option.disabledReason);
            const active = selected.value === option.value;
            return (
              <label
                key={option.value}
                className={cn(
                  "flex min-h-8 items-start gap-2 rounded-lg border px-2.5 py-2 transition-colors",
                  active && !disabled
                    ? "border-warning/50 bg-warning/10"
                    : "border-border bg-background",
                  disabled && "cursor-not-allowed border-dashed",
                  !disabled && !active && "cursor-pointer hover:bg-accent",
                )}
              >
                <input
                  type="radio"
                  name={`approval-scope-${request.id}`}
                  value={option.value}
                  checked={active}
                  disabled={disabled}
                  onChange={() => setScope(option.value)}
                  className="mt-0.5 size-3.5 shrink-0 accent-warning"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium text-foreground">{option.label}</span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">
                    {disabled ? option.disabledReason : option.hint}
                  </span>
                </span>
              </label>
            );
          })}
        </fieldset>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void approve(request.id, selected.value)}
            className="min-h-8 rounded-lg bg-warning px-3.5 text-body font-medium text-warning-foreground transition-opacity hover:opacity-90"
          >
            允许（{selected.label}）
          </button>
          <button
            type="button"
            onClick={() => void reject(request.id)}
            className="min-h-8 rounded-lg border border-border bg-background px-3.5 text-body font-medium text-foreground transition-colors hover:bg-accent"
          >
            拒绝
          </button>
          <span className="ml-auto flex items-center gap-1 text-caption text-muted-foreground">
            <Clock className="size-3.5" aria-hidden="true" />
            25 秒内未确认将自动拒绝
          </span>
        </div>
      </div>
    </article>
  );
}

export interface ApprovalPromptViewProps {
  queue: ApprovalRequest[];
  currentSessionId: string | null | undefined;
  sessions: SessionInfo[];
}

/** 纯展示层：分组与折叠不依赖订阅，便于单测直接喂数据 */
export function ApprovalPromptView({ queue, currentSessionId, sessions }: ApprovalPromptViewProps) {
  const { current, others } = splitApprovalQueue(queue, currentSessionId);
  if (!queue.length) return null;

  return (
    <div className="shrink-0 px-6">
      <div className="mx-auto flex max-w-[920px] flex-col gap-2 pb-2">
        {current.map((request) => (
          <ApprovalCard key={request.id} request={request} sessions={sessions} />
        ))}
        {others.length > 0 && (
          <details className="group rounded-xl border border-border bg-card px-3 py-2">
            <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-body text-foreground marker:hidden [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
              {`其他会话 ${others.length} 条待审批`}
              <span className="truncate text-caption text-muted-foreground">
                · 展开查看详情，这些审批只作用于各自会话
              </span>
            </summary>
            <div className="mt-2 flex flex-col gap-2">
              {others.map((request) => (
                <ApprovalCard key={request.id} request={request} sessions={sessions} />
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

/**
 * 高风险工具审批条：浏览器点击/输入、任务控制等操作在执行前必须过这一关。
 * 与权限确认一样做成内联条，不弹全屏 modal。
 */
export function ToolApprovalPrompt() {
  const queue = useApproval((s) => s.queue);
  const currentSessionId = useApp((s) => s.sessionId);
  const sessions = useApp((s) => s.allSessions);
  return <ApprovalPromptView queue={queue} currentSessionId={currentSessionId} sessions={sessions} />;
}
