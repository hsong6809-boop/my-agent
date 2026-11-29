import { useEffect, useRef, useState } from "react";
import { useApp, type ThemeMode } from "@/store/app-store";
import { Sidebar } from "@/components/Sidebar";
import { TabBar } from "@/components/TabBar";
import { MessageList, type MessageListHandle } from "@/components/Messages";
import { Composer } from "@/components/Composer";
import { PermissionPrompts } from "@/components/PermissionPrompts";
import { RightInspector } from "@/components/RightInspector";
import { StatusBar } from "@/components/StatusBar";
import { CommandPalette } from "@/components/CommandPalette";
import { ProjectSwitcher } from "@/components/ProjectSwitcher";
import { EngineStatus } from "@/components/EngineStatus";
import { SkillsPage } from "@/components/SkillsPage";
import { McpPage } from "@/components/McpPage";
import { TasksPage } from "@/components/TasksPage";
import { MemoryPage } from "@/components/MemoryPage";
import { AgentsPage } from "@/components/AgentsPage";
import { ObservabilityPage } from "@/components/ObservabilityPage";
import { SettingsPage } from "@/components/SettingsPage";
import { ViewRail, type MainView } from "@/components/ViewRail";
import { ChainModePage } from "@/components/chain/ChainModePage";
import { ChainSidebar } from "@/components/chain/ChainSidebar";
import { cn } from "@/lib/utils";
import { registerMessageScroller } from "@/lib/message-scroll";
import { Monitor, Moon, Sun, MoreHorizontal, Activity, FolderOpen, Keyboard, MessageSquare, Workflow } from "lucide-react";
import type { Message } from "@/lib/types";

// selector 里绝不能现造数组：zustand 用 Object.is 比较，
// 每次返回新引用会触发无限重渲染（React #185）
const EMPTY_MESSAGES: Message[] = [];

const THEME_NEXT: Record<ThemeMode, ThemeMode> = {
  light: "dark",
  dark: "system",
  system: "light",
};
const THEME_ICON: Record<ThemeMode, typeof Sun> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

export default function App() {
  const boot = useApp((s) => s.boot);
  const booted = useApp((s) => s.booted);
  const bootError = useApp((s) => s.bootError);
  const notice = useApp((s) => s.notice);
  const projectDir = useApp((s) => s.projectDir);
  const connected = useApp((s) => s.engine.connected);
  const messages = useApp((s) =>
    s.sessionId ? (s.engine.messages[s.sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const busy = useApp((s) => (s.sessionId ? s.engine.status[s.sessionId] === "busy" : false));
  const sessionError = useApp((s) =>
    s.sessionId ? s.engine.errors[s.sessionId] : undefined,
  );
  const clearError = useApp((s) => s.clearError);
  const theme = useApp((s) => s.theme);
  const ThemeIcon = THEME_ICON[theme];
  const setTheme = useApp((s) => s.setTheme);
  const pickAndSwitchProject = useApp((s) => s.pickAndSwitchProject);
  const mode = useApp((s) => s.mode);
  const setMode = useApp((s) => s.setMode);

  const [statusOpen, setStatusOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [view, setView] = useState<MainView>("chat");
  const listRef = useRef<MessageListHandle>(null);

  useEffect(() => {
    void boot();
  }, [boot]);

  // ⌘/Ctrl+P 切换项目，和常见 IDE 的手感一致
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        void pickAndSwitchProject();
      }
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pickAndSwitchProject]);

  // 虚拟滚动下目标行可能还没渲染，命令面板通过中转站请求定位
  useEffect(() => {
    registerMessageScroller((id) => listRef.current?.scrollToMessage(id) ?? false);
    return () => registerMessageScroller(null);
  }, []);

  // 主题：亮色是默认，暗色靠 html 上的 .dark 类切换
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && mq.matches);
      document.documentElement.classList.toggle("dark", dark);
      void window.agent.setTheme(dark).catch(() => {});
    };
    apply();
    if (theme !== "system") return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* 右侧留出 titleBarOverlay 窗口按钮的位置，否则会被系统按钮压住 */}
      <header className="relative flex h-[44px] shrink-0 items-center gap-3 border-b border-border pr-[140px] pl-3">
        <span className="shrink-0 text-[13.5px] font-semibold tracking-tight">lian code</span>
        <div className="flex shrink-0 items-center rounded-lg border border-border bg-muted/40 p-0.5" role="group" aria-label="产品模式">
          <button
            onClick={() => setMode("agent")}
            aria-pressed={mode === "agent"}
            className={cn(
              "flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition-colors",
              mode === "agent" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <MessageSquare className="size-3" />
            Agent
          </button>
          <button
            onClick={() => setMode("chain")}
            aria-pressed={mode === "chain"}
            className={cn(
              "flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition-colors",
              mode === "chain" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Workflow className="size-3" />
            链路
          </button>
        </div>
        <span className="truncate font-mono text-[11.5px] text-muted-foreground">
          {projectDir}
        </span>
        <div className="flex-1" />
        <button
          onClick={() => setTheme(THEME_NEXT[theme])}
          title={`主题：${theme}（点击切换）`}
          className="shrink-0 rounded-md border border-border px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent"
        >
          <ThemeIcon className="size-3.5" />
        </button>
        <span
          title={connected ? "事件流已连接" : "事件流未连接"}
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            connected ? "bg-emerald-500" : "bg-muted-foreground/40",
          )}
        />
        <div className="relative shrink-0">
          <button
            onClick={() => setMoreOpen((v) => !v)}
            title="更多操作"
            className="flex items-center gap-1 rounded-md border border-border px-1.5 py-1 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent"
          >
            <MoreHorizontal className="size-3.5" />
            更多
          </button>
          {moreOpen && (
            <>
              <div
                className="fixed inset-0 z-30"
                onClick={() => setMoreOpen(false)}
              />
              <div className="absolute top-full right-0 z-40 mt-1 w-56 rounded-lg border border-border bg-popover p-1 shadow-xl">
                <button
                  onClick={() => {
                    setMoreOpen(false);
                    window.dispatchEvent(
                      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
                    );
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-accent"
                >
                  <Keyboard className="size-3.5 text-muted-foreground" />
                  <span className="flex-1">命令面板</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground">Ctrl+K</span>
                </button>
                <button
                  onClick={() => {
                    setMoreOpen(false);
                    setStatusOpen(true);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-accent"
                >
                  <Activity className="size-3.5 text-muted-foreground" />
                  引擎状态
                </button>
                <button
                  onClick={() => {
                    setMoreOpen(false);
                    void pickAndSwitchProject();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-accent"
                >
                  <FolderOpen className="size-3.5 text-muted-foreground" />
                  <span className="flex-1">切换项目</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground">⌘P</span>
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {mode === "agent" ? (
          <>
            <ViewRail view={view} onChange={setView} />
            <Sidebar />
          </>
        ) : (
          <ChainSidebar />
        )}

        <main className="flex min-w-0 flex-1 flex-col border-r border-border">
          {!booted ? (
            <div className="flex flex-1 items-center justify-center text-[13.5px] text-muted-foreground">
              正在连接引擎…
            </div>
          ) : (
            <>
              {bootError && (
                <div className="border-b border-destructive/20 bg-destructive/5 px-6 py-1.5 text-[12.5px] text-destructive">
                  {bootError}
                </div>
              )}
              {notice && (
                <div className="border-b border-amber-300/60 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-6 py-1.5 text-[12.5px] text-amber-900 dark:text-amber-200">
                  {notice}
                </div>
              )}
              {sessionError && mode === "agent" && (
                <div className="flex items-start gap-2 border-b border-destructive/20 bg-destructive/5 px-6 py-1.5 text-[12.5px] text-destructive">
                  <span className="min-w-0 flex-1 break-words">{sessionError}</span>
                  <button
                    onClick={clearError}
                    className="shrink-0 rounded px-1 text-[11.5px] opacity-70 transition-opacity hover:opacity-100"
                  >
                    关闭
                  </button>
                </div>
              )}
              {mode === "chain" ? (
                <ChainModePage />
              ) : view === "chat" ? (
                <>
                  <TabBar />
                  <MessageList ref={listRef} messages={messages} busy={busy} />
                  <PermissionPrompts />
                  <Composer />
                </>
              ) : view === "tasks" ? (
                <TasksPage />
              ) : view === "memory" ? (
                <MemoryPage />
              ) : view === "agents" ? (
                <AgentsPage />
              ) : view === "skills" ? (
                <SkillsPage />
              ) : view === "mcp" ? (
                <McpPage />
              ) : view === "observability" ? (
                <ObservabilityPage />
              ) : (
                <SettingsPage />
              )}
              <StatusBar />
            </>
          )}
        </main>

        {mode === "agent" && <RightInspector />}
      </div>

      <CommandPalette />
      <ProjectSwitcher />
      {statusOpen && <EngineStatus onClose={() => setStatusOpen(false)} />}
    </div>
  );
}
