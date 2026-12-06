import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, Eye, Pencil, Play, Plus, RefreshCw, ShieldCheck, Sparkles, Store, Trash2 } from "lucide-react";
import { Streamdown } from "streamdown";
import { MARKDOWN_COMPONENTS, MARKDOWN_CONTROLS } from "@/components/CodeBlock";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState, LoadingState } from "@/components/EmptyState";
import type { SkillRecord } from "@/lib/runtime-types";
import type { SkillMarketCatalog, SkillMarketOperation, SkillMarketSource } from "@/lib/agent";
import { cn } from "@/lib/utils";

const EMPTY: SkillRecord = { name: "", description: "", content: "", version: "1.0.0", enabled: true, updatedAt: 0 };

async function pollMarketOperation(operationId: string): Promise<SkillMarketOperation> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const operation = await window.agent.getSkillMarketOperation(operationId);
    if (operation.phase === "ready" || operation.phase === "failed") return operation;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("市场操作超时，请稍后在操作记录中查看");
}

/** 官方技能市场区块：目录浏览、内容预览、安装/更新/卸载（默认停用安装） */
function SkillMarketSection({ localSkills, onChanged }: { localSkills: SkillRecord[]; onChanged: () => Promise<void> }) {
  const [sources, setSources] = useState<SkillMarketSource[]>([]);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [catalog, setCatalog] = useState<SkillMarketCatalog | null>(null);
  const [preview, setPreview] = useState<{ skillId: string; version: string; content: string; sha256: string; keyId: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    try {
      const result = await window.agent.listSkillMarketSources();
      setEnabled(result.enabled);
      setSources(result.sources ?? []);
      if (result.enabled && result.sources?.length) {
        setCatalog(await window.agent.listSkillMarketCatalog(result.sources[0].id));
      } else {
        setCatalog(null);
      }
    } catch {
      // 未启用时服务层会明确拒绝；这里静默展示提示，不污染页面错误条
      setEnabled(false);
      setSources([]);
      setCatalog(null);
    }
  };

  useEffect(() => { void load(); }, []);

  const runAction = async (label: string, action: () => Promise<SkillMarketOperation>, success: string) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const started = await action();
      const finished = await pollMarketOperation(started.operationId);
      if (finished.phase === "failed") throw new Error(finished.error?.message ?? `${label}失败`);
      setNotice(success);
      await onChanged();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const localVersionOf = (skillId: string) => localSkills.find((skill) => skill.name === skillId)?.version ?? null;

  if (enabled === null) return null;
  if (!enabled) {
    return (
      <div className="mt-8 rounded-xl border border-dashed border-border px-4 py-4 text-body text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground"><Store className="size-4" />官方技能市场未启用</span>
        <p className="mt-1">在配置中将 <code className="rounded bg-muted px-1">skills.market.enabled</code> 设为 <code className="rounded bg-muted px-1">true</code> 并配置官方源后重启。</p>
      </div>
    );
  }
  if (!sources.length) {
    return (
      <div className="mt-8 rounded-xl border border-dashed border-border px-4 py-4 text-body text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground"><Store className="size-4" />市场已启用但未配置官方源</span>
        <p className="mt-1">通过配置 <code className="rounded bg-muted px-1">skills.market.sources</code> 下发官方源 URL 与签名公钥。</p>
      </div>
    );
  }

  return (
    <div className="mt-8">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-title font-semibold tracking-tight"><Store className="size-4" />官方技能市场</h2>
          <p className="mt-1 text-caption text-muted-foreground">
            签名目录 · 源 {sources[0].id} · 密钥 {sources[0].keyId}
            {catalog ? ` · 序列 ${catalog.sequence}` : ""}
          </p>
        </div>
        <button onClick={() => void load()} className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-caption"><RefreshCw className="size-3.5" />刷新目录</button>
      </div>
      {error && <div className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}
      {notice && <div className="mt-3 rounded-lg border border-success/30 bg-success/5 px-3 py-2 text-body text-success">{notice}</div>}
      <div className="mt-3 space-y-2">
        {(catalog?.skills ?? []).map((skill) => {
          const latest = skill.versions.at(-1);
          const installedVersion = localVersionOf(skill.id);
          const source = sources[0];
          return (
            <div key={skill.id} className="overflow-hidden rounded-xl border border-border bg-background">
              <div className="flex items-start gap-2 px-3 py-2.5">
                <Sparkles className="mt-0.5 size-4 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-body font-medium">
                    {skill.id}
                    {latest && <span className="ml-1 text-meta text-muted-foreground">v{latest.version}</span>}
                    {installedVersion && <span className="ml-2 rounded bg-muted px-1 text-meta text-muted-foreground">已安装 v{installedVersion}</span>}
                  </p>
                  <p className="mt-1 text-caption text-muted-foreground">{skill.description || "（无描述）"}</p>
                </div>
                {latest && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      title="预览完整 SKILL.md"
                      onClick={() => void (async () => {
                        setError(null);
                        try {
                          const content = await window.agent.getSkillMarketContent({ sourceId: source.id, skillId: skill.id, version: latest.version });
                          setPreview({ skillId: skill.id, version: latest.version, content: content.content, sha256: content.sha256, keyId: content.keyId });
                        } catch (err) {
                          setError(err instanceof Error ? err.message : String(err));
                        }
                      })()}
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"
                    ><Eye className="size-3.5" /></button>
                    {!installedVersion && (
                      <button
                        disabled={busy !== null}
                        onClick={() => void runAction(`安装 ${skill.id}`, () => window.agent.installMarketSkill({ sourceId: source.id, skillId: skill.id, version: latest.version }), `${skill.id} 已安装（默认停用，启用前请先预览内容）`)}
                        className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-caption hover:bg-accent disabled:opacity-50"
                      ><Download className="size-3" />{busy === `安装 ${skill.id}` ? "安装中…" : `安装 v${latest.version}`}</button>
                    )}
                    {installedVersion && installedVersion !== latest.version && (
                      <button
                        disabled={busy !== null}
                        onClick={() => void runAction(`更新 ${skill.id}`, () => window.agent.updateMarketSkill({ sourceId: source.id, skillId: skill.id }), `${skill.id} 已更新到 v${latest.version}`)}
                        className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-caption hover:bg-accent disabled:opacity-50"
                      ><Download className="size-3" />{busy === `更新 ${skill.id}` ? "更新中…" : "更新"}</button>
                    )}
                    {installedVersion && (
                      <button
                        disabled={busy !== null}
                        onClick={() => void runAction(`卸载 ${skill.id}`, () => window.agent.uninstallSkill({ skillId: skill.id }), `${skill.id} 已卸载`)}
                        className="rounded-md p-1.5 text-muted-foreground hover:text-destructive disabled:opacity-50"
                        title="卸载"
                      ><Trash2 className="size-3.5" /></button>
                    )}
                  </div>
                )}
              </div>
              {preview && preview.skillId === skill.id && (
                <div className="border-t border-border/60 bg-muted/20 px-4 py-3">
                  <p className="mb-2 flex items-center gap-1.5 text-caption text-muted-foreground">
                    <ShieldCheck className="size-3.5 text-success" />v{preview.version} · SHA-256 {preview.sha256.slice(0, 16)}… · 密钥 {preview.keyId}
                  </p>
                  <div className="md-body max-h-[420px] overflow-y-auto text-body"><Streamdown components={MARKDOWN_COMPONENTS} controls={MARKDOWN_CONTROLS}>{preview.content}</Streamdown></div>
                </div>
              )}
            </div>
          );
        })}
        {catalog && catalog.skills.length === 0 && (
          <EmptyState icon={Store} title="官方目录暂无技能" description="当前官方源下发的签名目录里还没有可安装的技能。" className="py-8" />
        )}
      </div>
    </div>
  );
}

export function SkillsPage() {
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<SkillRecord | null>(null);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [draft, setDraft] = useState<SkillRecord>(EMPTY);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try { setSkills(await window.agent.listSkills()); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setLoaded(true); }
  };
  useEffect(() => { void load(); }, []);

  const remove = async (skill: SkillRecord) => {
    setPendingDelete(null);
    try {
      setSkills(await window.agent.deleteSkill(skill.name));
      setOpenSkill((prev) => (prev === skill.name ? null : prev));
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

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
        <div className="flex items-center justify-between gap-3"><div><h1 className="text-display font-semibold tracking-tight">技能</h1><p className="mt-1 text-body text-muted-foreground">应用级 SKILL.md，支持版本、启停和显式执行。</p></div><button onClick={() => { setDraft(EMPTY); setEditing(true); }} className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground"><Plus className="size-3.5" />新增</button></div>
        {error && <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}

        {editing && <div className="mt-4 rounded-xl border border-border bg-background p-4"><div className="grid gap-3 sm:grid-cols-2"><label className="text-caption text-muted-foreground">名称<input value={draft.name} onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption outline-none" /></label><label className="text-caption text-muted-foreground">描述<input value={draft.description} onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-caption outline-none" /></label></div><textarea value={draft.content} onChange={(e) => setDraft((prev) => ({ ...prev, content: e.target.value }))} rows={10} placeholder="---\nname: ...\ndescription: ...\n---" className="mt-3 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption leading-relaxed outline-none" /><div className="mt-3 flex justify-end gap-2"><button onClick={() => setEditing(false)} className="rounded-lg border border-border px-3 py-1.5 text-caption">取消</button><button onClick={() => void save()} className="rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground">保存</button></div></div>}

        <div className="mt-5 space-y-2">
          {skills.map((skill) => {
            const open = openSkill === skill.name;
            return <div key={skill.name} className="overflow-hidden rounded-xl border border-border bg-background"><div className="flex items-start gap-2 px-3 py-2.5"><button onClick={() => setOpenSkill(open ? null : skill.name)} className="flex min-w-0 flex-1 items-start gap-2.5 text-left">{open ? <ChevronDown className="mt-0.5 size-4 text-muted-foreground" /> : <ChevronRight className="mt-0.5 size-4 text-muted-foreground" />}<Sparkles className="mt-0.5 size-4 shrink-0 text-brand" /><span className="min-w-0 flex-1"><span className="block font-mono text-body font-medium">{skill.name} <span className="text-meta text-muted-foreground">v{skill.version}</span></span><span className="mt-1 block text-caption text-muted-foreground">{skill.description || "（无描述）"}</span></span></button><button title="启停" onClick={() => void window.agent.saveSkill({ ...skill, enabled: !skill.enabled }).then(load).catch((err) => setError(err instanceof Error ? err.message : String(err)))} className={cn("rounded-md px-1.5 py-1 text-meta", skill.enabled ? "text-success dark:text-success" : "text-muted-foreground")}>{skill.enabled ? "启用" : "停用"}</button><button title="执行" onClick={() => void window.agent.runSkill(skill.name).catch((err) => setError(err instanceof Error ? err.message : String(err)))} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><Play className="size-3.5" /></button><button title="编辑" onClick={() => { setDraft(skill); setEditing(true); }} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><Pencil className="size-3.5" /></button><button title="删除" onClick={() => setPendingDelete(skill)} className="rounded-md p-1.5 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div>{open && <div className="border-t border-border/60 bg-muted/20 px-4 py-3"><div className="md-body max-h-[420px] overflow-y-auto text-body"><Streamdown components={MARKDOWN_COMPONENTS} controls={MARKDOWN_CONTROLS}>{skill.content}</Streamdown></div></div>}</div>;
          })}
          {!loaded && skills.length === 0 && <LoadingState label="正在读取应用级技能…" />}
          {loaded && !error && skills.length === 0 && (
            <EmptyState
              icon={Sparkles}
              title="还没有应用级技能"
              description="点击右上角「新增」写第一份 SKILL.md；也可以从官方技能市场安装后启用。"
            />
          )}
        </div>

        <SkillMarketSection localSkills={skills} onChanged={load} />
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        tone="danger"
        title="删除这个技能？"
        description={
          pendingDelete
            ? `「${pendingDelete.name}」的 SKILL.md 会从本地技能目录移除，之后模型不再能看到它，也无法撤销。`
            : undefined
        }
        confirmLabel="删除技能"
        onConfirm={() => { if (pendingDelete) void remove(pendingDelete); }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
