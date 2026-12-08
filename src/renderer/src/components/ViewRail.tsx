import {
  Activity,
  Bot,
  Database,
  GitBranch,
  MessageSquare,
  Puzzle,
  Settings,
  Sparkles,
  ListTodo,
  Users,
  Workflow,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type MainView = "chat" | "tasks" | "chain" | "workflows" | "memory" | "agents" | "experts" | "skills" | "mcp" | "observability" | "settings";

const ITEMS: Array<{ id: MainView; label: string; icon: typeof MessageSquare }> = [
  { id: "chat", label: "会话", icon: MessageSquare },
  { id: "tasks", label: "任务", icon: ListTodo },
  { id: "chain", label: "链路", icon: Workflow },
  { id: "workflows", label: "工作流", icon: GitBranch },
  { id: "memory", label: "记忆", icon: Database },
  { id: "agents", label: "子 Agent", icon: Bot },
  { id: "experts", label: "专家", icon: Users },
  { id: "skills", label: "技能", icon: Sparkles },
  { id: "mcp", label: "MCP", icon: Puzzle },
  { id: "observability", label: "可观测性", icon: Activity },
  { id: "settings", label: "设置与数据", icon: Settings },
];

/** 主视图导航栏：贴在侧栏左侧的窄图标条，窗口标题栏不掺内容导航 */
export function ViewRail({
  view,
  onChange,
}: {
  view: MainView;
  onChange: (v: MainView) => void;
}) {
  return (
    <nav
      aria-label="主导航"
      className="flex w-[46px] shrink-0 flex-col items-center gap-1 border-r border-sidebar-border bg-sidebar py-2"
    >
      {ITEMS.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          onClick={() => onChange(id)}
          title={label}
          aria-label={label}
          className={cn(
            "flex size-9 items-center justify-center rounded-lg transition-colors",
            view === id
              ? "bg-sidebar-accent text-brand"
              : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
          )}
        >
          <Icon className="size-[18px]" />
        </button>
      ))}
    </nav>
  );
}
