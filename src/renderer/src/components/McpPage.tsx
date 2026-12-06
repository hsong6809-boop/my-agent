import { useEffect, useState } from "react";
import { Boxes, Pencil, Plus, Puzzle, RefreshCw, Trash2, Wrench } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState, LoadingState } from "@/components/EmptyState";
import { MCP_STATUS_LABELS, MCP_TYPE_LABELS, labelOf } from "@/lib/labels";
import type { McpServerConfig, McpServerStatus } from "@/lib/runtime-types";
import { cn } from "@/lib/utils";

const EMPTY: McpServerConfig = { name: "", type: "remote", url: "", disabled: false };

export function McpPage() {
  const [entries, setEntries] = useState<McpServerStatus[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<McpServerStatus | null>(null);
  const [draft, setDraft] = useState<McpServerConfig>(EMPTY);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try { setEntries(await window.agent.listMcpServers()); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setLoaded(true); }
  };
  useEffect(() => { void load(); }, []);

  const save = async () => {
    if (!draft.name.trim()) return;
    try {
      setEntries(await window.agent.saveMcpServer({ ...draft, name: draft.name.trim() }));
      setDraft(EMPTY);
      setEditing(false);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const action = async (fn: () => Promise<McpServerStatus[]>) => {
    try { setEntries(await fn()); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const remove = async (entry: McpServerStatus) => {
    setPendingDelete(null);
    await action(() => window.agent.deleteMcpServer(entry.name));
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[900px] px-8 py-6">
        <div className="flex items-center justify-between gap-3"><div><h1 className="text-display font-semibold tracking-tight">MCP</h1><p className="mt-1 text-body text-muted-foreground">统一管理本地与远程 Model Context Protocol 服务器。</p></div><button onClick={() => { setEditing(true); setDraft(EMPTY); }} className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground"><Plus className="size-3.5" />新增</button></div>
        {error && <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}

        {editing && (
          <div className="mt-4 rounded-xl border border-border bg-background p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-caption text-muted-foreground">名称<input value={draft.name} onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption outline-none" /></label>
              <label className="text-caption text-muted-foreground">类型<select value={draft.type} onChange={(e) => setDraft((prev) => ({ ...prev, type: e.target.value as "local" | "remote" }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-caption"><option value="remote">{labelOf(MCP_TYPE_LABELS, "remote")}</option><option value="local">{labelOf(MCP_TYPE_LABELS, "local")}</option></select></label>
              {draft.type === "remote" ? <label className="text-caption text-muted-foreground sm:col-span-2">URL<input value={draft.url ?? ""} onChange={(e) => setDraft((prev) => ({ ...prev, url: e.target.value }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption outline-none" /></label> : <label className="text-caption text-muted-foreground sm:col-span-2">命令（每行一个参数）<textarea value={(draft.command ?? []).join("\n")} onChange={(e) => setDraft((prev) => ({ ...prev, command: e.target.value.split("\n").filter(Boolean) }))} rows={3} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption outline-none" /></label>}
            </div>
            <div className="mt-3 flex justify-end gap-2"><button onClick={() => setEditing(false)} className="rounded-lg border border-border px-3 py-1.5 text-caption">取消</button><button onClick={() => void save()} className="rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground">保存并应用</button></div>
          </div>
        )}

        <div className="mt-5 space-y-2">
          {entries.map((entry) => (
            <div key={entry.name} className="rounded-xl border border-border bg-background p-3">
              <div className="flex items-start gap-3"><Puzzle className="mt-0.5 size-4 shrink-0 text-brand" /><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><span className="font-mono text-body font-medium">{entry.name}</span><span className={cn("rounded px-1.5 py-0.5 text-meta", entry.status === "connected" ? "bg-success/10 text-success dark:text-success" : entry.status === "failed" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground")}>{labelOf(MCP_STATUS_LABELS, entry.status)}</span><span className="text-meta text-muted-foreground">{labelOf(MCP_TYPE_LABELS, entry.type)}</span></div><p className="mt-1 truncate font-mono text-caption text-muted-foreground">{entry.url ?? (entry.command ?? []).join(" ")}</p>{entry.error && <p className="mt-1 text-caption text-destructive">{entry.error}</p>}{entry.tools && entry.tools.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5"><Wrench className="size-3 text-muted-foreground" />{entry.tools.map((tool) => <span key={tool.name} className="rounded bg-muted px-1.5 py-0.5 font-mono text-meta text-muted-foreground">{tool.name}</span>)}</div>}</div><div className="flex gap-1"><button title="编辑" onClick={() => { setDraft(entry); setEditing(true); }} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><Pencil className="size-3.5" /></button><button title="重连" onClick={() => void action(() => window.agent.reconnectMcpServer(entry.name))} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><RefreshCw className="size-3.5" /></button><button title="启停" onClick={() => void action(() => window.agent.toggleMcpServer(entry.name, !entry.disabled))} className="rounded-md px-1.5 text-meta text-muted-foreground hover:bg-accent">{entry.disabled ? "启用" : "停用"}</button><button title="删除" onClick={() => setPendingDelete(entry)} className="rounded-md p-1.5 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div></div>
            </div>
          ))}
          {!loaded && entries.length === 0 && <LoadingState label="正在读取 MCP 服务器…" />}
          {loaded && !error && entries.length === 0 && (
            <EmptyState
              icon={Boxes}
              title="还没有配置 MCP 服务器"
              description="点击右上角「新增」接入本地命令或远程地址；保存并应用后这里会显示连接状态与可用工具。"
            />
          )}
        </div>
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        tone="danger"
        title="删除这个 MCP 服务器？"
        description={
          pendingDelete
            ? `「${pendingDelete.name}」的配置会从设置中移除，正在使用它${
                pendingDelete.tools?.length ? `的 ${pendingDelete.tools.length} 个工具` : "的工具"
              }随后不可用，需要重新添加才能恢复。`
            : undefined
        }
        confirmLabel="删除服务器"
        onConfirm={() => { if (pendingDelete) void remove(pendingDelete); }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
