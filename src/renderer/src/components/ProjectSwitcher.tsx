import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, FolderOpen, Pin, PinOff, Search, Trash2 } from "lucide-react";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";

const EMPTY_PROJECTS_MESSAGE = "还没有项目，打开一个目录开始";

function relativeTime(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex min-w-5 items-center justify-center rounded border border-border bg-background px-1 py-0.5 font-sans text-meta leading-none text-muted-foreground shadow-sm">
      {children}
    </kbd>
  );
}

export function ProjectSwitcher() {
  const open = useApp((s) => s.projectSwitcherOpen);
  const projects = useApp((s) => s.projects);
  const projectId = useApp((s) => s.projectId);
  const closeProjectSwitcher = useApp((s) => s.closeProjectSwitcher);
  const activateProject = useApp((s) => s.activateProject);
  const pickProjectDir = useApp((s) => s.pickProjectDir);
  const toggleProjectPin = useApp((s) => s.toggleProjectPin);
  const removeProject = useApp((s) => s.removeProject);

  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    // 工作台（system）不是普通项目，不进管理列表
    const pool = projects.filter((p) => p.system !== true);
    const normalized = query.trim().toLowerCase();
    if (!normalized) return pool;
    return pool.filter(
      (project) =>
        project.name.toLowerCase().includes(normalized) ||
        project.path.toLowerCase().includes(normalized),
    );
  }, [projects, query]);

  const groups = useMemo(() => {
    const pinned = filtered.filter((project) => project.pinned);
    const recent = filtered.filter((project) => !project.pinned);
    return [
      { label: "固定", items: pinned },
      { label: "最近", items: recent },
    ].filter((group) => group.items.length > 0);
  }, [filtered]);

  const selectedIndex = Math.max(
    0,
    filtered.findIndex((project) => project.id === selectedId),
  );

  // 先记下打开它的入口按钮：等浮层卸载后焦点要还回去，否则键盘链路断在这里
  useEffect(() => {
    if (!open) return;
    const previous =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedId(projectId);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open, projectId]);

  useEffect(() => {
    if (!open) return;
    return pushEscapeHandler(() => {
      closeProjectSwitcher();
      return true;
    });
  }, [open, closeProjectSwitcher]);

  // 键盘移动后把选中项滚回可见区域
  useEffect(() => {
    if (!open || filtered.length === 0) return;
    listRef.current
      ?.querySelector(`[data-index="${selectedIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, selectedIndex, filtered.length]);

  if (!open) return null;

  const choose = (index: number) => {
    const project = filtered[index];
    if (!project || project.exists === false) return;
    void activateProject(project.id);
    closeProjectSwitcher();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={closeProjectSwitcher}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="切换项目"
        className="flex max-h-[82vh] w-[720px] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedId(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (filtered.length > 0) {
                  setSelectedId(
                    filtered[Math.min(selectedIndex + 1, filtered.length - 1)].id,
                  );
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (filtered.length > 0) {
                  setSelectedId(filtered[Math.max(selectedIndex - 1, 0)].id);
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(selectedIndex);
              }
            }}
            placeholder="搜索项目名称或路径…"
            aria-label="搜索项目"
            className="min-w-0 flex-1 bg-transparent py-3.5 text-title outline-none placeholder:text-muted-foreground"
          />
          <Key>Esc</Key>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {projects.every((p) => p.system === true) ? (
            <div className="px-3 py-8 text-center text-body text-muted-foreground">
              {EMPTY_PROJECTS_MESSAGE}
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-body text-muted-foreground">
              没有找到“{query}”
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.label} className="mb-1 last:mb-0">
                <h2 className="px-2.5 pb-1 pt-1.5 text-caption font-medium tracking-wide text-muted-foreground">
                  {group.label}
                </h2>
                {group.items.map((project) => {
                  const flatIndex = filtered.findIndex((item) => item.id === project.id);
                  const active = project.id === projectId;
                  const missing = project.exists === false;
                  return (
                    <div
                      key={project.id}
                      data-index={flatIndex}
                      onMouseEnter={() => setSelectedId(project.id)}
                      className={cn(
                        "group relative rounded-lg transition-colors",
                        missing && "opacity-60",
                        flatIndex === selectedIndex
                          ? "bg-brand-soft text-foreground dark:bg-muted"
                          : "hover:bg-accent/60",
                      )}
                    >
                      <button
                        type="button"
                        disabled={missing}
                        onClick={() => choose(flatIndex)}
                        className="flex w-full items-center gap-3 py-2 pr-[76px] pl-2.5 text-left disabled:cursor-not-allowed"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-body font-medium">
                              {project.name}
                            </span>
                            {active && (
                              <span className="shrink-0 rounded bg-brand-soft px-1.5 py-0.5 text-meta font-medium text-brand dark:bg-brand-soft/60">
                                当前
                              </span>
                            )}
                            {missing && (
                              <span className="flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-meta font-medium text-destructive">
                                <AlertTriangle className="size-3" />
                                目录不存在
                              </span>
                            )}
                          </span>
                          <span
                            title={project.path}
                            className="mt-0.5 block truncate font-mono text-caption text-muted-foreground"
                          >
                            {project.path}
                          </span>
                        </span>
                        <span className="w-[72px] shrink-0 text-right text-caption tabular-nums text-muted-foreground">
                          {relativeTime(project.lastOpenedAt)}
                        </span>
                      </button>

                      <div className="absolute inset-y-0 right-1.5 flex items-center gap-0.5">
                        <button
                          type="button"
                          title={project.pinned ? "取消固定" : "固定项目"}
                          aria-label={project.pinned ? "取消固定" : "固定项目"}
                          aria-pressed={project.pinned}
                          onClick={() => {
                            void toggleProjectPin(project.id);
                            inputRef.current?.focus();
                          }}
                          className={cn(
                            "inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-background hover:text-foreground focus-visible:opacity-100",
                            project.pinned
                              ? "text-brand opacity-100"
                              : "text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                          )}
                        >
                          {project.pinned ? (
                            <PinOff className="size-3.5" />
                          ) : (
                            <Pin className="size-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          title={active ? "当前项目不能移除" : "从注册表移除"}
                          aria-label={active ? "当前项目不能移除" : "从注册表移除"}
                          disabled={active}
                          onClick={() => {
                            void removeProject(project.id);
                            inputRef.current?.focus();
                          }}
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 disabled:cursor-not-allowed disabled:text-muted-foreground/25 disabled:hover:bg-transparent"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </section>
            ))
          )}
        </div>

        <div className="flex shrink-0 items-center border-t border-border bg-muted/30 px-4 py-2">
          <button
            type="button"
            onClick={() => void pickProjectDir()}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-caption text-foreground transition-colors hover:bg-accent"
          >
            <FolderOpen className="size-3.5 text-muted-foreground" />
            打开目录…
          </button>
          <span className="ml-auto text-caption tabular-nums text-muted-foreground">
            {projects.filter((p) => p.system !== true).length} 个项目
          </span>
        </div>
      </div>
    </div>
  );
}
