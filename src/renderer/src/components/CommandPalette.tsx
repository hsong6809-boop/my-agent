import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Box,
  CornerDownLeft,
  MessageSquareText,
  Plus,
  Search,
  TerminalSquare,
  X,
} from "lucide-react";
import { modelKey, useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";
import { requestScrollToMessage } from "@/lib/message-scroll";
import { pushEscapeHandler } from "@/lib/escape-stack";
import type { Message } from "@/lib/types";
import type { ProjectAgentsPreview, ProjectAgentsWriteMode } from "@/lib/agent";

const EMPTY_MESSAGES: Message[] = [];

interface Entry {
  id: string;
  group: string;
  label: string;
  hint?: string;
  run: () => void;
}

const GROUP_ORDER = ["操作", "命令", "Agent", "模型", "会话", "消息"];
const GROUP_ICON: Record<string, typeof Plus> = {
  操作: Plus,
  命令: TerminalSquare,
  Agent: Bot,
  模型: Box,
  会话: MessageSquareText,
  消息: Search,
};

function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-brand-soft px-0.5 text-foreground">
        {text.slice(at, at + q.length)}
      </mark>
      {text.slice(at + q.length)}
    </>
  );
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex min-w-5 items-center justify-center rounded border border-border bg-background px-1 py-0.5 font-sans text-[10px] leading-none text-muted-foreground shadow-sm">
      {children}
    </kbd>
  );
}

/** diff 是逐行 `+`/`-`/空格 前缀的 unified 文本，按前缀着色即可 */
function DiffBody({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="min-h-0 flex-1 overflow-auto px-4 py-3 text-[12px] leading-relaxed">
      {lines.map((line, lineIndex) => {
        const added = line.startsWith("+");
        const removed = line.startsWith("-");
        return (
          <div
            key={lineIndex}
            className={cn(
              "whitespace-pre-wrap break-all",
              added && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
              removed && "bg-rose-500/10 text-rose-700 dark:text-rose-300",
              !added && !removed && "text-muted-foreground",
            )}
          >
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [agentsPreview, setAgentsPreview] = useState<ProjectAgentsPreview | null>(null);
  const [agentsBusy, setAgentsBusy] = useState(false);
  const [agentsView, setAgentsView] = useState<"side" | "diff">("side");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const sessions = useApp((s) => s.sessionList);
  const models = useApp((s) => s.models);
  const agents = useApp((s) => s.agents);
  const commands = useApp((s) => s.commands);
  const engine = useApp((s) => s.engine);
  const currentMessages = useApp((s) =>
    s.sessionId ? (s.engine.messages[s.sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const selectSession = useApp((s) => s.selectSession);
  const selectModel = useApp((s) => s.selectModel);
  const selectAgent = useApp((s) => s.selectAgent);
  const newSession = useApp((s) => s.newSession);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
        setQuery("");
        setIndex(0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 打开期间占住 Esc：先关面板，绝不落到「中断任务」
  useEffect(() => {
    if (!open) return;
    return pushEscapeHandler(() => {
      setOpen(false);
      return true;
    });
  }, [open]);

  useEffect(() => {
    if (!agentsPreview) return;
    return pushEscapeHandler(() => {
      setAgentsPreview(null);
      return true;
    });
  }, [agentsPreview]);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  const openAgentsPreview = useCallback(async () => {
    try {
      const preview = await window.agent.previewProjectAgents(
        useApp.getState().projectId ?? undefined,
      );
      setAgentsView(preview.exists ? "side" : "diff");
      setAgentsPreview(preview);
    } catch (error) {
      useApp.setState({
        notice: `生成 AGENTS.md 预览失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }, []);

  const writeAgents = useCallback(
    async (mode: ProjectAgentsWriteMode) => {
      if (!agentsPreview) return;
      setAgentsBusy(true);
      try {
        const result = await window.agent.saveProjectAgents(
          useApp.getState().projectId ?? undefined,
          agentsPreview.draft,
          mode,
        );
        useApp.setState({
          notice: `已${result.mode === "replace" ? "覆盖" : "合并"}写入 AGENTS.md（${result.bytes} 字节${
            result.backup ? `，旧文件备份为 ${result.backup.split(/[\\/]/).pop()}` : ""
          }）`,
        });
        setAgentsPreview(null);
      } catch (error) {
        useApp.setState({
          notice: `写入 AGENTS.md 失败：${error instanceof Error ? error.message : String(error)}`,
        });
      } finally {
        setAgentsBusy(false);
      }
    },
    [agentsPreview],
  );

  const entries = useMemo<Entry[]>(() => {
    const list: Entry[] = [];

    list.push({
      id: "new",
      group: "操作",
      label: "新建会话",
      hint: "从空白开始",
      run: () => newSession(),
    });

    list.push({
      id: "agents-md",
      group: "操作",
      label: "生成 / 更新 AGENTS.md",
      hint: "先预览，确认后写入项目根目录",
      run: () => {
        void openAgentsPreview();
      },
    });

    list.push({
      id: "prompts-reload",
      group: "操作",
      label: "重新加载提示词",
      hint: "重读 userData 里的提示词并重启引擎，无需重启应用",
      run: () => {
        void window.agent.reloadPrompts?.().catch(() => {});
      },
    });

    for (const c of commands) {
      list.push({
        id: `cmd:${c.name}`,
        group: "命令",
        label: `/${c.name}`,
        hint: c.description ?? c.source,
        run: () => {
          const el = document.querySelector<HTMLTextAreaElement>("textarea");
          if (el) {
            el.value = `/${c.name} `;
            el.focus();
          }
        },
      });
    }

    for (const a of agents) {
      list.push({
        id: `agent:${a.name}`,
        group: "Agent",
        label: a.name,
        hint: a.description,
        run: () => selectAgent(a.name),
      });
    }

    for (const m of models) {
      list.push({
        id: `model:${modelKey(m)}`,
        group: "模型",
        label: `${m.providerName} / ${m.modelName}`,
        hint: m.providerID,
        run: () => selectModel(modelKey(m)),
      });
    }

    for (const s of sessions) {
      const busy = engine.status[s.id] === "busy";
      list.push({
        id: `session:${s.id}`,
        group: "会话",
        label: s.title || "未命名会话",
        hint: busy ? "运行中" : undefined,
        run: () => void selectSession(s.id),
      });
    }

    for (const m of currentMessages) {
      const text = m.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text?: string }).text ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) continue;
      list.push({
        id: `msg:${m.info.id}`,
        group: "消息",
        label: text.slice(0, 80),
        hint: m.info.role === "user" ? "你" : "助手",
        run: () => {
          if (!requestScrollToMessage(m.info.id)) {
            document
              .getElementById(`msg-${m.info.id}`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        },
      });
    }

    return list;
  }, [sessions, models, agents, commands, engine.status, currentMessages, selectSession, selectModel, selectAgent, newSession, openAgentsPreview]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 40);
    return entries
      .filter(
        (e) =>
          e.label.toLowerCase().includes(q) || (e.hint ?? "").toLowerCase().includes(q),
      )
      .slice(0, 40);
  }, [entries, query]);

  const groups = useMemo(
    () =>
      GROUP_ORDER.map((name) => ({
        name,
        items: filtered
          .map((entry, flatIndex) => ({ entry, flatIndex }))
          .filter(({ entry }) => entry.group === name),
      })).filter((g) => g.items.length),
    [filtered],
  );

  // 键盘移动时把激活项滚进视野
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (entry: Entry | undefined) => {
    if (!entry) return;
    entry.run();
    setOpen(false);
  };

  return (
    <>
      {open && (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-label="命令面板"
        className="w-[720px] max-w-[92vw] overflow-hidden rounded-2xl border border-border bg-popover shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-4">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setIndex((i) => Math.min(i + 1, filtered.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(filtered[index]);
              }
            }}
            placeholder="搜索会话、命令、模型、Agent、消息…"
            className="min-w-0 flex-1 bg-transparent py-3.5 text-[14px] outline-none placeholder:text-muted-foreground"
          />
          {query && (
            <button
              onClick={() => {
                setQuery("");
                setIndex(0);
                inputRef.current?.focus();
              }}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              aria-label="清空搜索"
            >
              <X className="size-3.5" />
            </button>
          )}
          <Key>Esc</Key>
        </div>

        <div ref={listRef} className="max-h-[52vh] overflow-y-auto px-2 py-2">
          {filtered.length === 0 && (
            <div className="px-3 py-8 text-center text-[13px] text-muted-foreground">
              没有找到“{query}”
            </div>
          )}
          {groups.map((group) => {
            const GroupIcon = GROUP_ICON[group.name] ?? Search;
            return (
              <div key={group.name} className="mb-1 last:mb-0">
                <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-[11px] font-medium tracking-wide text-muted-foreground">
                  <GroupIcon className="size-3" />
                  {group.name}
                </div>
                {group.items.map(({ entry, flatIndex }) => (
                  <button
                    key={entry.id}
                    data-index={flatIndex}
                    onMouseEnter={() => setIndex(flatIndex)}
                    onClick={() => choose(entry)}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors",
                      flatIndex === index
                        ? "bg-brand-soft text-foreground dark:bg-muted"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <Highlight text={entry.label} query={query} />
                    </span>
                    {entry.hint && (
                      <span className="max-w-[48%] shrink-0 truncate text-[11.5px] text-muted-foreground">
                        {entry.hint}
                      </span>
                    )}
                    {flatIndex === index && (
                      <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </button>
                ))}
              </div>
            );
          })}
        </div>

        <div className="flex items-center gap-4 border-t border-border bg-muted/30 px-4 py-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1">
            <Key><ArrowUp className="size-3" /></Key>
            <Key><ArrowDown className="size-3" /></Key>
            选择
          </span>
          <span className="flex items-center gap-1">
            <Key><CornerDownLeft className="size-3" /></Key>
            打开
          </span>
          <span className="flex items-center gap-1">
            <Key>Esc</Key>
            关闭
          </span>
          <span className="ml-auto tabular-nums">
            {filtered.length} 项
          </span>
        </div>
      </div>
    </div>
      )}
      {agentsPreview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onMouseDown={() => setAgentsPreview(null)}
        >
          <div
            role="dialog"
            aria-label="AGENTS.md 预览"
            className="flex max-h-[80vh] w-[960px] max-w-[94vw] flex-col overflow-hidden rounded-2xl border border-border bg-popover shadow-2xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold">
                  {agentsPreview.exists ? "更新 AGENTS.md" : "生成 AGENTS.md"}
                </div>
                <div className="truncate text-[11.5px] text-muted-foreground">
                  {agentsPreview.path}
                </div>
              </div>
              <button
                onClick={() => setAgentsPreview(null)}
                className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                aria-label="关闭"
              >
                <X className="size-4" />
              </button>
            </div>
            {agentsPreview.exists && (
              <div className="flex items-center gap-1 border-b border-border px-4 py-1.5">
                <button
                  onClick={() => setAgentsView("side")}
                  aria-pressed={agentsView === "side"}
                  className={cn(
                    "rounded-md px-2 py-1 text-[11.5px] transition-colors",
                    agentsView === "side"
                      ? "bg-brand-soft text-foreground dark:bg-muted"
                      : "text-muted-foreground hover:bg-accent/60",
                  )}
                >
                  并排对比
                </button>
                <button
                  onClick={() => setAgentsView("diff")}
                  aria-pressed={agentsView === "diff"}
                  className={cn(
                    "rounded-md px-2 py-1 text-[11.5px] transition-colors",
                    agentsView === "diff"
                      ? "bg-brand-soft text-foreground dark:bg-muted"
                      : "text-muted-foreground hover:bg-accent/60",
                  )}
                >
                  差异
                </button>
                <span className="ml-auto text-[11px] text-muted-foreground">
                  {agentsView === "diff" ? "当前文件 → 合并后内容" : "左侧为当前文件，右侧为草稿"}
                </span>
              </div>
            )}
            {agentsPreview.exists && agentsView === "diff" ? (
              <DiffBody diff={agentsPreview.diff} />
            ) : agentsPreview.exists ? (
              <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-border overflow-hidden">
                <section className="flex min-h-0 flex-col">
                  <div className="border-b border-border px-3 py-1 text-[11px] text-muted-foreground">
                    当前文件
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-3 py-2 text-[12px] leading-relaxed">
                    {agentsPreview.current ?? "（当前文件无法读取，只能覆盖写入或手动处理）"}
                  </pre>
                </section>
                <section className="flex min-h-0 flex-col">
                  <div className="border-b border-border px-3 py-1 text-[11px] text-muted-foreground">
                    草稿
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-3 py-2 text-[12px] leading-relaxed">
                    {agentsPreview.draft}
                  </pre>
                </section>
              </div>
            ) : (
              <pre className="flex-1 overflow-auto whitespace-pre-wrap px-4 py-3 text-[12.5px] leading-relaxed">
                {agentsPreview.draft}
              </pre>
            )}
            <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
              <span className="max-w-[54%] text-[11.5px] text-muted-foreground">
                {agentsPreview.exists
                  ? "合并只替换 <!-- lian:auto --> 区块，区块外手写内容保留；写入前备份为 AGENTS.md.bak-<时间戳>，只保留最近 5 份"
                  : "将写入项目根目录"}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setAgentsPreview(null)}
                  className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] transition-colors hover:bg-accent"
                >
                  取消
                </button>
                {agentsPreview.exists && (
                  <button
                    onClick={() => void writeAgents("replace")}
                    disabled={agentsBusy}
                    className="rounded-lg border border-rose-500/40 px-3 py-1.5 text-[12.5px] text-rose-600 transition-colors hover:bg-rose-500/10 disabled:opacity-60 dark:text-rose-300"
                  >
                    覆盖写入（危险）
                  </button>
                )}
                <button
                  onClick={() => void writeAgents("merge")}
                  disabled={agentsBusy}
                  className="rounded-lg bg-foreground px-3 py-1.5 text-[12.5px] font-medium text-background transition-opacity disabled:opacity-60"
                >
                  {agentsBusy ? "写入中…" : agentsPreview.exists ? "合并写入" : "写入"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
