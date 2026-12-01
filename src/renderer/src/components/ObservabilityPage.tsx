import { useEffect, useState } from "react";
import { Activity, Gauge, Server, Wallet } from "lucide-react";
import type { MetricsSnapshot } from "@/lib/runtime-types";
import { useRuntime } from "@/store/runtime-store";

export function ObservabilityPage() {
  const [metrics, setMetrics] = useState<MetricsSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tasksById = useRuntime((state) => state.tasks);
  const tasks = Object.values(tasksById).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);

  useEffect(() => {
    const load = () => window.agent.getMetrics().then(setMetrics).catch((err) => setError(err instanceof Error ? err.message : String(err)));
    void load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[900px] px-8 py-6">
        <h1 className="text-[17px] font-semibold tracking-tight">运行可观测性</h1>
        <p className="mb-5 mt-1 text-[12.5px] text-muted-foreground">请求、延迟、重试、sidecar 健康与预算账本。</p>
        {error && <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive">{error}</div>}
        {metrics && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card icon={Activity} label="请求" value={metrics.requests} hint={`${metrics.errors} 错误 · ${metrics.retries} 重试`} />
              <Card icon={Gauge} label="P95 延迟" value={`${metrics.p95LatencyMs} ms`} hint="最近请求窗口" />
              <Card icon={Server} label="活跃任务" value={metrics.activeTasks} hint={`${metrics.sidecars.length} 个 sidecar`} />
              <Card icon={Wallet} label="费用" value={`$${metrics.budget.costUsed.toFixed(3)}`} hint={`${metrics.budget.tokensUsed} tokens`} />
            </div>
            <div className="mt-5 overflow-hidden rounded-xl border border-border">
              {metrics.sidecars.map((sidecar) => (
                <div key={sidecar.projectId} className="flex items-center gap-3 border-b border-border px-4 py-3 last:border-b-0">
                  <Server className="size-4 text-brand" /><span className="min-w-0 flex-1 truncate font-mono text-[12px]">{sidecar.projectId}</span><span className="text-[11px] text-muted-foreground">{sidecar.state}</span><span className="font-mono text-[10.5px] text-muted-foreground">restart {sidecar.restartCount}</span>
                </div>
              ))}
            </div>
          </>
        )}

        <div className="mt-5 overflow-hidden rounded-xl border border-border">
          <div className="border-b border-border px-4 py-3 text-[13px] font-medium">最近任务</div>
          {tasks.map((task) => (
            <div key={task.id} className="flex items-center gap-3 border-b border-border px-4 py-2.5 text-[12px] last:border-b-0">
              <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
              <span className="shrink-0 text-muted-foreground">{task.status}</span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{task.plan.filter((step) => step.status === "completed" || step.status === "skipped").length}/{task.plan.length} 步</span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">${task.usage.cost.toFixed(3)}</span>
              <span className="w-20 shrink-0 text-right font-mono text-[11px] text-muted-foreground">{Math.round(task.usage.durationMs / 1000)}s</span>
            </div>
          ))}
          {tasks.length === 0 && <div className="px-4 py-8 text-center text-[12px] text-muted-foreground">暂无任务记录</div>}
        </div>
      </div>
    </div>
  );
}

function Card({ icon: Icon, label, value, hint }: { icon: typeof Activity; label: string; value: string | number; hint: string }) {
  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="flex items-center gap-2 text-[11.5px] text-muted-foreground"><Icon className="size-3.5" />{label}</div>
      <div className="mt-2 text-[20px] font-semibold tabular-nums">{value}</div>
      <div className="mt-1 text-[10.5px] text-muted-foreground">{hint}</div>
    </div>
  );
}
