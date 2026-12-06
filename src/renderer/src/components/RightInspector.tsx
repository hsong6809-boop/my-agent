import { useEffect, useState } from "react";
import { Files, Globe, ListChecks, PanelRightClose, Users } from "lucide-react";
import { useApp } from "@/store/app-store";
import { useInspector, type InspectorTab } from "@/store/inspector";
import { cn } from "@/lib/utils";
import { TasksPanel } from "@/components/inspector/TasksPanel";
import { SubagentsPanel } from "@/components/inspector/SubagentsPanel";
import { FilesPanel } from "@/components/inspector/FilesPanel";
import { BrowserPanel } from "@/components/inspector/BrowserPanel";

const TABS: Array<{ id: InspectorTab; label: string; icon: typeof Files }> = [
  { id: "tasks", label: "任务", icon: ListChecks },
  { id: "subagents", label: "子代理", icon: Users },
  { id: "files", label: "文件", icon: Files },
  { id: "browser", label: "浏览器", icon: Globe },
];

/** 右侧检查器外壳：标签切换 + 收起，具体内容由各面板负责 */
export function RightInspector() {
  const open = useInspector((s) => s.open);
  const tab = useInspector((s) => s.tab);
  const setTab = useInspector((s) => s.setTab);
  const setOpen = useInspector((s) => s.setOpen);
  const connected = useApp((s) => s.engine.connected);
  // 有子代理在跑时在标签上点一下，别让人全靠打开面板才发现
  const busySubagents = useApp((s) => {
    const id = s.sessionId;
    if (!id) return 0;
    let count = 0;
    for (const info of Object.values(s.engine.sessions)) {
      if (info.parentID === id && s.engine.status[info.id] === "busy") count += 1;
    }
    return count;
  });
  const [panelWidth, setPanelWidth] = useState(300);

  useEffect(() => {
    if (!open) return;
    const update = () => {
      const available = window.innerWidth - 318 - 420;
      setPanelWidth(Math.max(260, Math.min(440, available)));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);

  return (
    <aside
      aria-label="右侧面板"
      aria-hidden={!open}
      style={{ width: open ? panelWidth : 0 }}
      className="relative flex h-full min-w-0 shrink-0 flex-col overflow-hidden border-border bg-card/60 transition-[width,border-width] duration-200"
    >
      <div
        style={{ width: panelWidth }}
        className={cn("flex h-full flex-col border-l border-border", !open && "invisible")}
      >
        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border/70 px-2">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              title={label}
              aria-label={`${label}面板`}
              aria-pressed={tab === id}
              className={cn(
                "flex items-center gap-1 rounded-md px-2 py-1 text-[12px] transition-colors",
                tab === id
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              <Icon className="size-3.5" />
              {label}
              {id === "subagents" && busySubagents > 0 && (
                <span className="ml-0.5 rounded-full bg-blue-500/15 px-1 text-[10px] tabular-nums text-blue-700 dark:text-blue-300">
                  {busySubagents}
                </span>
              )}
            </button>
          ))}
          <button
            onClick={() => setOpen(false)}
            title="收起右侧栏"
            aria-label="收起面板"
            className="ml-auto rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PanelRightClose className="size-3.5" />
          </button>
        </div>

        {tab === "tasks" ? (
          <TasksPanel />
        ) : tab === "subagents" ? (
          <SubagentsPanel />
        ) : tab === "files" ? (
          <FilesPanel />
        ) : (
          <BrowserPanel />
        )}

        <footer className="flex items-center gap-1.5 border-t border-border/70 px-4 py-2 text-[11px] text-muted-foreground">
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              connected ? "bg-emerald-500" : "bg-muted-foreground/40",
            )}
          />
          <span className="shrink-0">sidecar {connected ? "已连接" : "未连接"}</span>
        </footer>
      </div>
    </aside>
  );
}
