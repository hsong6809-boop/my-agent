import { useApp } from "@/store/app-store";
import type { PermissionRequest } from "@/lib/types";

/** 权限确认做成消息流里的内联条，不用全屏 modal——一轮里可能连问好几次 */
export function PermissionPrompts() {
  const permissions = useApp((s) => s.engine.permissions);
  const reply = useApp((s) => s.replyPermission);
  const list = Object.values(permissions) as PermissionRequest[];
  if (!list.length) return null;

  return (
    <div className="shrink-0 px-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-2 pb-2">
        {list.map((req) => (
          <div
            key={req.id}
            className="rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/10"
          >
            <div className="mb-1 text-[12.5px] font-medium text-amber-900 dark:text-amber-200">
              等待授权：<span className="font-mono">{req.permission}</span>
            </div>
            {req.patterns?.length > 0 && (
              <div className="mb-2 space-y-0.5">
                {req.patterns.slice(0, 4).map((line, i) => (
                  <div
                    key={i}
                    className="truncate font-mono text-[12px] text-amber-800/80 dark:text-amber-200/70"
                  >
                    {line}
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => void reply(req.id, "once")}
                className="rounded-lg bg-amber-600 px-2.5 py-1 text-[12.5px] text-white transition-opacity hover:opacity-90 dark:bg-amber-500"
              >
                允许一次
              </button>
              <button
                onClick={() => void reply(req.id, "always")}
                title={
                  req.always?.length ? `之后放行：${req.always.join("  ")}` : undefined
                }
                className="rounded-lg border border-amber-400 px-2.5 py-1 text-[12.5px] text-amber-900 transition-colors hover:bg-amber-100 dark:border-amber-500/50 dark:text-amber-200 dark:hover:bg-amber-500/20"
              >
                总是允许
              </button>
              <button
                onClick={() => void reply(req.id, "reject")}
                className="rounded-lg border border-border px-2.5 py-1 text-[12.5px] transition-colors hover:bg-accent"
              >
                拒绝
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
