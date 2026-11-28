import { useEffect, useState } from "react";
import { Pause, Play, Plus, StopCircle, Trash2 } from "lucide-react";
import { useApp } from "@/store/app-store";
import { useRuntime } from "@/store/runtime-store";
import { taskProgress } from "@/lib/selectors";
import type { TaskRecord } from "@/lib/runtime-types";
import { cn } from "@/lib/utils";

const STATUS_LABEL: Record<TaskRecord["status"], string> = {
  queued: "排队中",
  planning: "规划中",
  running: "运行中",
  waiting_permission: "等待权限",
  paused: "已暂停",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export function TasksPage() {
  const projectId = useApp((s) => s.projectId);
  const runtimeTasks = useRuntime((s) => s.tasks);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [maxCost, setMaxCost] = useState("2");
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      setTasks(await window.agent.listTasks());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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

  const act = async (id: string, action: "pause" | "resume" | "cancel" | "delete", confirmRecovery = false) => {
    try {
      if (action === "delete") {
        if (!window.confirm("删除任务及其执行记录？此操作不可恢复。")) return;
        await window.agent.deleteTask(id);
      }
      else {
        const task = action === "pause"
          ? await window.agent.pauseTask(id)
          : action === "resume"
            ? await window.agent.resumeTask(id, confirmRecovery)
            : await window.agent.cancelTask(id);
        setTasks((prev) => prev.map((item) => item.id === id ? task : item));
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const current = tasks.find((task) => task.id === selected) ?? tasks[0];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[980px] px-8 py-6">
        <h1 className="text-[17px] font-semibold tracking-tight">自主任务</h1>
        <p className="mb-5 mt-1 text-[12.5px] text-muted-foreground">围绕目标持续执行，步骤、预算与恢复点都可审计。</p>
        {error && <div className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive">{error}</div>}

        <div className="mb-6 rounded-xl border border-border bg-background p-4">
          <div className="mb-2 flex items-center gap-2 text-[13px] font-medium"><Plus className="size-4 text-brand" />新建任务</div>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="任务标题" className="mb-2 w-full rounded-lg border border-border bg-background px-3 py-2 text-[13px] outline-none focus:border-brand/50" />
          <textarea value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="目标与完成条件" rows={3} className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-[13px] leading-relaxed outline-none focus:border-brand/50" />
          <div className="mt-2 flex items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-[12px] text-muted-foreground">费用上限 $<input value={maxCost} onChange={(e) => setMaxCost(e.target.value)} type="number" min="0" step="0.5" className="w-20 rounded-md border border-border bg-background px-2 py-1 outline-none" /></label>
            <button disabled={!projectId || !title.trim() || !goal.trim()} onClick={() => void create()} className="rounded-lg bg-primary px-3 py-1.5 text-[12.5px] text-primary-foreground disabled:opacity-40">创建并运行</button>
          </div>
        </div>

        <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
          <div className="space-y-2">
            {tasks.map((task) => {
              const progress = taskProgress(task);
              return (
                <button key={task.id} onClick={() => setSelected(task.id)} className={cn("w-full rounded-xl border p-3 text-left transition-colors", current?.id === task.id ? "border-brand/40 bg-brand-soft/30" : "border-border bg-background hover:bg-accent/40")}>
                  <div className="flex items-center justify-between gap-2"><span className="truncate text-[13px] font-medium">{task.title}</span><span className="shrink-0 text-[10.5px] text-muted-foreground">{STATUS_LABEL[task.status]}</span></div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-brand" style={{ width: `${progress.percent}%` }} /></div>
                  <div className="mt-1.5 flex justify-between text-[10.5px] text-muted-foreground"><span>{progress.completed}/{progress.total} 步</span><span>${task.usage.cost.toFixed(3)}</span></div>
                </button>
              );
            })}
            {tasks.length === 0 && <div className="rounded-xl border border-dashed border-border py-10 text-center text-[12.5px] text-muted-foreground">还没有自主任务</div>}
          </div>

          {current && (
            <div className="rounded-xl border border-border bg-background p-4">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1"><h2 className="text-[14px] font-semibold">{current.title}</h2><p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted-foreground">{current.goal}</p></div>
                <div className="flex gap-1">
                  {current.requiresRecoveryConfirmation && <button title="确认非幂等步骤恢复" onClick={() => void act(current.id, "resume", true)} className="rounded-md border border-amber-500/40 px-2 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">确认恢复</button>}
                  {current.status === "paused" && <button title="继续" onClick={() => void act(current.id, "resume")} className="rounded-md border border-border p-1.5"><Play className="size-3.5" /></button>}
                  {["queued", "planning", "running", "waiting_permission"].includes(current.status) && <button title="暂停" onClick={() => void act(current.id, "pause")} className="rounded-md border border-border p-1.5"><Pause className="size-3.5" /></button>}
                  {!["succeeded", "failed", "cancelled"].includes(current.status) && <button title="取消" onClick={() => void act(current.id, "cancel")} className="rounded-md border border-border p-1.5"><StopCircle className="size-3.5" /></button>}
                  <button title="删除" onClick={() => void act(current.id, "delete")} className="rounded-md border border-border p-1.5 text-destructive"><Trash2 className="size-3.5" /></button>
                </div>
              </div>
              <div className="mt-4 space-y-2">
                {current.plan.map((step, index) => (
                  <div key={step.id} className="rounded-lg border border-border/70 px-3 py-2">
                    <div className="flex items-center gap-2 text-[12.5px]"><span className="font-mono text-[10.5px] text-muted-foreground">{index + 1}</span><span className="flex-1">{step.title}</span><span className="text-[10.5px] text-muted-foreground">{step.status}</span></div>
                    {step.error && <p className="mt-1 text-[11.5px] text-destructive">{step.error}</p>}
                  </div>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap gap-4 border-t border-border pt-3 text-[11px] text-muted-foreground">
                <span>Token {current.usage.tokens}</span><span>费用 ${current.usage.cost.toFixed(3)}</span><span>耗时 {Math.round(current.usage.durationMs / 1000)}s</span><span>计划 v{current.planVersion}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
