import { useEffect, useRef, useState } from "react";
import { Download, Eye, Network, Pencil, Play, Plus, RefreshCw, Store, Trash2, Upload, Users } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState, LoadingState } from "@/components/EmptyState";
import { ExpertMarketSection } from "@/components/ExpertMarketSection";
import type { McpServerStatus, SkillRecord } from "@/lib/runtime-types";
import type { ExpertDefinition, ExpertSummary, ExpertTeamSummary, ExpertVersion } from "@/lib/types";
import { useApp } from "@/store/app-store";
import { cn } from "@/lib/utils";

const INPUT_CLASS = "mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-caption outline-none";
const TEXTAREA_CLASS = "mt-1 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption leading-relaxed outline-none";

const CATEGORIES = [
  ["writing", "写作"],
  ["engineering", "工程"],
  ["analysis", "分析"],
  ["research", "研究"],
  ["productivity", "效率"],
  ["general", "通用"],
] as const;

interface KnowledgeDraft {
  name: string;
  content: string;
}

interface ExpertDraft {
  id: string;
  name: string;
  description: string;
  category: string;
  persona: string;
  knowledge: KnowledgeDraft[];
  outputContract: string;
  skills: string[];
  mcpServers: string[];
  allow: string;
  deny: string;
  modelKey: string;
  enabled: boolean;
}

interface TeamDraft {
  id: string;
  name: string;
  description: string;
  category: string;
  leaderExpertId: string;
  memberExpertIds: string[];
  instructions: string;
  enabled: boolean;
}

const EMPTY_DRAFT: ExpertDraft = {
  id: "",
  name: "",
  description: "",
  category: "general",
  persona: "",
  knowledge: [],
  outputContract: "",
  skills: [],
  mcpServers: [],
  allow: "",
  deny: "",
  modelKey: "",
  enabled: true,
};

const EMPTY_TEAM: TeamDraft = {
  id: "",
  name: "",
  description: "",
  category: "general",
  leaderExpertId: "",
  memberExpertIds: [],
  instructions: "",
  enabled: true,
};

function splitList(value: string): string[] {
  return value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function fromDefinition(expert: ExpertDefinition): ExpertDraft {
  return {
    id: expert.id,
    name: expert.name,
    description: expert.description,
    category: expert.category || "general",
    persona: expert.persona ?? "",
    knowledge: (expert.knowledge ?? []).map((item) => ({ name: item.name, content: item.content })),
    outputContract: expert.outputContract ?? "",
    skills: (expert.skills ?? []).map((item) => item.id),
    mcpServers: expert.mcpServers ?? [],
    allow: (expert.tools?.allow ?? []).join(", "),
    deny: (expert.tools?.deny ?? []).join(", "),
    modelKey: expert.model ? `${expert.model.providerID}/${expert.model.modelID}` : "",
    enabled: expert.enabled !== false,
  };
}

function fromTeam(team: ExpertTeamSummary): TeamDraft {
  return {
    id: team.id,
    name: team.name,
    description: team.description,
    category: team.category || "general",
    leaderExpertId: team.leaderExpertId,
    memberExpertIds: [...team.memberExpertIds],
    instructions: team.instructions ?? "",
    enabled: team.enabled !== false,
  };
}

function sourceLabel(source: ExpertSummary["source"]): string {
  if (source?.type === "builtin") return "内置";
  if (source?.type === "market") return "市场";
  return "本地";
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "操作失败");
}

function usageText(runs: number, lastUsedAt: string | null, cost = 0, tokens = 0): string {
  if (!runs) return "尚未使用";
  const last = lastUsedAt ? new Date(lastUsedAt).toLocaleDateString("zh-CN") : "";
  const spend = cost > 0 ? ` · $${cost.toFixed(4)}` : "";
  const tokenText = tokens > 0 ? ` · ${(tokens / 1000).toFixed(1)}K tokens` : "";
  return `使用 ${runs} 次${last ? ` · 最近 ${last}` : ""}${spend}${tokenText}`;
}

export function ExpertsPage({ onUse }: { onUse?: () => void }) {
  const experts = useApp((s) => s.experts);
  const teams = useApp((s) => s.teams);
  const expertUsage = useApp((s) => s.expertUsage);
  const models = useApp((s) => s.models);
  const currentExpert = useApp((s) => s.expert);
  const currentTeam = useApp((s) => s.team);
  const refreshExperts = useApp((s) => s.refreshExperts);
  const selectExpert = useApp((s) => s.selectExpert);
  const selectTeam = useApp((s) => s.selectTeam);

  const [tab, setTab] = useState<"experts" | "teams" | "market">("experts");
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ExpertDraft>(EMPTY_DRAFT);
  const [versions, setVersions] = useState<ExpertVersion[]>([]);
  const [pendingRollback, setPendingRollback] = useState<ExpertVersion | null>(null);
  const [preview, setPreview] = useState<{ id: string; agentName: string; prompt: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ExpertSummary | null>(null);
  const [teamEditing, setTeamEditing] = useState(false);
  const [teamEditingId, setTeamEditingId] = useState<string | null>(null);
  const [teamDraft, setTeamDraft] = useState<TeamDraft>(EMPTY_TEAM);
  const [pendingTeamDelete, setPendingTeamDelete] = useState<ExpertTeamSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const knowledgeFileRef = useRef<HTMLInputElement>(null);

  const load = async () => {
    setLoaded(false);
    setError(null);
    try {
      await refreshExperts();
    } catch (err) {
      setError(errorText(err));
    }
    const [skillResult, mcpResult] = await Promise.allSettled([
      window.agent.listSkills(),
      window.agent.listMcpServers(),
    ]);
    if (skillResult.status === "fulfilled") setSkills(skillResult.value);
    if (mcpResult.status === "fulfilled") setMcpServers(mcpResult.value);
    setLoaded(true);
  };

  useEffect(() => {
    void load();
  }, []);

  const startCreate = () => {
    setDraft(EMPTY_DRAFT);
    setEditingId(null);
    setVersions([]);
    setEditing(true);
    setPreview(null);
    setError(null);
    setNotice(null);
  };

  const startEdit = async (summary: ExpertSummary) => {
    setError(null);
    setNotice(null);
    try {
      const [full, versionList] = await Promise.all([
        window.agent.getExpert(summary.id),
        window.agent.listExpertVersions(summary.id),
      ]);
      setDraft(fromDefinition(full));
      setVersions(versionList);
      setEditingId(full.id);
      setEditing(true);
      setPreview(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const rollback = async (version: ExpertVersion) => {
    setPendingRollback(null);
    if (!editingId || version.current) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const restored = await window.agent.rollbackExpert(editingId, version.version);
      setDraft(fromDefinition(restored));
      setVersions(await window.agent.listExpertVersions(editingId));
      await refreshExperts();
      setNotice(`已回滚到 v${version.version}，引擎已重启。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const importKnowledge = async (file: File | undefined) => {
    if (!file) return;
    try {
      const content = await file.text();
      const name = file.name.replace(/\.[^.]+$/, "") || "知识文档";
      setDraft((prev) => ({ ...prev, knowledge: [...prev.knowledge, { name, content }] }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      if (knowledgeFileRef.current) knowledgeFileRef.current.value = "";
    }
  };

  const save = async () => {
    const id = draft.id.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(id)) {
      setError("专家 id 只能使用小写字母、数字和连字符，长度 1–64");
      return;
    }
    if (!draft.name.trim()) {
      setError("专家名称不能为空");
      return;
    }
    const selectedModel = models.find((item) => `${item.providerID}/${item.modelID}` === draft.modelKey);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const knowledge = draft.knowledge
        .map((item, index) => ({ name: item.name.trim() || `知识文档 ${index + 1}`, content: item.content }))
        .filter((item) => item.content.trim());
      const saved = await window.agent.saveExpert({
        id,
        name: draft.name.trim(),
        description: draft.description.trim(),
        category: draft.category,
        persona: draft.persona,
        knowledge,
        skills: draft.skills.map((skillId) => ({ id: skillId })),
        mcpServers: draft.mcpServers,
        tools: { allow: splitList(draft.allow), deny: splitList(draft.deny) },
        model: selectedModel
          ? { providerID: selectedModel.providerID, modelID: selectedModel.modelID }
          : null,
        outputContract: draft.outputContract,
        enabled: draft.enabled,
      });
      await refreshExperts();
      setEditing(false);
      setEditingId(null);
      setNotice(`已保存「${saved.name}」；启用后可在会话底部选择。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (summary: ExpertSummary) => {
    setError(null);
    setNotice(null);
    try {
      await window.agent.setExpertEnabled(summary.id, !summary.enabled);
      await refreshExperts();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const remove = async (summary: ExpertSummary) => {
    setPendingDelete(null);
    setError(null);
    try {
      await window.agent.deleteExpert(summary.id);
      await refreshExperts();
      if (preview?.id === summary.id) setPreview(null);
      setNotice(`已删除「${summary.name}」`);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const showPreview = async (summary: ExpertSummary) => {
    setError(null);
    try {
      const result = await window.agent.previewExpert(summary.id);
      setPreview({ id: summary.id, agentName: result.agentName, prompt: result.prompt });
    } catch (err) {
      setError(errorText(err));
    }
  };

  const exportExpert = async (summary: ExpertSummary) => {
    setError(null);
    try {
      const json = await window.agent.exportExpert(summary.id);
      const result = await window.agent.exportFile(`${summary.id}.json`, json);
      if (!result?.ok && !result?.canceled) throw new Error(result?.error ?? "导出失败");
    } catch (err) {
      setError(errorText(err));
    }
  };

  const importExpert = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setNotice(null);
    try {
      const imported = await window.agent.importExpert(await file.text());
      await refreshExperts();
      setNotice(`已导入「${imported.name}」，默认启用。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const use = (summary: ExpertSummary) => {
    if (!summary.enabled) {
      setError("专家已停用，先启用再使用");
      return;
    }
    // 「使用」开一个新会话，避免把已有会话的历史角色和专家人设混在一起。
    const state = useApp.getState();
    state.newSession();
    selectExpert(summary.id);
    void refreshExperts();
    onUse?.();
  };

  const toggleSkill = (skillId: string) => {
    setDraft((prev) => ({
      ...prev,
      skills: prev.skills.includes(skillId)
        ? prev.skills.filter((item) => item !== skillId)
        : [...prev.skills, skillId],
    }));
  };

  const toggleMcp = (name: string) => {
    setDraft((prev) => ({
      ...prev,
      mcpServers: prev.mcpServers.includes(name)
        ? prev.mcpServers.filter((item) => item !== name)
        : [...prev.mcpServers, name],
    }));
  };

  const updateKnowledge = (index: number, patch: Partial<KnowledgeDraft>) => {
    setDraft((prev) => ({
      ...prev,
      knowledge: prev.knowledge.map((item, itemIndex) => (itemIndex === index ? { ...item, ...patch } : item)),
    }));
  };

  const startTeamCreate = () => {
    setTeamDraft({ ...EMPTY_TEAM, leaderExpertId: experts.find((item) => item.enabled)?.id ?? "" });
    setTeamEditingId(null);
    setTeamEditing(true);
    setError(null);
    setNotice(null);
  };

  const startTeamEdit = (team: ExpertTeamSummary) => {
    setTeamDraft(fromTeam(team));
    setTeamEditingId(team.id);
    setTeamEditing(true);
    setError(null);
    setNotice(null);
  };

  const saveTeam = async () => {
    const id = teamDraft.id.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(id)) {
      setError("团队 id 只能使用小写字母、数字和连字符");
      return;
    }
    if (!teamDraft.name.trim() || !teamDraft.leaderExpertId) {
      setError("团队名称和负责人不能为空");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await window.agent.saveExpertTeam({
        id,
        name: teamDraft.name.trim(),
        description: teamDraft.description.trim(),
        category: teamDraft.category,
        leaderExpertId: teamDraft.leaderExpertId,
        memberExpertIds: teamDraft.memberExpertIds.filter((item) => item !== teamDraft.leaderExpertId),
        instructions: teamDraft.instructions,
        enabled: teamDraft.enabled,
      });
      await refreshExperts();
      setTeamEditing(false);
      setTeamEditingId(null);
      setNotice(`已保存团队「${saved.name}」；负责人会把子任务委派给成员。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleTeam = async (team: ExpertTeamSummary) => {
    setError(null);
    try {
      await window.agent.setExpertTeamEnabled(team.id, !team.enabled);
      await refreshExperts();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const removeTeam = async (team: ExpertTeamSummary) => {
    setPendingTeamDelete(null);
    setError(null);
    try {
      await window.agent.deleteExpertTeam(team.id);
      await refreshExperts();
      setNotice(`已删除团队「${team.name}」`);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const useTeam = (team: ExpertTeamSummary) => {
    if (!team.enabled) {
      setError("团队已停用，先启用再使用");
      return;
    }
    const state = useApp.getState();
    state.newSession();
    selectTeam(team.id);
    void refreshExperts();
    onUse?.();
  };

  const expertUsageFor = (summary: ExpertSummary) => expertUsage[`expert-${summary.id}`];
  const teamUsageFor = (team: ExpertTeamSummary) => expertUsage[`expert-team-${team.id}`];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1040px] px-8 py-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-display font-semibold tracking-tight">专家</h1>
            <p className="mt-1 text-body text-muted-foreground">
              专家是「人设 + 知识 + 技能 + 工具 + 模型」的角色包；团队由负责人专家把子任务委派给成员。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => void importExpert(event.target.files?.[0])}
            />
            <button
              onClick={() => fileRef.current?.click()}
              className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-caption hover:bg-accent"
            >
              <Upload className="size-3.5" />导入专家
            </button>
            <button
              onClick={() => void load()}
              className="rounded-lg border border-border p-1.5 text-muted-foreground hover:bg-accent"
              title="刷新"
            >
              <RefreshCw className="size-3.5" />
            </button>
            {tab === "experts" ? (
              <button
                onClick={startCreate}
                className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground"
              >
                <Plus className="size-3.5" />新建专家
              </button>
            ) : tab === "teams" ? (
              <button
                onClick={startTeamCreate}
                className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground"
              >
                <Plus className="size-3.5" />新建团队
              </button>
            ) : null}
          </div>
        </div>

        <div className="mt-4 flex items-center gap-1 border-b border-border">
          <button
            onClick={() => setTab("experts")}
            className={cn(
              "flex items-center gap-1.5 border-b-2 px-3 py-2 text-caption transition-colors",
              tab === "experts" ? "border-brand text-brand" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <Users className="size-3.5" />专家 {experts.length}
          </button>
          <button
            onClick={() => setTab("teams")}
            className={cn(
              "flex items-center gap-1.5 border-b-2 px-3 py-2 text-caption transition-colors",
              tab === "teams" ? "border-brand text-brand" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <Network className="size-3.5" />团队 {teams.length}
          </button>
          <button
            onClick={() => setTab("market")}
            className={cn(
              "flex items-center gap-1.5 border-b-2 px-3 py-2 text-caption transition-colors",
              tab === "market" ? "border-brand text-brand" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <Store className="size-3.5" />市场
          </button>
        </div>

        {error && <div role="alert" className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}
        {notice && <div className="mt-4 rounded-lg border border-success/30 bg-success/5 px-3 py-2 text-body text-success">{notice}</div>}

        {tab === "experts" && editing && (
          <div className="mt-4 rounded-xl border border-border bg-background p-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-title font-semibold">{editingId ? `编辑「${draft.name || editingId}」` : "新建专家"}</h2>
              <span className="text-meta text-muted-foreground">保存后会重启引擎并注册为 expert-&lt;id&gt;</span>
            </div>
            {editingId && versions.length > 1 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
                <span>版本：</span>
                {versions.map((version) => (
                  <button
                    key={version.version}
                    type="button"
                    disabled={version.current || busy}
                    onClick={() => setPendingRollback(version)}
                    title={version.current ? "当前版本" : `回滚到 v${version.version}`}
                    className={cn(
                      "rounded-md border px-2 py-0.5",
                      version.current
                        ? "border-brand/40 bg-brand-soft text-brand"
                        : "border-border hover:bg-accent disabled:opacity-50",
                    )}
                  >
                    v{version.version}{version.current ? " · 当前" : ""}
                  </button>
                ))}
              </div>
            )}
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="text-caption text-muted-foreground">
                ID
                <input
                  value={draft.id}
                  disabled={Boolean(editingId)}
                  onChange={(event) => setDraft((prev) => ({ ...prev, id: event.target.value }))}
                  placeholder="gov-writing"
                  className={cn(INPUT_CLASS, "font-mono", editingId && "opacity-60")}
                />
              </label>
              <label className="text-caption text-muted-foreground">
                名称
                <input
                  value={draft.name}
                  onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
                  placeholder="公文写作专家"
                  className={INPUT_CLASS}
                />
              </label>
              <label className="text-caption text-muted-foreground">
                分类
                <select
                  value={draft.category}
                  onChange={(event) => setDraft((prev) => ({ ...prev, category: event.target.value }))}
                  className={INPUT_CLASS}
                >
                  {CATEGORIES.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
              <label className="text-caption text-muted-foreground">
                一句话描述
                <input
                  value={draft.description}
                  onChange={(event) => setDraft((prev) => ({ ...prev, description: event.target.value }))}
                  placeholder="按机关公文习惯起草、润色、校对材料"
                  className={INPUT_CLASS}
                />
              </label>
            </div>

            <label className="mt-3 block text-caption text-muted-foreground">
              人设与方法论
              <textarea
                value={draft.persona}
                onChange={(event) => setDraft((prev) => ({ ...prev, persona: event.target.value }))}
                rows={7}
                placeholder="你是谁、擅长什么、按什么方法工作、哪些事不做。"
                className={TEXTAREA_CLASS}
              />
            </label>

            <div className="mt-3">
              <div className="flex items-center justify-between">
                <p className="text-caption text-muted-foreground">领域知识（多文档，运行时按问题检索注入）</p>
                <div className="flex items-center gap-1">
                  <input
                    ref={knowledgeFileRef}
                    type="file"
                    accept=".md,.txt,.markdown,text/plain,text/markdown"
                    className="hidden"
                    onChange={(event) => void importKnowledge(event.target.files?.[0])}
                  />
                  <button
                    type="button"
                    onClick={() => knowledgeFileRef.current?.click()}
                    className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-meta hover:bg-accent"
                  >
                    <Upload className="size-3" />导入文件
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraft((prev) => ({ ...prev, knowledge: [...prev.knowledge, { name: "", content: "" }] }))}
                    className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-meta hover:bg-accent"
                  >
                    <Plus className="size-3" />添加文档
                  </button>
                </div>
              </div>
              <div className="mt-1.5 space-y-2">
                {draft.knowledge.map((doc, index) => (
                  <div key={index} className="rounded-lg border border-border p-2">
                    <div className="flex items-center gap-2">
                      <input
                        value={doc.name}
                        onChange={(event) => updateKnowledge(index, { name: event.target.value })}
                        placeholder={`知识文档 ${index + 1}`}
                        className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-caption outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setDraft((prev) => ({ ...prev, knowledge: prev.knowledge.filter((_, itemIndex) => itemIndex !== index) }))}
                        className="rounded-md p-1 text-muted-foreground hover:text-destructive"
                        title="删除文档"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                    <textarea
                      value={doc.content}
                      onChange={(event) => updateKnowledge(index, { content: event.target.value })}
                      rows={4}
                      placeholder="结构、规范、检查清单等。"
                      className={cn(TEXTAREA_CLASS, "mt-2")}
                    />
                  </div>
                ))}
                {draft.knowledge.length === 0 && <p className="text-meta text-muted-foreground">还没有知识文档。</p>}
              </div>
            </div>

            <label className="mt-3 block text-caption text-muted-foreground">
              交付规范
              <textarea
                value={draft.outputContract}
                onChange={(event) => setDraft((prev) => ({ ...prev, outputContract: event.target.value }))}
                rows={4}
                placeholder="先给结论，再给过程；列出待确认事项。"
                className={TEXTAREA_CLASS}
              />
            </label>

            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div>
                <p className="text-caption text-muted-foreground">绑定技能（内容会内置进专家提示词）</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {skills.map((skill) => {
                    const checked = draft.skills.includes(skill.name);
                    return (
                      <button
                        key={skill.name}
                        type="button"
                        onClick={() => toggleSkill(skill.name)}
                        className={cn(
                          "rounded-md border px-2 py-1 text-meta transition-colors",
                          checked ? "border-brand/40 bg-brand-soft text-brand" : "border-border text-muted-foreground hover:bg-accent",
                        )}
                        title={skill.enabled ? skill.description : `${skill.description}（技能已停用）`}
                      >
                        {skill.name}{skill.enabled ? "" : " · 停用"}
                      </button>
                    );
                  })}
                  {skills.length === 0 && <span className="text-meta text-muted-foreground">还没有可用技能。</span>}
                </div>
              </div>
              <div>
                <p className="text-caption text-muted-foreground">绑定 MCP（未绑定的 MCP 工具会被关闭）</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {mcpServers.map((server) => {
                    const checked = draft.mcpServers.includes(server.name);
                    return (
                      <button
                        key={server.name}
                        type="button"
                        onClick={() => toggleMcp(server.name)}
                        className={cn(
                          "rounded-md border px-2 py-1 text-meta transition-colors",
                          checked ? "border-brand/40 bg-brand-soft text-brand" : "border-border text-muted-foreground hover:bg-accent",
                        )}
                        title={`${server.name} · ${server.status}`}
                      >
                        {server.name}
                      </button>
                    );
                  })}
                  {mcpServers.length === 0 && <span className="text-meta text-muted-foreground">还没有配置 MCP server。</span>}
                </div>
              </div>
            </div>

            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="text-caption text-muted-foreground">
                允许工具（逗号分隔）
                <input
                  value={draft.allow}
                  onChange={(event) => setDraft((prev) => ({ ...prev, allow: event.target.value }))}
                  placeholder="read, write, edit, grep, glob"
                  className={cn(INPUT_CLASS, "font-mono")}
                />
              </label>
              <label className="text-caption text-muted-foreground">
                禁用工具（逗号分隔）
                <input
                  value={draft.deny}
                  onChange={(event) => setDraft((prev) => ({ ...prev, deny: event.target.value }))}
                  placeholder="bash"
                  className={cn(INPUT_CLASS, "font-mono")}
                />
              </label>
              <label className="text-caption text-muted-foreground">
                模型
                <select
                  value={draft.modelKey}
                  onChange={(event) => setDraft((prev) => ({ ...prev, modelKey: event.target.value }))}
                  className={INPUT_CLASS}
                >
                  <option value="">跟随默认模型</option>
                  {models.map((item) => {
                    const key = `${item.providerID}/${item.modelID}`;
                    return <option key={key} value={key}>{item.modelName} · {item.providerName}</option>;
                  })}
                </select>
              </label>
              <label className="flex items-end gap-2 pb-2 text-caption text-muted-foreground">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => setDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
                />
                保存后启用
              </label>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => {
                  setEditing(false);
                  setEditingId(null);
                  setError(null);
                }}
                className="rounded-lg border border-border px-3 py-1.5 text-caption"
              >
                取消
              </button>
              <button
                disabled={busy}
                onClick={() => void save()}
                className="rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground disabled:opacity-50"
              >
                {busy ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        )}

        {tab === "teams" && teamEditing && (
          <div className="mt-4 rounded-xl border border-border bg-background p-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-title font-semibold">{teamEditingId ? `编辑团队「${teamDraft.name || teamEditingId}」` : "新建团队"}</h2>
              <span className="text-meta text-muted-foreground">负责人 + 成员；停用的成员不会参与团队</span>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="text-caption text-muted-foreground">
                ID
                <input
                  value={teamDraft.id}
                  disabled={Boolean(teamEditingId)}
                  onChange={(event) => setTeamDraft((prev) => ({ ...prev, id: event.target.value }))}
                  placeholder="content-team"
                  className={cn(INPUT_CLASS, "font-mono", teamEditingId && "opacity-60")}
                />
              </label>
              <label className="text-caption text-muted-foreground">
                名称
                <input
                  value={teamDraft.name}
                  onChange={(event) => setTeamDraft((prev) => ({ ...prev, name: event.target.value }))}
                  placeholder="内容生产团队"
                  className={INPUT_CLASS}
                />
              </label>
              <label className="text-caption text-muted-foreground">
                分类
                <select
                  value={teamDraft.category}
                  onChange={(event) => setTeamDraft((prev) => ({ ...prev, category: event.target.value }))}
                  className={INPUT_CLASS}
                >
                  {CATEGORIES.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
              <label className="text-caption text-muted-foreground">
                负责人
                <select
                  value={teamDraft.leaderExpertId}
                  onChange={(event) => setTeamDraft((prev) => ({ ...prev, leaderExpertId: event.target.value }))}
                  className={INPUT_CLASS}
                >
                  <option value="">选择负责人</option>
                  {experts.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}{item.enabled ? "" : "（已停用）"}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="mt-3 block text-caption text-muted-foreground">
              描述
              <input
                value={teamDraft.description}
                onChange={(event) => setTeamDraft((prev) => ({ ...prev, description: event.target.value }))}
                className={INPUT_CLASS}
              />
            </label>
            <div className="mt-3">
              <p className="text-caption text-muted-foreground">团队成员（负责人会自动排除）</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {experts.filter((item) => item.id !== teamDraft.leaderExpertId).map((item) => {
                  const checked = teamDraft.memberExpertIds.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setTeamDraft((prev) => ({
                        ...prev,
                        memberExpertIds: checked
                          ? prev.memberExpertIds.filter((id) => id !== item.id)
                          : [...prev.memberExpertIds, item.id],
                      }))}
                      className={cn(
                        "rounded-md border px-2 py-1 text-meta transition-colors",
                        checked ? "border-brand/40 bg-brand-soft text-brand" : "border-border text-muted-foreground hover:bg-accent",
                      )}
                    >
                      {item.name}{item.enabled ? "" : " · 停用"}
                    </button>
                  );
                })}
              </div>
            </div>
            <label className="mt-3 block text-caption text-muted-foreground">
              团队约定
              <textarea
                value={teamDraft.instructions}
                onChange={(event) => setTeamDraft((prev) => ({ ...prev, instructions: event.target.value }))}
                rows={5}
                placeholder="负责人如何拆任务、成员如何交付、最终如何汇总。"
                className={TEXTAREA_CLASS}
              />
            </label>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => {
                  setTeamEditing(false);
                  setTeamEditingId(null);
                  setError(null);
                }}
                className="rounded-lg border border-border px-3 py-1.5 text-caption"
              >
                取消
              </button>
              <button
                disabled={busy}
                onClick={() => void saveTeam()}
                className="rounded-lg bg-primary px-3 py-1.5 text-caption text-primary-foreground disabled:opacity-50"
              >
                {busy ? "保存中…" : "保存团队"}
              </button>
            </div>
          </div>
        )}

        {preview && tab === "experts" && (
          <div className="mt-4 rounded-xl border border-border bg-muted/20 p-4">
            <div className="flex items-center justify-between gap-3">
              <p className="text-caption text-muted-foreground">
                解析后的 Agent 配置：<span className="font-mono text-foreground">{preview.agentName}</span>
              </p>
              <button onClick={() => setPreview(null)} className="text-caption text-muted-foreground hover:text-foreground">关闭</button>
            </div>
            <pre className="mt-2 max-h-[360px] overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background p-3 text-caption leading-relaxed">{preview.prompt}</pre>
          </div>
        )}

        {tab === "market" && <ExpertMarketSection experts={experts} onChanged={refreshExperts} />}

        {tab === "experts" ? (
          <div className="mt-5 grid gap-3 md:grid-cols-2">
            {experts.map((summary) => {
              const usage = expertUsageFor(summary);
              return (
                <div key={summary.id} className="flex flex-col rounded-xl border border-border bg-background p-4">
                  <div className="flex items-start gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-body font-semibold text-brand">
                      {summary.name.slice(0, 1)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body font-semibold">
                        {summary.name}
                        <span className="ml-1.5 text-meta font-normal text-muted-foreground">v{summary.version}</span>
                        {summary.id === currentExpert && <span className="ml-2 rounded bg-brand-soft px-1 text-meta text-brand">当前</span>}
                      </p>
                      <p className="mt-1 line-clamp-2 text-caption text-muted-foreground">{summary.description || "（无描述）"}</p>
                    </div>
                    <button
                      onClick={() => void toggle(summary)}
                      className={cn("shrink-0 rounded-md px-1.5 py-1 text-meta", summary.enabled ? "text-success" : "text-muted-foreground")}
                      title={summary.enabled ? "停用" : "启用"}
                    >
                      {summary.enabled ? "启用" : "停用"}
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5 text-meta text-muted-foreground">
                    <span className="rounded border border-border px-1.5 py-0.5">{CATEGORIES.find(([value]) => value === summary.category)?.[1] ?? summary.category}</span>
                    <span className="rounded border border-border px-1.5 py-0.5">{sourceLabel(summary.source)}</span>
                    <span className="rounded border border-border px-1.5 py-0.5">技能 {summary.skillCount}</span>
                    <span className="rounded border border-border px-1.5 py-0.5">工具 {summary.toolCount}</span>
                    <span className="rounded border border-border px-1.5 py-0.5">{usageText(usage?.runs ?? 0, usage?.lastUsedAt ?? null, usage?.cost ?? 0, usage?.tokens ?? 0)}</span>
                  </div>
                  <div className="mt-3 flex items-center gap-1 border-t border-border/60 pt-2">
                    <button
                      onClick={() => use(summary)}
                      disabled={!summary.enabled}
                      title="新建会话并使用该专家"
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-caption text-brand hover:bg-brand-soft disabled:opacity-40"
                    >
                      <Play className="size-3.5" />使用
                    </button>
                    <button onClick={() => void showPreview(summary)} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent" title="预览最终提示词">
                      <Eye className="size-3.5" />
                    </button>
                    <button onClick={() => void startEdit(summary)} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent" title="编辑">
                      <Pencil className="size-3.5" />
                    </button>
                    <button onClick={() => void exportExpert(summary)} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent" title="导出 JSON">
                      <Download className="size-3.5" />
                    </button>
                    <button onClick={() => setPendingDelete(summary)} className="ml-auto rounded-md p-1.5 text-muted-foreground hover:text-destructive" title="删除">
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
            {!loaded && experts.length === 0 && <LoadingState label="正在读取专家库…" />}
            {loaded && experts.length === 0 && (
              <EmptyState
                icon={Users}
                title="还没有专家"
                description="点击「新建专家」创建一个角色包，或从 JSON 导入。"
                className="md:col-span-2"
              />
            )}
          </div>
        ) : tab === "teams" ? (
          <div className="mt-5 grid gap-3 md:grid-cols-2">
            {teams.map((team) => {
              const usage = teamUsageFor(team);
              return (
                <div key={team.id} className="flex flex-col rounded-xl border border-border bg-background p-4">
                  <div className="flex items-start gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-body font-semibold text-brand">
                      {team.name.slice(0, 1)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body font-semibold">
                        {team.name}
                        <span className="ml-1.5 text-meta font-normal text-muted-foreground">v{team.version}</span>
                        {team.id === currentTeam && <span className="ml-2 rounded bg-brand-soft px-1 text-meta text-brand">当前</span>}
                      </p>
                      <p className="mt-1 line-clamp-2 text-caption text-muted-foreground">{team.description || "（无描述）"}</p>
                    </div>
                    <button
                      onClick={() => void toggleTeam(team)}
                      className={cn("shrink-0 rounded-md px-1.5 py-1 text-meta", team.enabled ? "text-success" : "text-muted-foreground")}
                    >
                      {team.enabled ? "启用" : "停用"}
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5 text-meta text-muted-foreground">
                    <span className="rounded border border-border px-1.5 py-0.5">负责人 {team.leaderName ?? team.leaderExpertId}</span>
                    <span className="rounded border border-border px-1.5 py-0.5">成员 {team.memberNames?.join("、") || "无"}</span>
                    <span className="rounded border border-border px-1.5 py-0.5">{usageText(usage?.runs ?? 0, usage?.lastUsedAt ?? null, usage?.cost ?? 0, usage?.tokens ?? 0)}</span>
                  </div>
                  <div className="mt-3 flex items-center gap-1 border-t border-border/60 pt-2">
                    <button
                      onClick={() => useTeam(team)}
                      disabled={!team.enabled}
                      title="新建会话并使用该团队"
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-caption text-brand hover:bg-brand-soft disabled:opacity-40"
                    >
                      <Play className="size-3.5" />使用
                    </button>
                    <button onClick={() => startTeamEdit(team)} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent" title="编辑">
                      <Pencil className="size-3.5" />
                    </button>
                    <button onClick={() => setPendingTeamDelete(team)} className="ml-auto rounded-md p-1.5 text-muted-foreground hover:text-destructive" title="删除">
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
            {loaded && teams.length === 0 && (
              <EmptyState
                icon={Network}
                title="还没有团队"
                description="点击「新建团队」，选一个负责人和若干成员，负责人会在任务中委派子任务。"
                className="md:col-span-2"
              />
            )}
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={pendingRollback !== null}
        title="回滚这个专家？"
        description={
          pendingRollback
            ? `当前定义会切回 v${pendingRollback.version}，现有版本快照不会删除；保存后引擎会重启。`
            : undefined
        }
        confirmLabel="回滚"
        onConfirm={() => { if (pendingRollback) void rollback(pendingRollback); }}
        onCancel={() => setPendingRollback(null)}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        tone="danger"
        title="删除这个专家？"
        description={
          pendingDelete
            ? `「${pendingDelete.name}」的定义和版本快照会从本地移除，正在使用它的会话会退回默认 Agent，且无法撤销。`
            : undefined
        }
        confirmLabel="删除专家"
        onConfirm={() => { if (pendingDelete) void remove(pendingDelete); }}
        onCancel={() => setPendingDelete(null)}
      />
      <ConfirmDialog
        open={pendingTeamDelete !== null}
        tone="danger"
        title="删除这个团队？"
        description={
          pendingTeamDelete
            ? `「${pendingTeamDelete.name}」的团队定义会移除，专家本身不受影响。`
            : undefined
        }
        confirmLabel="删除团队"
        onConfirm={() => { if (pendingTeamDelete) void removeTeam(pendingTeamDelete); }}
        onCancel={() => setPendingTeamDelete(null)}
      />
    </div>
  );
}
