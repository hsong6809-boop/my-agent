import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp, type PendingAttachment, type ThemeMode } from "@/store/app-store";
import { lastEngineEventAt } from "@/store/app-store";
import { deriveActivity } from "@/lib/activity";
import { useInspector } from "@/store/inspector";
import { Sidebar } from "@/components/Sidebar";
const MessageList = lazy(() => import("@/components/Messages").then((module) => ({ default: module.MessageList })));
type MessageListHandle = import("@/components/Messages").MessageListHandle;
import { Composer } from "@/components/Composer";
import { PermissionPrompts } from "@/components/PermissionPrompts";
import { ToolApprovalPrompt } from "@/components/ToolApprovalPrompt";
import { RightInspector } from "@/components/RightInspector";
import { StatusBar } from "@/components/StatusBar";
import { StartupPanel } from "@/components/StartupPanel";
import { CommandPalette } from "@/components/CommandPalette";
import { Notice, noticeTone } from "@/components/Notice";
import { ProjectSwitcher } from "@/components/ProjectSwitcher";
import { EngineStatus } from "@/components/EngineStatus";
const SkillsPage = lazy(() => import("@/components/SkillsPage").then((module) => ({ default: module.SkillsPage })));
const McpPage = lazy(() => import("@/components/McpPage").then((module) => ({ default: module.McpPage })));
const TasksPage = lazy(() => import("@/components/TasksPage").then((module) => ({ default: module.TasksPage })));
const WorkflowsPage = lazy(() => import("@/components/WorkflowsPage").then((module) => ({ default: module.WorkflowsPage })));
const ChainPage = lazy(() => import("@/components/ChainPage").then((module) => ({ default: module.ChainPage })));
const ObservabilityPage = lazy(() => import("@/components/ObservabilityPage").then((module) => ({ default: module.ObservabilityPage })));
const MemoryPage = lazy(() => import("@/components/MemoryPage").then((module) => ({ default: module.MemoryPage })));
const AgentsPage = lazy(() => import("@/components/AgentsPage").then((module) => ({ default: module.AgentsPage })));
const ExpertsPage = lazy(() => import("@/components/ExpertsPage").then((module) => ({ default: module.ExpertsPage })));
const SettingsPage = lazy(() => import("@/components/SettingsPage").then((module) => ({ default: module.SettingsPage })));
import { ViewRail, type MainView } from "@/components/ViewRail";
import { cn } from "@/lib/utils";
import { registerMessageScroller } from "@/lib/message-scroll";
import { setEscapeFallback } from "@/lib/escape-stack";
import { Monitor, Moon, Sun, FolderOpen, AlertCircle, RotateCcw, Square, Bell, X, PanelRightClose, PanelRightOpen } from "lucide-react";
import type { Message } from "@/lib/types";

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

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const value = error as { data?: { message?: string }; message?: string; name?: string };
    return value.data?.message ?? value.message ?? value.name ?? "操作失败";
  }
  return "操作失败";
}

function lastUserRequest(messages: Message[]): { text: string; attachments?: PendingAttachment[] } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.info.role !== "user") continue;
    const text = message.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text?: string }).text ?? "")
      .join("")
      .trim();
    const attachments = message.parts
      .filter((part) => part.type === "file")
      .map((part) => {
        const file = part as { filename?: string; mime?: string; url?: string };
        return {
          name: file.filename ?? "附件",
          mime: file.mime ?? "application/octet-stream",
          url: file.url ?? "",
          size: 0,
        };
      })
      .filter((file) => file.url);
    if (text || attachments.length) return { text, attachments };
  }
  return null;
}

export default function App() {
  const boot = useApp((s) => s.boot);
  const booted = useApp((s) => s.booted);
  const bootError = useApp((s) => s.bootError);
  const notice = useApp((s) => s.notice);
  const projectDir = useApp((s) => s.projectDir);
  const projectId = useApp((s) => s.projectId);
  const projects = useApp((s) => s.projects);
  const allSessions = useApp((s) => s.allSessions);
  const connected = useApp((s) => s.engine.connected);
  const sessionId = useApp((s) => s.sessionId);
  const messages = useApp((s) =>
    s.sessionId ? (s.engine.messages[s.sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const busy = useApp((s) => (s.sessionId ? s.engine.status[s.sessionId] === "busy" : false));
  const sending = useApp((s) => s.sending);
  const stoppingAt = useApp((s) => (s.sessionId ? s.stopping[s.sessionId] : undefined));
  const approvalSince = useApp((s) => {
    const id = s.sessionId;
    if (!id) return 0;
    let since = 0;
    for (const request of Object.values(s.engine.permissions)) {
      if (request.sessionID === id) since = Math.max(since, request.receivedAt ?? 0);
    }
    return since;
  });
  // 运行状态细化到「在思考 / 在输出 / 在生成参数 / 在执行工具 / 等审批」，不再是笼统的思考中
  const activity = useMemo(
    () =>
      deriveActivity({
        messages,
        busy: busy || sending,
        stoppingAt,
        approvalSince,
        lastEventAt: sessionId ? lastEngineEventAt[sessionId] : undefined,
      }),
    [messages, busy, sending, stoppingAt, approvalSince, sessionId],
  );
  const sessionError = useApp((s) =>
    s.sessionId ? s.engine.errors[s.sessionId] : undefined,
  );
  const clearError = useApp((s) => s.clearError);
  const abort = useApp((s) => s.abort);
  const send = useApp((s) => s.send);
  const model = useApp((s) => s.model);
  const resync = useApp((s) => s.resync);
  const theme = useApp((s) => s.theme);
  const ThemeIcon = THEME_ICON[theme];
  const setTheme = useApp((s) => s.setTheme);
  const pickAndSwitchProject = useApp((s) => s.pickAndSwitchProject);

  const [statusOpen, setStatusOpen] = useState(false);
  const [view, setView] = useState<MainView>(() => {
    const requested = new URLSearchParams(window.location.search).get("view");
    return requested && ["chat", "tasks", "chain", "workflows", "memory", "agents", "experts", "skills", "mcp", "observability", "settings"].includes(requested)
      ? requested as MainView
      : "chat";
  });
  const setInspectorOpen = useInspector((s) => s.setOpen);
  const rightInspectorOpen = useInspector((s) => s.open);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const [switchNotice, setSwitchNotice] = useState<{ title: string; detail: string } | null>(null);
  const lastLoadedProject = useRef<string | null | undefined>(undefined);
  const listRef = useRef<MessageListHandle>(null);

  useEffect(() => {
    void boot();
  }, [boot]);

  // 项目加载完给一条能看清的横幅：主行说切到哪儿，次行补路径和会话数
  useEffect(() => {
    if (!booted) return;
    const previous = lastLoadedProject.current;
    if (previous === projectId) return;
    lastLoadedProject.current = projectId;
    // 首屏加载不是「切换」，失败时也别冒充成功
    if (previous === undefined || !projectId || bootError) return;
    const name = projects.find((project) => project.id === projectId)?.name ?? projectId;
    const detail = [projectDir, allSessions.length ? `${allSessions.length} 个会话` : null]
      .filter(Boolean)
      .join(" · ");
    setSwitchNotice({ title: `已切换到 ${name}`, detail });
  }, [booted, bootError, projectId, projects, projectDir, allSessions.length]);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 1180px)");
    const sync = () => setInspectorOpen(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [setInspectorOpen]);

  useEffect(() => {
    setActionError(null);
  }, [sessionId]);

  const handleAbort = useCallback(async () => {
    if (actionPending) return;
    setActionPending(true);
    setActionError(null);
    try {
      await abort();
      // 停止过程由消息区的状态行反馈，不再往顶部塞一条常驻提示
    } catch (error) {
      setActionError(`终止失败：${errorText(error)}`);
    } finally {
      setActionPending(false);
    }
  }, [abort, actionPending]);

  // Esc 只作为最低优先级：命令面板 / 补全菜单等浮层先消费，全都没消费才中断任务
  const escapeFallbackRef = useRef<() => void>(() => {});
  useEffect(() => {
    escapeFallbackRef.current = () => {
      if ((busy || sending) && !stoppingAt) void handleAbort();
    };
  }, [busy, sending, stoppingAt, handleAbort]);

  useEffect(() => {
    // 只注册一次并始终转发到最新闭包，避免 busy 变化时把 fallback 摘掉留下空窗
    setEscapeFallback(() => escapeFallbackRef.current());
    return () => setEscapeFallback(null);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "p") {
        event.preventDefault();
        void pickAndSwitchProject();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pickAndSwitchProject]);

  useEffect(() => {
    registerMessageScroller((id) => listRef.current?.scrollToMessage(id) ?? false);
    return () => registerMessageScroller(null);
  }, []);

  // 主进程拦下的外链（target=_blank、脚本跳转）也走内置浏览器
  useEffect(() => {
    const openBrowser = useInspector.getState().openBrowser;
    // preload 与界面版本错配时不要让整页崩掉
    return window.agent.onBrowserOpen?.((url) => {
      if (/^https?:/i.test(url)) openBrowser(url);
    });
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && media.matches);
      document.documentElement.classList.toggle("dark", dark);
      void window.agent.setTheme(dark).catch(() => {});
    };
    apply();
    if (theme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);

  const handleRetry = async () => {
    if (!model || actionPending || busy) return;
    const state = useApp.getState();
    // 只从当前会话取上一条：跨会话重发会把别的对话内容发到这里
    const request = lastUserRequest(state.engine.messages[sessionId ?? ""] ?? [])
      ?? (sessionId ? state.lastRequests[sessionId] : undefined);
    setActionPending(true);
    setActionError(null);
    try {
      if (connected) await resync();
      clearError();
      if (request) await send(request.text, request.attachments);
      else setActionError("没有可重试的用户消息，请先在输入框重新发送。");
    } catch (error) {
      setActionError(`重试失败：${errorText(error)}`);
    } finally {
      setActionPending(false);
    }
  };

  const actionableError = Boolean(sessionError || bootError || actionError);
  const saveReminder = useCallback(() => {
    const key = `lian.reminder.${projectId ?? "none"}.${sessionId ?? "none"}`;
    let reminders: Array<{ message: string; createdAt: number }> = [];
    try {
      reminders = JSON.parse(localStorage.getItem(key) ?? "[]") as Array<{ message: string; createdAt: number }>;
    } catch {}
    reminders.push({ message: "请在本轮任务结束后检查结果。", createdAt: Date.now() });
    localStorage.setItem(key, JSON.stringify(reminders.slice(-20)));
    const latestSession = allSessions.find((session) => session.id === sessionId);
    const title = latestSession?.title || sessionId || "当前会话";
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("Lian code 提醒", { body: `${title}：请在本轮任务结束后检查结果。` });
    }
  }, [projectId, sessionId, allSessions]);

  const handleReminder = async () => {
    setActionPending(true);
    setActionError(null);
    try {
      if (!sessionId) throw new Error("请先选择会话");
      if ("Notification" in window && Notification.permission === "default") {
        await Notification.requestPermission();
      }
      saveReminder();
      useApp.setState({ notice: "提醒已记录：请在本轮任务结束后检查结果。" });
    } catch (error) {
      setActionError(`提醒失败：${errorText(error)}`);
    } finally {
      setActionPending(false);
    }
  };

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className="relative flex h-[44px] shrink-0 items-center gap-3 border-b border-border pr-[140px] pl-3">
        <span data-window-drag="true" className="flex min-w-0 flex-1 cursor-move select-none items-center gap-3 self-stretch">
          <span className="shrink-0 text-body font-semibold tracking-tight">Lian code</span>
          <span className="truncate font-mono text-caption text-muted-foreground">{projectDir}</span>
        </span>
        <button
          onClick={() => void pickAndSwitchProject()}
          title="切换项目（Ctrl+P）"
          aria-label="切换项目"
          className="shrink-0 rounded-md border border-border px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent"
        >
          <FolderOpen className="size-3.5" />
        </button>
        <button
          onClick={() => setTheme(THEME_NEXT[theme])}
          title={`主题：${theme}（点击切换）`}
          aria-label="切换主题"
          className="shrink-0 rounded-md border border-border px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent"
        >
          <ThemeIcon className="size-3.5" />
        </button>
        {/* 右栏开关放在标题栏常驻：面板收起后仍能从同一位置打开 */}
        <button
            onClick={() => setInspectorOpen(!rightInspectorOpen)}
            title={rightInspectorOpen ? "收起右侧栏" : "展开右侧栏"}
            aria-label={rightInspectorOpen ? "收起右侧栏" : "展开右侧栏"}
            aria-pressed={rightInspectorOpen}
            className={cn(
              "shrink-0 rounded-md border border-border px-1.5 py-1 transition-colors hover:bg-accent",
              rightInspectorOpen ? "text-brand" : "text-muted-foreground",
            )}
          >
            {rightInspectorOpen ? (
              <PanelRightClose className="size-3.5" />
            ) : (
              <PanelRightOpen className="size-3.5" />
            )}
        </button>
      </header>

      {/* relative：窄窗时右栏改绝对定位 overlay，锚在这一行而不是整页 */}
      <div className="relative flex min-h-0 flex-1">
        <ViewRail view={view} onChange={setView} />
        <Sidebar />

        <main className="flex min-w-0 flex-1 flex-col">
          {!booted ? (
            <StartupPanel />
          ) : (
            <>
              {(bootError || notice || switchNotice) && (
                <div className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-background px-4 py-2">
                  {bootError && (
                    <Notice
                      tone="error"
                      title="引擎连接异常"
                      detail={bootError}
                      duration={0}
                      action={
                        <button
                          onClick={() => void resync()}
                          className="min-h-7 rounded-md border border-border px-2 text-caption font-medium text-foreground transition-colors hover:bg-accent"
                        >
                          重新连接
                        </button>
                      }
                    />
                  )}
                  {switchNotice && (
                    <Notice
                      tone="success"
                      title={switchNotice.title}
                      detail={switchNotice.detail}
                      onClose={() => setSwitchNotice(null)}
                    />
                  )}
                  {notice && (
                    <Notice
                      tone={noticeTone(notice)}
                      title={notice}
                      onClose={() => useApp.setState({ notice: null })}
                    />
                  )}
                </div>
              )}

              {actionableError && (
                <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-destructive/20 bg-destructive/5 px-4 py-2 text-body text-destructive">
                  <AlertCircle className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 basis-40 break-words">{actionError ?? bootError ?? sessionError}</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {(busy || sending) && (
                      <button disabled={actionPending || Boolean(stoppingAt)} onClick={() => void handleAbort()} className="flex items-center gap-1 rounded border border-current/20 px-2 py-1 text-caption hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10">
                        <Square className="size-3" />{stoppingAt ? "停止中" : "终止"}
                      </button>
                    )}
                    <button disabled={actionPending || busy || !model || !sessionId} onClick={() => void handleRetry()} className="flex items-center gap-1 rounded border border-current/20 px-2 py-1 text-caption hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10">
                      <RotateCcw className={cn("size-3", actionPending && "animate-spin")} />重试
                    </button>
                    <button disabled={actionPending} onClick={() => void handleReminder()} className="flex items-center gap-1 rounded border border-current/20 px-2 py-1 text-caption hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10">
                      <Bell className="size-3" />提醒
                    </button>
                    <button onClick={() => { clearError(); setActionError(null); }} aria-label="关闭错误提示" className="rounded p-1 opacity-70 hover:opacity-100">
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
              )}

              <Suspense fallback={<div role="status" className="flex min-h-0 flex-1 items-center justify-center text-caption text-muted-foreground">正在加载视图…</div>}>
                {view === "chat" ? (
                  <>
                    <MessageList ref={listRef} messages={messages} busy={busy || sending} activity={activity} />
                    <PermissionPrompts />
                    <Composer />
                  </>
                ) : view === "tasks" ? (
                  <TasksPage />
                ) : view === "chain" ? (
                  <ChainPage />
                ) : view === "workflows" ? (
                  <WorkflowsPage />
                ) : view === "memory" ? (
                  <MemoryPage />
                ) : view === "agents" ? (
                  <AgentsPage />
                ) : view === "experts" ? (
                  <ExpertsPage onUse={() => setView("chat")} />
                ) : view === "skills" ? (
                  <SkillsPage />
                ) : view === "mcp" ? (
                  <McpPage />
                ) : view === "observability" ? (
                  <ObservabilityPage />
                ) : (
                  <SettingsPage onOpenStatus={() => setStatusOpen(true)} onOpenCommands={() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))} />
                )}
              </Suspense>
              {/* 审批条挂在整个主区，切到任务/记忆等视图时也看得到 */}
              <ToolApprovalPrompt />
              <StatusBar />
            </>
          )}
        </main>

        <RightInspector />
      </div>

      <CommandPalette />
      <ProjectSwitcher />
      {statusOpen && <EngineStatus onClose={() => setStatusOpen(false)} />}
    </div>
  );
}
