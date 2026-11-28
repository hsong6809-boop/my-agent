import { useEffect, useState } from "react";
import { Database, Plus, Search, Trash2 } from "lucide-react";
import { useApp } from "@/store/app-store";
import type { MemoryEntry, MemoryStatus } from "@/lib/runtime-types";

export function MemoryPage() {
  const projectId = useApp((s) => s.projectId);
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [query, setQuery] = useState("");
  const [content, setContent] = useState("");
  const [scope, setScope] = useState<MemoryEntry["scope"]>("project");
  const [sourceUrl, setSourceUrl] = useState("");
  const [indexing, setIndexing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const [nextStatus, list] = await Promise.all([window.agent.memoryStatus(), window.agent.listMemories()]);
      setStatus(nextStatus);
      setMemories(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => { void load(); }, []);

  const search = async () => {
    try {
      if (!query.trim()) return load();
      setMemories((await window.agent.searchMemories(query.trim(), { projectId: projectId ?? undefined })).map((item) => item.memory));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const indexSource = async (input: { type: "directory" | "url"; path?: string; url?: string }) => {
    if (!projectId) return;
    setIndexing(true);
    setError(null);
    try {
      const result = await window.agent.indexMemorySource(input);
      setError(`索引完成：${result.indexed} 个内容，跳过 ${result.skipped} 个`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIndexing(false);
    }
  };

  const create = async () => {
    if (!content.trim()) return;
    try {
      const memory = await window.agent.createMemory({ content: content.trim(), scope, projectId: scope === "project" ? projectId ?? undefined : undefined });
      setMemories((prev) => [memory, ...prev]);
      setContent("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (id: string) => {
    try {
      await window.agent.deleteMemory(id);
      setMemories((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[900px] px-8 py-6">
        <div className="flex items-center justify-between gap-3">
          <div><h1 className="text-[17px] font-semibold tracking-tight">长期记忆</h1><p className="mt-1 text-[12.5px] text-muted-foreground">本地优先，带来源、版本、权限和过期时间。</p></div>
          {status && <span className="rounded-full border border-border px-2.5 py-1 text-[10.5px] text-muted-foreground">{status.mode} · {status.memories} 条</span>}
        </div>
        {error && <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive">{error}</div>}

        <div className="mt-5 flex gap-2">
          <div className="relative flex-1"><Search className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" /><input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void search(); }} placeholder="搜索事实、偏好或知识片段" className="w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-[13px] outline-none focus:border-brand/50" /></div>
          <button onClick={() => void search()} className="rounded-lg border border-border px-3 text-[12.5px]">搜索</button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button disabled={indexing || !projectId} onClick={() => void indexSource({ type: "directory" })} className="rounded-lg border border-border px-3 py-1.5 text-[12px] disabled:opacity-40">索引当前项目</button>
          <input value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://允许的域名/文档" className="min-w-[240px] flex-1 rounded-lg border border-border bg-background px-3 py-1.5 font-mono text-[11.5px] outline-none" />
          <button disabled={indexing || !sourceUrl.trim()} onClick={() => void indexSource({ type: "url", url: sourceUrl.trim() })} className="rounded-lg border border-border px-3 py-1.5 text-[12px] disabled:opacity-40">索引 URL</button>
          <button disabled={indexing} onClick={() => void window.agent.reindexMemories().then(() => setError("索引重建完成")).catch((err) => setError(err instanceof Error ? err.message : String(err)))} className="rounded-lg border border-border px-3 py-1.5 text-[12px] disabled:opacity-40">重建索引</button>
        </div>

        <div className="mt-4 rounded-xl border border-border bg-background p-4">
          <div className="mb-2 flex items-center gap-2 text-[13px] font-medium"><Plus className="size-4 text-brand" />写入记忆</div>
          <div className="mb-2 flex gap-2">
            {(["user", "project", "agent"] as const).map((item) => <button key={item} onClick={() => setScope(item)} className={`rounded-md border px-2.5 py-1 text-[11.5px] ${scope === item ? "border-brand/40 bg-brand-soft text-brand" : "border-border text-muted-foreground"}`}>{item}</button>)}
          </div>
          <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={3} placeholder="要长期记住的内容" className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-[13px] outline-none focus:border-brand/50" />
          <div className="mt-2 text-right"><button disabled={!content.trim()} onClick={() => void create()} className="rounded-lg bg-primary px-3 py-1.5 text-[12.5px] text-primary-foreground disabled:opacity-40">保存</button></div>
        </div>

        <div className="mt-5 space-y-2">
          {memories.map((memory) => (
            <div key={memory.id} className="rounded-xl border border-border bg-background p-3">
              <div className="flex items-start gap-3"><Database className="mt-0.5 size-3.5 shrink-0 text-brand" /><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2 text-[10.5px] text-muted-foreground"><span>{memory.scope}</span><span>{memory.type}</span><span>v{memory.revision}</span>{memory.sourceUri && <span className="truncate font-mono">{memory.sourceUri}</span>}</div><p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed">{memory.content}</p></div><button title="删除" onClick={() => void remove(memory.id)} className="rounded-md p-1 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div>
            </div>
          ))}
          {memories.length === 0 && <div className="rounded-xl border border-dashed border-border py-10 text-center text-[12.5px] text-muted-foreground">没有匹配的记忆</div>}
        </div>
      </div>
    </div>
  );
}
