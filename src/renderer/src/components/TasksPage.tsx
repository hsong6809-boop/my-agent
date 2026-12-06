import { useEffect, useState } from "react";
import { ListTodo, Pause, Play, Plus, StopCircle, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState, LoadingState } from "@/components/EmptyState";
import { useApp } from "@/store/app-store";
import { useRuntime } from "@/store/runtime-store";
import { taskProgress } from "@/lib/selectors";
import { STEP_STATUS_LABELS, TASK_STATUS_LABELS, VERIFICATION_STATUS_LABELS, labelOf } from "@/lib/labels";
import type { TaskRecord } from "@/lib/runtime-types";
import { cn } from "@/lib/utils";

export function TasksPage() {
  const projectId = useApp((s) => s.projectId);
  const runtimeTasks = useRuntime((s) => s.tasks);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<TaskRecord | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [acceptance, setAcceptance] = useState("目标已达成，产物可验证，并通过必要检查。");
  const [maxCost, setMaxCost] = useState("2");
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      setTasks(await window.agent.listTasks());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    const values = Object.values(runtimeTasks);
    if (values.length) setTasks(values.sort((a, b) => b.createdAt - a.createdAt));
  }, [runtimeTasks]);

  const create = async () => {
    if (!projectId || !title.trim() || !goal.trim()) return;
    try {
      const task = await window.agent.createTask({
        projectId,
        title: title.trim(),
        goal: goal.trim(),
        acceptanceCriteria: acceptance.split("\n").map((item) => item.trim()).filter(Boolean),
        maxReplans: 1,
        budget: { maxCost: Number(maxCost) || undefined },
      });
      setTasks((prev) => [task, ...prev]);
      setSelected(task.id);
      setTitle("");
      setGoal("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const act = async (id: string, action: "pause" | "resume" | "cancel", confirmRecovery = false) => {
    try {
      const task = action === "pause"
        ? await window.agent.pauseTask(id)
        : action === "resume"
          ? await window.agent.resumeTask(id, confirmRecovery)
          : await window.agent.cancelTask(id);
      setTasks((prev) => prev.map((item) => item.id === id ? task : item));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (task: TaskRecord) => {
    setPendingDelete(null);
    try {
      await window.agent.deleteTask(task.id);
      setTasks((prev) => prev.filter((item) => item.id !== task.id));
      setSelected((prev) => (prev === task.id ? null : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const current = tasks.find((task) => task.id === selected) ?? tasks[0];

  const decide = async (action: "approve" | "reject", response: "once" | "always" = "once") => {
    if (!current?.checkpoint.pendingPermission) return;
    try {
      const task = await window.agent.decideTask(current.id, action, {
        permissionId: current.checkpoint.pendingPermission.id,
        response,
      });
      setTasks((prev) => prev.map((item) => item.id === task.id ? task : item));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[980px] px-8 py-6">
        <h1 className="text-display font-semibold tracking-tight">自主任务</h1>
        <p className="mb-5 mt-1 text-body text-muted-foreground">围绕目标持续执行，步骤、预算与恢复点都可审计。</p>
        {error && <div className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}

        <div className="mb-6 rounded-xl border border-border bg-background p-4">
          <div className="mb-2 flex items-center gap-2 text-body font-medium"><Plus className="size-4 text-brand" />新建任务</div>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="任务标题" className="mb-2 w-full rounded-lg border border-border bg-background px-3 py-2 text-body outline-none focus:border-brand/50" />
          <textarea value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="目标与完成条件" rows={3} className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-body leading-relaxed outline-none focus:border-brand/50" />
          <textarea value={acceptance} onChange={(e) => setAcceptance(e.target.value)} placeholder="验收标准，每行一条" rows={2} className="mt-2 w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-body leading-relaxed outline-none focus:border-brand/50" />
          <div className="mt-2 flex items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-caption text-muted-foreground">费用上限 $<input value={maxCost} onChange={(e) => setMaxCost(e.target.value)} type="number" min="0" step="0.5" className="w-20 rounded-md border border-border bg-background px-2 py-1 outline-none" /></label>
            <button disabled={!projectId || !title.trim() || !goal.trim()} onClick={() => void create()} className="rounded-lg bg-primary px-3 py-1.5 text-body text-primary-foreground disabled:opacity-40">创建并运行</button>
          </div>
        </div>

        <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
          <div className="space-y-2">
            {tasks.map((task) => {
              const progress = taskProgress(task);
              return (
                <button key={task.id} onClick={() => setSelected(task.id)} className={cn("w-full rounded-xl border p-3 text-left transition-colors", current?.id === task.id ? "border-brand/40 bg-brand-soft/30" : "border-border bg-background hover:bg-accent/40")}>
                  <div className="flex items-center justify-between gap-2"><span className="truncate text-body font-medium">{task.title}</span><span className="shrink-0 text-meta text-muted-foreground">{labelOf(TASK_STATUS_LABELS, task.status)}</span></div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-brand" style={{ width: `${progress.percent}%` }} /></div>
                  <div className="mt-1.5 flex justify-between text-meta text-muted-foreground"><span>{progress.completed}/{progress.total} 步</span><span>${task.usage.cost.toFixed(3)}</span></div>
                </button>
              );
            })}
            {!loaded && tasks.length === 0 && <LoadingState label="正在读取自主任务…" />}
            {loaded && !error && tasks.length === 0 && (
              <EmptyState
                icon={ListTodo}
                title="还没有自主任务"
                description="在上方填写任务标题、目标与验收标准，创建后会持续执行并保留恢复点。"
              />
            )}
          </div>

          {current && (
            <div className="rounded-xl border border-border bg-background p-4">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1"><h2 className="text-title font-semibold">{current.title}</h2><p className="mt-1 whitespace-pre-wrap text-body leading-relaxed text-muted-foreground">{current.goal}</p></div>
                <div className="flex gap-1">
                  {current.requiresRecoveryConfirmation && <button title="确认非幂等步骤恢复" onClick={() => void act(current.id, "resume", true)} className="rounded-md border border-warning/40 px-2 py-1.5 text-caption text-warning dark:text-warning">确认恢复</button>}
                  {current.status === "paused" && <button title="继续" onClick={() => void act(current.id, "resume")} className="rounded-md border border-border p-1.5"><Play className="size-3.5" /></button>}
                  {["queued", "planning", "running", "waiting_permission"].includes(current.status) && <button title="暂停" onClick={() => void act(current.id, "pause")} className="rounded-md border border-border p-1.5"><Pause className="size-3.5" /></button>}
                  {!["succeeded", "failed", "cancelled"].includes(current.status) && <button title="取消" onClick={() => void act(current.id, "cancel")} className="rounded-md border border-border p-1.5"><StopCircle className="size-3.5" /></button>}
                  <button title="删除" onClick={() => setPendingDelete(current)} className="rounded-md border border-border p-1.5 text-destructive"><Trash2 className="size-3.5" /></button>
                </div>
              </div>
              {current.checkpoint.pendingPermission && (
                <div className="mt-4 rounded-lg border border-warning/40 bg-warning/10 p-3">
                  <div className="text-body font-medium text-warning dark:text-warning">
                    等待授权：{current.checkpoint.pendingPermission.permission ?? "工具调用"}
                  </div>
                  {current.checkpoint.pendingPermission.patterns?.length ? (
                    <div className="mt-1 space-y-0.5 font-mono text-caption text-warning dark:text-warning">
                      {current.checkpoint.pendingPermission.patterns.slice(0, 4).map((pattern, index) => <div key={index} className="truncate">{pattern}</div>)}
                    </div>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button onClick={() => void decide("approve", "once")} className="rounded-md bg-warning px-2.5 py-1 text-caption text-warning-foreground">允许一次</button>
                    <button onClick={() => void decide("approve", "always")} className="rounded-md border border-warning/50 px-2.5 py-1 text-caption text-warning dark:text-warning">总是允许</button>
                    <button onClick={() => void decide("reject")} className="rounded-md border border-border px-2.5 py-1 text-caption">拒绝</button>
                  </div>
                </div>
              )}

              {current.checkpoint.verification && (
                <div className="mt-4 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-caption">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">结果验收</span>
                    <span className="text-muted-foreground">{labelOf(VERIFICATION_STATUS_LABELS, current.checkpoint.verification.status)} · 第 {current.checkpoint.verification.attempt} 次</span>
                  </div>
                  {current.checkpoint.verification.summary && <p className="mt-1 text-muted-foreground">{current.checkpoint.verification.summary}</p>}
                  {current.checkpoint.verification.checks?.length ? (
                    <ul className="mt-1 space-y-1 text-muted-foreground">
                      {current.checkpoint.verification.checks.map((check, index) => (
                        <li key={index} className={check.passed ? "text-success dark:text-success" : "text-destructive"}>
                          {check.passed ? "通过" : "未通过"}：{check.criterion} — {check.evidence}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {current.checkpoint.verification.evidence?.length ? (
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                      {current.checkpoint.verification.evidence.map((item, index) => <li key={index}>{item}</li>)}
                    </ul>
                  ) : null}
                  {current.checkpoint.verification.issues?.length ? (
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-destructive">
                      {current.checkpoint.verification.issues.map((issue, index) => <li key={index}>{issue}</li>)}
                    </ul>
                  ) : null}
                </div>
              )}

              {current.acceptanceCriteria.length > 0 && (
                <div className="mt-4 text-caption">
                  <div className="font-medium">验收标准</div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                    {current.acceptanceCriteria.map((criterion, index) => <li key={index}>{criterion}</li>)}
                  </ul>
                </div>
              )}

              <div className="mt-4 space-y-2">
                {current.plan.map((step, index) => (
                  <div key={step.id} className="rounded-lg border border-border/70 px-3 py-2">
                    <div className="flex items-center gap-2 text-body"><span className="font-mono text-meta text-muted-foreground">{index + 1}</span><span className="flex-1">{step.title}</span><span className="text-meta text-muted-foreground">{labelOf(STEP_STATUS_LABELS, step.status)}</span></div>
                    {step.error && <p className="mt-1 text-caption text-destructive">{step.error}</p>}
                    {step.result && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-caption text-muted-foreground">查看步骤结果</summary>
                        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 text-caption">{step.result}</pre>
                      </details>
                    )}
                  </div>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap gap-4 border-t border-border pt-3 text-caption text-muted-foreground">
                <span>Token {current.usage.tokens}</span><span>费用 ${current.usage.cost.toFixed(3)}</span><span>耗时 {Math.round(current.usage.durationMs / 1000)}s</span><span>计划 v{current.planVersion}</span><span>重规划 {current.checkpoint.replanCount ?? 0}/{current.maxReplans}</span>
              </div>
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        tone="danger"
        title="删除这个自主任务？"
        description={
          pendingDelete
            ? `「${pendingDelete.title}」的任务定义、执行记录、恢复点与已用预算记录都会被永久删除，无法撤销。`
            : undefined
        }
        confirmLabel="删除任务"
        onConfirm={() => { if (pendingDelete) void remove(pendingDelete); }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
