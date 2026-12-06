import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";

/** 主区底部状态条：引擎连接、分支、会话 */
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
    <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-muted/30 px-3 text-caption text-muted-foreground">
      {/* 全站唯一的常驻引擎连接指示；标题栏与右栏的点是重复信息，已删除 */}
      <span className="flex items-center gap-1.5">
        <span
          className={cn("size-1.5 rounded-full", connected ? "bg-success" : "bg-muted-2")}
        />
        {connected ? "引擎已连接" : "引擎未连接"}
      </span>

      {branch && (
        <span className="flex items-center gap-1">
          <GitBranch className="size-3" />
          {branch}
        </span>
      )}

      <span className="ml-auto flex min-w-0 items-center gap-1">
        <span className="truncate font-mono">
          {sessionId ? `会话 / ${sessionId.slice(0, 12)}` : "未选择会话"}
        </span>
      </span>
    </footer>
  );
}
