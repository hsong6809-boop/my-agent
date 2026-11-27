import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";

function baseName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** 主区底部状态条：引擎连接、分支、项目归属 */
export function StatusBar() {
  const connected = useApp((s) => s.engine.connected);
  const projectDir = useApp((s) => s.projectDir);
  const sessionId = useApp((s) => s.sessionId);
  const [branch, setBranch] = useState("");

  // 分支跟着项目走，切项目要重新问一次
  useEffect(() => {
    let alive = true;
    void window.agent
      .get<{ branch?: string }>("/vcs")
      .then((r) => {
        if (alive && r.ok) setBranch(r.data?.branch ?? "");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectDir]);

  return (
    <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-muted/30 px-3 text-[11px] text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <span
          className={cn(
            "size-1.5 rounded-full",
            connected ? "bg-emerald-500" : "bg-muted-foreground/40",
          )}
        />
        {connected ? "sidecar connected" : "sidecar 未连接"}
      </span>

      {branch && (
        <span className="flex items-center gap-1">
          <GitBranch className="size-3" />
          {branch}
        </span>
      )}

      <span className="hidden sm:inline">UTF-8</span>
      <span className="hidden md:inline">TypeScript / React</span>

      <span className="ml-auto flex min-w-0 items-center gap-1">
        <span className="truncate font-mono">
          {sessionId ? `session / ${sessionId.slice(0, 12)}` : "no session"}
        </span>
        <span className="opacity-40">·</span>
        <span className="truncate">{baseName(projectDir)}</span>
      </span>
    </footer>
  );
}
