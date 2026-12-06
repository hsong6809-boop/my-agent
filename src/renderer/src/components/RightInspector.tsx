import { useEffect, useState } from "react";
import { Files, Globe, ListChecks, PanelRightClose, Users } from "lucide-react";
import { useApp } from "@/store/app-store";
import { useInspector, type InspectorTab } from "@/store/inspector";
import { pushEscapeHandler } from "@/lib/escape-stack";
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

/** 窄于此宽度右栏改 overlay：盖住主区一角，也不再把正文挤成一列字 */
const OVERLAY_MAX_WIDTH = 1080;
/** 停靠宽度跟着窗口走，但不再写死 innerWidth 减去左右栏，避免和侧栏改动互相绑死 */
const DOCKED_WIDTH = "clamp(280px, 24vw, 400px)";

function useOverlayLayout() {
  const [overlay, setOverlay] = useState(() => window.innerWidth < OVERLAY_MAX_WIDTH);
  useEffect(() => {
    const update = () => setOverlay(window.innerWidth < OVERLAY_MAX_WIDTH);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return overlay;
}

/** 右侧检查器外壳：标签切换 + 收起，具体内容由各面板负责 */
export function RightInspector() {
  const open = useInspector((s) => s.open);
  const tab = useInspector((s) => s.tab);
  const setTab = useInspector((s) => s.setTab);
  const setOpen = useInspector((s) => s.setOpen);
  const overlay = useOverlayLayout();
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

  // overlay 态有阴影覆盖主区，属于浮层：Esc 先收起它，不落到「中断任务」
  useEffect(() => {
    if (!open || !overlay) return;
    return pushEscapeHandler(() => {
      setOpen(false);
      return true;
    });
  }, [open, overlay, setOpen]);

  return (
    <aside
      aria-label="右侧面板"
      aria-hidden={!open}
      inert={!open}
      data-layout={overlay ? "overlay" : "docked"}
      // 停靠态收起后不留占位；overlay 态由绝对定位定宽。宽度变化不做过渡，开合只走 opacity + translate
      style={overlay ? undefined : { width: open ? DOCKED_WIDTH : 0 }}
      className={cn(
        "flex h-full min-w-0 shrink-0 flex-col overflow-hidden border-l border-border bg-card/60",
        "transition-[opacity,transform] duration-200 motion-reduce:transition-none",
        overlay ? "absolute inset-y-0 right-0 z-[var(--z-overlay,50)] w-[min(22rem,88vw)] shadow-2xl" : "relative",
        open ? "translate-x-0 opacity-100" : "pointer-events-none translate-x-full opacity-0",
      )}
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
              "flex items-center gap-1 rounded-md px-2 py-1 text-caption transition-colors",
              tab === id
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <Icon className="size-3.5" />
            {label}
            {id === "subagents" && busySubagents > 0 && (
              <span className="ml-0.5 rounded-full bg-info/15 px-1 text-meta tabular-nums text-info dark:text-info">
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
    </aside>
  );
}
