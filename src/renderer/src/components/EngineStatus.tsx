import { useEffect, useRef, useState } from "react";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";
import type { Message, SessionDiffEntry, TodoItem } from "@/lib/types";

/** zustand selector 每次都得返回同一引用，现造空数组会触发 #185 死循环 */
const EMPTY_MESSAGES: Message[] = [];
const EMPTY_TODOS: TodoItem[] = [];
const EMPTY_DIFFS: SessionDiffEntry[] = [];

interface McpEntry {
  name?: string;
  status?: string;
  enabled?: boolean;
  [k: string]: unknown;
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-3 py-1">
      <span className="w-20 shrink-0 text-caption text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-caption">{children}</span>
    </div>
  );
}

export function EngineStatus({ onClose }: { onClose: () => void }) {
  const projectDir = useApp((s) => s.projectDir);
  const connected = useApp((s) => s.engine.connected);
  const sessionId = useApp((s) => s.sessionId);
  const sessionList = useApp((s) => s.sessionList);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // 父组件用行内箭头传 onClose，identity 每次都变；Esc 与焦点归还只认最新值
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const messages = useApp((s) =>
    s.sessionId ? (s.engine.messages[s.sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const todos = useApp((s) =>
    s.sessionId ? (s.engine.todos[s.sessionId] ?? EMPTY_TODOS) : EMPTY_TODOS,
  );
  const diffs = useApp((s) =>
    s.sessionId ? (s.engine.diffs[s.sessionId] ?? EMPTY_DIFFS) : EMPTY_DIFFS,
  );

  const [port, setPort] = useState<number | null>(null);
  const [branch, setBranch] = useState<string>("");
  const [mcp, setMcp] = useState<McpEntry[]>([]);
  const [exported, setExported] = useState<string>("");

  const usage = messages.reduce(
    (acc, m) => {
      if (m.info.role !== "assistant") return acc;
      acc.input += m.info.tokens?.input ?? 0;
      acc.output += m.info.tokens?.output ?? 0;
      acc.cost += m.info.cost ?? 0;
      return acc;
    },
    { input: 0, output: 0, cost: 0 },
  );

  useEffect(() => {
    void window.agent.meta().then((m) => setPort(m.enginePort ?? null));
    void window.agent.get<{ branch?: string }>("/vcs").then((r) => {
      if (r.ok) setBranch(r.data?.branch ?? "");
    });
    void window.agent.get<unknown>("/mcp").then((r) => {
      if (!r.ok) return;
      // /mcp 按服务器名返回对象映射（空配置是 {}），也兼容数组
      const raw = r.data;
      const list: McpEntry[] = Array.isArray(raw)
        ? (raw as McpEntry[])
        : Object.entries((raw as Record<string, unknown>) ?? {}).map(([name, v]) => ({
            name,
            ...((v as object) ?? {}),
          }));
      setMcp(list);
    });
  }, []);

  // Esc 只关这个浮层；关闭（卸载）后把焦点还给打开它的按钮
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const release = pushEscapeHandler(() => {
      onCloseRef.current();
      return true;
    });
    const timer = window.setTimeout(() => dialogRef.current?.focus(), 0);
    return () => {
      release();
      window.clearTimeout(timer);
      if (previous && document.contains(previous)) previous.focus();
    };
  }, []);

  const exportSession = async () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      sessionId,
      projectDir,
      todo: todos,
      changedFiles: diffs,
      messages,
    };
    const name = `${sessionId ?? "session"}.json`;
    const res = await window.agent.exportFile(
      name,
      JSON.stringify(payload, null, 2),
    );
    setExported(res.ok ? `已保存到 ${res.filePath}` : res.canceled ? "已取消" : "导出失败");
    setTimeout(() => setExported(""), 4000);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25"
      onMouseDown={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="引擎状态"
        tabIndex={-1}
        className="w-[520px] max-w-[92vw] rounded-xl border border-border bg-popover p-4 shadow-2xl outline-none"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-2 flex items-center">
          <h2 className="text-body font-semibold">引擎状态</h2>
          <button
            onClick={onClose}
            className="ml-auto rounded px-1.5 text-body text-muted-foreground transition-colors hover:bg-accent"
          >
            关闭
          </button>
        </div>

        <div className="divide-y divide-border/60">
          <div className="pb-1">
            <Row label="项目目录">{projectDir}</Row>
            <Row label="引擎端口">{port ?? "—"}</Row>
            <Row label="事件流">
              <span className={connected ? "text-success dark:text-success" : "text-muted-foreground"}>
                {connected ? "已连接" : "未连接"}
              </span>
            </Row>
            <Row label="Git 分支">{branch || "—"}</Row>
            <Row label="会话数">{sessionList.length}</Row>
            <Row label="当前会话">
              {sessionId ? `${sessionId}（${messages.length} 条消息）` : "未选择"}
            </Row>
            <Row label="用量">
              {`↑${usage.input.toLocaleString()}  ↓${usage.output.toLocaleString()}  $${usage.cost.toFixed(4)}`}
            </Row>
          </div>

          <div className="py-1">
            <Row label="MCP">
              {mcp.length === 0
                ? "未配置"
                : mcp
                    .map((m) => `${m.name ?? "?"}:${m.status ?? (m.enabled ? "on" : "off")}`)
                    .join("  ")}
            </Row>
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2">
          <button
            onClick={() => void exportSession()}
            disabled={!sessionId}
            className="rounded-lg border border-border px-2.5 py-1 text-body transition-colors hover:bg-accent disabled:opacity-40"
          >
            导出当前会话 JSON
          </button>
          {exported && (
            <span
              className={cn(
                "truncate text-caption",
                exported.startsWith("已保存") ? "text-success dark:text-success" : "text-muted-foreground",
              )}
            >
              {exported}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
