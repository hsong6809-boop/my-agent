import { useMemo, useState } from "react";
import { ChevronRight, ShieldAlert } from "lucide-react";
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

type DiffOp = { kind: "hunk" | "ctx" | "add" | "del"; text: string };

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

function FieldValue({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  if (text.length <= FIELD_FOLD_CHARS) return <span className="whitespace-pre-wrap break-all">{text}</span>;
  return (
    <div className="flex flex-col gap-1">
      <span className="whitespace-pre-wrap break-all">
        {expanded ? text : `${text.slice(0, FIELD_FOLD_CHARS)}…`}
      </span>
      <button
        onClick={() => setExpanded((value) => !value)}
        className="self-start rounded border border-warning/60 px-1.5 py-0.5 text-caption text-warning hover:bg-warning/10"
      >
        {expanded ? "收起" : `展开全部（共 ${text.length} 字符）`}
      </button>
    </div>
  );
}

function DiffBlock({ ops }: { ops: DiffOp[] }) {
  return (
    <div className="max-h-[320px] overflow-auto rounded-md border border-warning/50 bg-background font-mono text-caption leading-[1.55]">
      {ops.map((op, index) => (
        <div
          key={index}
          className={cn(
            "flex gap-1 px-2",
            op.kind === "hunk" && "select-none bg-muted/60 text-meta text-muted-foreground",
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
          <span className="whitespace-pre-wrap break-all">{op.text || " "}</span>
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

  return (
    <div
      role="alertdialog"
      aria-label="高风险操作确认"
      className="rounded-xl border border-warning/60 bg-warning/10 px-3 py-2.5"
    >
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-body font-medium text-warning">
        <ShieldAlert className="size-3.5 shrink-0" />
        需要你确认：<span className="font-mono">{request.tool}</span>
        {request.sessionId && (
          <span className="rounded border border-warning/50 px-1 text-caption font-normal text-foreground">
            会话「{sessionLabel}」
          </span>
        )}
        {request.origin && <span className="truncate font-normal text-muted-foreground">· {request.origin}</span>}
      </div>
      {oversized ? (
        <div className="mb-2 rounded-md border border-warning/60 px-2 py-1 text-caption text-warning">
          内容过大，请在文件系统核对（{formatBytes(bytes)}，展示上限 {formatBytes(MAX_DISPLAY_BYTES)}）
        </div>
      ) : (
        <>
          {entries.filter(([key]) => key !== contentKey).map(([key, value]) => (
            <div key={key} className="mb-1 break-words font-mono text-caption text-foreground">
              <span className="text-muted-foreground">{key}: </span>
              <FieldValue text={formatValue(value)} />
            </div>
          ))}
          {payload && (
            <div className="mb-2">
              <div className="mb-1 text-caption text-muted-foreground">
                {diff ? `写入内容差异（${payload.key}）` : `写入内容全文（${payload.key}）`}
              </div>
              {diff ? <DiffBlock ops={diff} /> : <FieldValue text={payload.text} />}
            </div>
          )}
        </>
      )}
      {request.callId && (
        <div className="mb-1 break-all font-mono text-caption text-muted-foreground">
          调用 ID：{request.callId}
        </div>
      )}

      {/* 记住范围只剩这一组单选：两个规则相反的旧入口合并掉，不可选的档位就地说明原因 */}
      <fieldset className="mb-2 flex flex-col gap-1">
        <legend className="mb-1 text-caption text-foreground">记住范围</legend>
        {options.map((option) => {
          const disabled = Boolean(option.disabledReason);
          const active = selected.value === option.value;
          return (
            <label
              key={option.value}
              className={cn(
                "flex items-start gap-1.5 rounded-md border px-2 py-1 transition-colors",
                active && !disabled ? "border-warning/60 bg-warning/10" : "border-border",
                disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-accent",
              )}
            >
              <input
                type="radio"
                name={`approval-scope-${request.id}`}
                value={option.value}
                checked={active}
                disabled={disabled}
                onChange={() => setScope(option.value)}
                className="mt-0.5 size-3 shrink-0 accent-warning"
              />
              <span className="min-w-0">
                <span className="block text-caption text-foreground">{option.label}</span>
                <span className="block text-caption text-muted-foreground">
                  {disabled ? option.disabledReason : option.hint}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>

      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => void approve(request.id, selected.value)}
          className="rounded-lg bg-warning px-2.5 py-1 text-body text-warning-foreground transition-opacity hover:opacity-90"
        >
          允许（{selected.label}）
        </button>
        <button
          onClick={() => void reject(request.id)}
          className="rounded-lg border border-border px-2.5 py-1 text-body transition-colors hover:bg-accent"
        >
          拒绝
        </button>
        <span className="ml-auto text-caption text-muted-foreground">
          25 秒内未确认将自动拒绝
        </span>
      </div>
    </div>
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
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-body text-muted-foreground marker:hidden [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
              其他会话 {others.length} 条待审批
              <span className="truncate text-caption text-muted-2">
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
