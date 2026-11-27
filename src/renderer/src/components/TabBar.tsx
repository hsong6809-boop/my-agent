import { useEffect, useMemo, useRef } from "react";
import { X } from "lucide-react";
import { useApp } from "@/store/app-store";
import { useTabs } from "@/store/tabs";
import { cn } from "@/lib/utils";

const EMPTY_TABS: string[] = [];

function TabItem({ id, title, active }: { id: string; title: string; active: boolean }) {
  const activateTab = useTabs((s) => s.activateTab);
  const closeTab = useTabs((s) => s.closeTab);
  const busy = useApp((s) => s.engine.status[id] === "busy");

  return (
    <div
      data-active={active || undefined}
      className={cn(
        "group flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[12px] transition-colors",
        active
          ? "border-border bg-accent text-foreground"
          : "border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground",
      )}
    >
      <button
        onClick={() => activateTab(id)}
        onMouseDown={(e) => {
          // 中键点标签页 = 关闭，跟浏览器一致
          if (e.button === 1) {
            e.preventDefault();
            closeTab(id);
          }
        }}
        title={`${title}\n${id}`}
        className="max-w-[170px] min-w-0 truncate text-left"
      >
        {title}
      </button>
      {busy && (
        <span
          title="运行中"
          className="size-1.5 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400"
        />
      )}
      <button
        onClick={() => closeTab(id)}
        title="关闭"
        className={cn(
          "shrink-0 rounded px-0.5 text-[11px] text-muted-foreground transition-opacity hover:text-foreground",
          active ? "opacity-60" : "opacity-0 group-hover:opacity-60",
        )}
      >
        <X className="size-3" />
      </button>
    </div>
  );
}

/** 会话区的头部：一条可横向滚动的标签栏 + 当前会话的运行状态 */
export function TabBar() {
  const projectId = useApp((s) => s.projectId);
  const tabs = useTabs((s) =>
    projectId ? (s.tabsByProject[projectId] ?? EMPTY_TABS) : EMPTY_TABS,
  );
  const ensureTab = useTabs((s) => s.ensureTab);
  const removeTabs = useTabs((s) => s.removeTabs);
  const active = useApp((s) => s.sessionId);
  const booted = useApp((s) => s.booted);
  const sessionList = useApp((s) => s.sessionList);
  const engineSessions = useApp((s) => s.engine.sessions);
  const busy = useApp((s) => (s.sessionId ? s.engine.status[s.sessionId] === "busy" : false));
  const summarize = useApp((s) => s.summarize);

  const stripRef = useRef<HTMLDivElement>(null);

  // 真相源里已有的会话（boot 时自动选中的第一个、发消息新建的会话）要在标签栏里有位置
  useEffect(() => {
    if (active && projectId) ensureTab(projectId, active);
  }, [active, projectId, ensureTab]);

  // 会话被删 / 切了项目之后 sessionList 里就没有它了，把对应标签页静默摘掉。
  // 不能拿 engine.sessions 判「不存在」：那份数据只在事件到达时才写入，没数据不等于被删。
  // 当前会话一律不摘，躲开「刚建好会话、sessionList 还没刷新」的那一瞬间。
  useEffect(() => {
    if (!booted) return;
    const listed = new Set(sessionList.map((s) => s.id));
    const gone = tabs.filter((id) => id !== active && !listed.has(id));
    if (gone.length && projectId) removeTabs(projectId, gone);
  }, [booted, sessionList, tabs, active, projectId, removeTabs]);

  // 切到视野外的标签页时横向滚出来
  useEffect(() => {
    stripRef.current
      ?.querySelector('[data-active="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, tabs.length]);

  const titles = useMemo(() => {
    const map = new Map<string, string>();
    for (const id of tabs) {
      const listed = sessionList.find((s) => s.id === id)?.title;
      const title = (listed ?? engineSessions[id]?.title ?? "").trim();
      map.set(id, title || "未命名会话");
    }
    return map;
  }, [tabs, sessionList, engineSessions]);

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
      <div
        ref={stripRef}
        className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden"
      >
        {tabs.length === 0 && (
          <span className="px-2 text-[11.5px] text-muted-foreground">
            新会话（发出第一条消息后创建）
          </span>
        )}
        {tabs.map((id) => (
          <TabItem
            key={id}
            id={id}
            title={titles.get(id) ?? "未命名会话"}
            active={id === active}
          />
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-2 pl-2 text-[11.5px] text-muted-foreground">
        {busy && <span className="text-blue-600 dark:text-blue-400">运行中…</span>}
        {active && (
          <button
            onClick={() => void summarize()}
            title="压缩上下文，长会话撞上限前用"
            className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[11px] transition-colors hover:bg-accent"
          >
            压缩上下文
          </button>
        )}
      </div>
    </div>
  );
}
