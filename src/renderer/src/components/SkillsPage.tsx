import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Pencil, Play, Plus, Sparkles, Trash2 } from "lucide-react";
import { Streamdown } from "streamdown";
import type { SkillRecord } from "@/lib/runtime-types";
import { cn } from "@/lib/utils";

const EMPTY: SkillRecord = { name: "", description: "", content: "", version: "1.0.0", enabled: true, updatedAt: 0 };

export function SkillsPage() {
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [draft, setDraft] = useState<SkillRecord>(EMPTY);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try { setSkills(await window.agent.listSkills()); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };
  useEffect(() => { void load(); }, []);

  const save = async () => {
    if (!draft.name.trim() || !draft.content.trim()) return;
    try {
      setSkills(await window.agent.saveSkill({ ...draft, name: draft.name.trim(), content: draft.content.trim() }));
      setDraft(EMPTY);
      setEditing(false);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[900px] px-8 py-6">
        <div className="flex items-center justify-between gap-3"><div><h1 className="text-[17px] font-semibold tracking-tight">技能</h1><p className="mt-1 text-[12.5px] text-muted-foreground">应用级 SKILL.md，支持版本、启停和显式执行。</p></div><button onClick={() => { setDraft(EMPTY); setEditing(true); }} className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[12px] text-primary-foreground"><Plus className="size-3.5" />新增</button></div>
        {error && <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive">{error}</div>}

        {editing && <div className="mt-4 rounded-xl border border-border bg-background p-4"><div className="grid gap-3 sm:grid-cols-2"><label className="text-[11.5px] text-muted-foreground">名称<input value={draft.name} onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-[12px] outline-none" /></label><label className="text-[11.5px] text-muted-foreground">描述<input value={draft.description} onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-[12px] outline-none" /></label></div><textarea value={draft.content} onChange={(e) => setDraft((prev) => ({ ...prev, content: e.target.value }))} rows={10} placeholder="---\nname: ...\ndescription: ...\n---" className="mt-3 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-[12px] leading-relaxed outline-none" /><div className="mt-3 flex justify-end gap-2"><button onClick={() => setEditing(false)} className="rounded-lg border border-border px-3 py-1.5 text-[12px]">取消</button><button onClick={() => void save()} className="rounded-lg bg-primary px-3 py-1.5 text-[12px] text-primary-foreground">保存</button></div></div>}

        <div className="mt-5 space-y-2">
          {skills.map((skill) => {
            const open = openSkill === skill.name;
            return <div key={skill.name} className="overflow-hidden rounded-xl border border-border bg-background"><div className="flex items-start gap-2 px-3 py-2.5"><button onClick={() => setOpenSkill(open ? null : skill.name)} className="flex min-w-0 flex-1 items-start gap-2.5 text-left">{open ? <ChevronDown className="mt-0.5 size-4 text-muted-foreground" /> : <ChevronRight className="mt-0.5 size-4 text-muted-foreground" />}<Sparkles className="mt-0.5 size-4 shrink-0 text-brand" /><span className="min-w-0 flex-1"><span className="block font-mono text-[13px] font-medium">{skill.name} <span className="text-[10px] text-muted-foreground">v{skill.version}</span></span><span className="mt-1 block text-[12px] text-muted-foreground">{skill.description || "（无描述）"}</span></span></button><button title="启停" onClick={() => void window.agent.saveSkill({ ...skill, enabled: !skill.enabled }).then(load).catch((err) => setError(err instanceof Error ? err.message : String(err)))} className={cn("rounded-md px-1.5 py-1 text-[10.5px]", skill.enabled ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground")}>{skill.enabled ? "启用" : "停用"}</button><button title="执行" onClick={() => void window.agent.runSkill(skill.name).catch((err) => setError(err instanceof Error ? err.message : String(err)))} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><Play className="size-3.5" /></button><button title="编辑" onClick={() => { setDraft(skill); setEditing(true); }} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><Pencil className="size-3.5" /></button><button title="删除" onClick={() => void window.agent.deleteSkill(skill.name).then(load).catch((err) => setError(err instanceof Error ? err.message : String(err)))} className="rounded-md p-1.5 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div>{open && <div className="border-t border-border/60 bg-muted/20 px-4 py-3"><div className="md-body max-h-[420px] overflow-y-auto text-[12.5px]"><Streamdown>{skill.content}</Streamdown></div></div>}</div>;
          })}
          {skills.length === 0 && <div className="rounded-xl border border-dashed border-border py-10 text-center text-[12.5px] text-muted-foreground">还没有应用级技能</div>}
        </div>
      </div>
    </div>
  );
}
