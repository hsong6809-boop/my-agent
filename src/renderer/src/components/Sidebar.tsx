import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  Pencil,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";
import type { ProjectRecord } from "@/lib/agent";
import type { SessionInfo } from "@/lib/types";

function relativeTime(ms?: number): string {
  if (!ms) return "";
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

function SessionRow({
  session,
  active,
  projectId,
}: {
  session: SessionInfo;
  active: boolean;
  projectId: string;
}) {
  const openSessionIn = useApp((s) => s.openSessionIn);
  const renameSession = useApp((s) => s.renameSession);
  const deleteSession = useApp((s) => s.deleteSession);
  const sessionAgents = useApp((s) => s.sessionAgents);
  const experts = useApp((s) => s.experts);
  const teams = useApp((s) => s.teams);
  const boundAgent = sessionAgents[session.id];
  const agentBadge = boundAgent?.startsWith("expert-team-")
    ? teams.find((item) => item.id === boundAgent.slice("expert-team-".length))?.name ?? "团队"
    : boundAgent?.startsWith("expert-")
      ? experts.find((item) => item.id === boundAgent.slice("expert-".length))?.name ?? "专家"
      : null;

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title ?? "");

  const commit = () => {
    setEditing(false);
    const next = draft.trim();
    if (next && next !== (session.title ?? "")) void renameSession(session.id, next);
  };

  if (editing) {
    return (
      <div className="mb-0.5 rounded-lg bg-sidebar-accent px-2 py-1.5">
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
            if (e.key === "Escape") {
              setDraft(session.title ?? "");
              setEditing(false);
            }
          }}
          className="w-full bg-transparent text-body outline-none"
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "group relative mb-0.5 flex items-center gap-1.5 rounded-lg px-2 py-[7px] transition-colors",
        active ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60",
      )}
    >
      {active && (
        <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-full bg-brand" />
      )}
      <button
        onClick={() => void openSessionIn(projectId, session.id)}
        title={session.title || session.id}
        className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body leading-[1.45]",
            active ? "font-medium text-foreground" : "text-foreground/85",
          )}
        >
          {session.title || "未命名会话"}
        </span>
        {agentBadge && (
          <span className="shrink-0 rounded bg-brand-soft px-1 py-0.5 text-meta text-brand">
            {agentBadge}
          </span>
        )}
        <span className="shrink-0 text-caption text-muted-foreground group-hover:hidden">
          {relativeTime(session.time?.updated)}
        </span>
      </button>

      <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
        <button
          title="重命名"
          onClick={() => {
            setDraft(session.title ?? "");
            setEditing(true);
          }}
          className="rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
        >
          <Pencil className="size-3.5" />
        </button>
        <button
          title="删除会话"
          onClick={() => {
            if (confirm(`删除会话「${session.title || "未命名会话"}」？此操作不可撤销。`)) {
              void deleteSession(session.id);
            }
          }}
          className="rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        >
          <X className="size-3.5" />
        </button>
      </span>
    </div>
  );
}

function SessionList({ sessions, projectId }: { sessions: SessionInfo[]; projectId: string }) {
  const sessionId = useApp((s) => s.sessionId);
  if (sessions.length === 0) {
    return (
      <div className="px-2 py-1.5 text-body text-muted-foreground">还没有会话</div>
    );
  }
  return (
    <>
      {sessions.map((session) => (
        <SessionRow
          key={session.id}
          session={session}
          active={session.id === sessionId}
          projectId={projectId}
        />
      ))}
    </>
  );
}

/** 分区标签：只做视觉分级，不再是可点的节点行 */
function SectionLabel({ title, count }: { title: string; count?: number }) {
  return (
    <div className="flex items-baseline justify-between px-2 pt-3 pb-1.5">
      <span className="text-caption font-medium tracking-wide text-muted-foreground">
        {title}
      </span>
      {typeof count === "number" && (
        <span className="text-caption tabular-nums text-muted-2">{count}</span>
      )}
    </div>
  );
}

/** 项目行：chevron 纯展开；点名字=进入项目（展开会话 + 打开最近会话） */
function ProjectNode({
  project,
  sessions,
  expanded,
  onToggle,
  onEnter,
}: {
  project: ProjectRecord;
  sessions: SessionInfo[];
  expanded: boolean;
  onToggle: () => void;
  onEnter: () => void;
}) {
  const projectId = useApp((s) => s.projectId);
  const activateProject = useApp((s) => s.activateProject);
  const newSessionIn = useApp((s) => s.newSessionIn);
  const engineStatus = useApp((s) => s.engine.status);

  const active = project.id === projectId;
  const missing = project.exists === false;
  const busy = sessions.some((s) => engineStatus[s.id] === "busy");

  return (
    <div className="mb-0.5">
      <div
        className={cn(
          "group flex items-center gap-1 rounded-lg px-1.5 py-[7px] transition-colors",
          active ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60",
        )}
      >
        <button
          onClick={onToggle}
          title={expanded ? "收起" : "展开"}
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          {expanded ? (
            <ChevronDown className="size-4" />
          ) : (
            <ChevronRight className="size-4" />
          )}
        </button>
        <button
          onClick={() => {
            onEnter();
            if (!active) void activateProject(project.id);
          }}
          title={project.path}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Folder
            className={cn(
              "size-4 shrink-0",
              active ? "text-brand" : "text-muted-foreground",
            )}
          />
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-body leading-[1.4]",
              active ? "font-semibold text-foreground" : "font-medium text-foreground/90",
            )}
          >
            {project.name}
          </span>
          {busy && (
            <span
              title="有会话运行中"
              className="size-1.5 shrink-0 rounded-full bg-info dark:bg-info"
            />
          )}
          {missing && (
            <span className="shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-meta font-medium text-destructive">
              目录不存在
            </span>
          )}
        </button>
        <button
          onClick={() => void newSessionIn(project.id)}
          title="在此项目新建会话"
          className="shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-all hover:bg-background hover:text-foreground group-hover:opacity-100"
        >
          <Plus className="size-3.5" />
        </button>
        <span className="shrink-0 text-caption tabular-nums text-muted-2">
          {sessions.length}
        </span>
      </div>

      {expanded && (
        <div className="pl-[26px]">
          <SessionList sessions={sessions} projectId={project.id} />
        </div>
      )}
    </div>
  );
}

/** 左侧边栏：自由会话 / 项目会话 两个分区，分级只靠缩进和字重 */
export function Sidebar() {
  const projects = useApp((s) => s.projects);
  const allSessions = useApp((s) => s.allSessions);
  const projectId = useApp((s) => s.projectId);
  const newSessionIn = useApp((s) => s.newSessionIn);
  const newSession = useApp((s) => s.newSession);
  const pickProjectDir = useApp((s) => s.pickProjectDir);

  const [query, setQuery] = useState("");
  // 显式展开/收起覆盖表；默认：项目的会话列表收起，点项目名进入时展开
  const [expandState, setExpandState] = useState<Map<string, boolean>>(new Map());

  const isOpen = (id: string, defaultOpen: boolean, force = false) =>
    force || (expandState.get(id) ?? defaultOpen);

  const toggle = (id: string, defaultOpen: boolean) =>
    setExpandState((prev) => {
      const next = new Map(prev);
      next.set(id, !(prev.get(id) ?? defaultOpen));
      return next;
    });

  const forceOpen = (id: string) =>
    setExpandState((prev) => (prev.get(id) === true ? prev : new Map(prev).set(id, true)));

  // 进入项目 = 展开它的会话列表（打开最近会话由 activateProject 的焦点逻辑负责）
  const enterProject = (id: string) => forceOpen(id);

  // 当前项目永远强制展开
  useEffect(() => {
    if (projectId) forceOpen(projectId);
  }, [projectId]);

  const systemProject = projects.find((p) => p.system) ?? null;
  const regularProjects = useMemo(
    () => projects.filter((p) => p.system !== true),
    [projects],
  );

  const normPath = (p?: string) =>
    (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

  // 会话按目录归到项目节点下（引擎 session 全局存储，directory 是归属依据）
  const sessionsByProject = useMemo(() => {
    const map = new Map<string, SessionInfo[]>();
    for (const s of allSessions) {
      const key = normPath(s.directory);
      const list = map.get(key);
      if (list) list.push(s);
      else map.set(key, [s]);
    }
    return map;
  }, [allSessions]);

  const sessionsOf = (p: ProjectRecord) =>
    sessionsByProject.get(normPath(p.path)) ?? [];

  const q = query.trim().toLowerCase();
  const matchSessions = (sessions: SessionInfo[]) =>
    q ? sessions.filter((s) => (s.title ?? "").toLowerCase().includes(q)) : sessions;

  // 自由会话分区
  const sysSessions = systemProject ? sessionsOf(systemProject) : [];
  const sysMatched = matchSessions(sysSessions);
  const sysHit =
    !!systemProject &&
    (!q ||
      systemProject.name.toLowerCase().includes(q) ||
      systemProject.path.toLowerCase().includes(q) ||
      sysMatched.length > 0);

  // 项目分区
  const projectNodes = regularProjects
    .map((project) => {
      const sessions = sessionsOf(project);
      const matched = matchSessions(sessions);
      const projectHit =
        project.name.toLowerCase().includes(q) ||
        project.path.toLowerCase().includes(q);
      return {
        project,
        sessions: projectHit ? sessions : matched,
        visible: !q || projectHit || matched.length > 0,
        forceExpand: q.length > 0 && !projectHit && matched.length > 0,
      };
    })
    .filter((n) => n.visible);

  const groupVisible = !q || projectNodes.length > 0;
  const nothingVisible = !sysHit && !groupVisible;

  return (
    <aside className="flex w-[272px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
      <div className="space-y-1.5 p-2.5">
        <button
          onClick={() => {
            // 顶栏新会话默认落在自由会话（中立文件夹），不属于任何项目
            if (systemProject) void newSessionIn(systemProject.id);
            else newSession();
          }}
          title="在自由会话新建（不属于任何项目）"
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2.5 text-body font-medium text-primary-foreground transition-opacity hover:opacity-90"
        >
          <Plus className="size-4 shrink-0" />
          <span>新会话</span>
        </button>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索项目、会话…"
            aria-label="搜索项目、会话"
            className="w-full rounded-lg border border-border bg-background py-2 pr-2 pl-8 text-body outline-none placeholder:text-muted-foreground focus:border-brand/45"
          />
        </div>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
        {nothingVisible && (
          <div className="px-2 py-3 text-body text-muted-foreground">
            {q ? "没有匹配的项目或会话" : "还没有项目"}
          </div>
        )}

        {/* 自由会话 */}
        {systemProject && sysHit && (
          <div>
            <SectionLabel title="自由会话" count={sysMatched.length} />
            <div className="pl-3">
              <SessionList sessions={sysMatched} projectId={systemProject.id} />
            </div>
          </div>
        )}

        {/* 项目会话 */}
        {groupVisible && (
          <div>
            <SectionLabel title="项目会话" count={regularProjects.length} />
            <div className="pl-1">
              {projectNodes.length === 0 && (
                <div className="px-2 py-1.5 text-body text-muted-foreground">
                  还没有项目
                </div>
              )}
              {projectNodes.map(({ project, sessions, forceExpand }) => (
                <ProjectNode
                  key={project.id}
                  project={project}
                  sessions={sessions}
                  expanded={isOpen(project.id, false, forceExpand)}
                  onToggle={() => toggle(project.id, false)}
                  onEnter={() => enterProject(project.id)}
                />
              ))}
            </div>
          </div>
        )}
      </nav>

      <div className="border-t border-border/60 p-2.5">
        <button
          onClick={() => void pickProjectDir()}
          title="添加项目（选择目录）"
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-2 py-2 text-body text-muted-foreground transition-colors hover:border-brand/50 hover:text-foreground"
        >
          <Plus className="size-4 shrink-0" />
          <span>添加项目</span>
        </button>
      </div>
    </aside>
  );
}
