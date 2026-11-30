import { ShieldAlert } from "lucide-react";
import { canRememberApproval, useApproval } from "@/store/approval";

function summarizeArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args ?? {});
  if (!entries.length) return "";
  const text = entries
    .map(([key, value]) => `${key}=${/(?:password|passwd|token|secret|credential)/i.test(key) ? "[已脱敏]" : typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("  ");
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/**
 * 高风险工具审批条：浏览器点击/输入、任务控制等操作在执行前必须过这一关。
 * 与权限确认一样做成内联条，不弹全屏 modal。
 */
export function ToolApprovalPrompt() {
  const queue = useApproval((s) => s.queue);
  const approve = useApproval((s) => s.approve);
  const reject = useApproval((s) => s.reject);

  if (!queue.length) return null;

  return (
    <div className="shrink-0 px-6">
      <div className="mx-auto flex max-w-[920px] flex-col gap-2 pb-2">
        {queue.map((request) => {
          const summary = summarizeArgs(request.args);
          const rememberEnabled = canRememberApproval(request);
          return (
            <div
              key={request.id}
              role="alertdialog"
              aria-label="高风险操作确认"
              className="rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/10"
            >
              <div className="mb-1 flex items-center gap-1.5 text-[12.5px] font-medium text-amber-900 dark:text-amber-200">
                <ShieldAlert className="size-3.5 shrink-0" />
                需要你确认：<span className="font-mono">{request.tool}</span>
                {request.origin && (
                  <span className="truncate font-normal opacity-70">· {request.origin}</span>
                )}
              </div>
              {summary && (
                <div className="mb-2 break-words font-mono text-[12px] text-amber-800/80 dark:text-amber-200/70">
                  {summary}
                </div>
              )}
              {request.callId && (
                <div className="mb-1 break-all font-mono text-[11px] text-amber-800/70 dark:text-amber-200/60">
                  调用 ID：{request.callId}
                </div>
              )}
              <div className="mb-2 text-[11px] text-amber-800/70 dark:text-amber-200/60">
                {rememberEnabled
                  ? `授权范围：${request.tool} @ ${request.origin}，参数完全匹配；本次仅限调用 ${request.callId}`
                  : "授权范围：仅本次调用，不记住站点"}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => void approve(request.id, false)}
                  className="rounded-lg bg-amber-600 px-2.5 py-1 text-[12.5px] text-white transition-opacity hover:opacity-90 dark:bg-amber-500"
                >
                  允许这一次
                </button>
                <button
                  onClick={() => void approve(request.id, true)}
                  disabled={!rememberEnabled}
                  title={rememberEnabled ? "仅本会话内对相同站点、相同浏览器工具和完全相同参数生效" : "只有带完整调用身份的浏览器写工具才能记住授权范围"}
                  className="rounded-lg border border-amber-400 px-2.5 py-1 text-[12.5px] text-amber-900 transition-colors hover:bg-amber-100 disabled:opacity-40 dark:border-amber-500/50 dark:text-amber-200 dark:hover:bg-amber-500/20"
                >
                  记住此工具与参数范围
                </button>
                <button
                  onClick={() => void reject(request.id)}
                  className="rounded-lg border border-border px-2.5 py-1 text-[12.5px] transition-colors hover:bg-accent"
                >
                  拒绝
                </button>
                <span className="ml-auto text-[11px] text-amber-800/70 dark:text-amber-200/60">
                  25 秒内未确认将自动拒绝
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
