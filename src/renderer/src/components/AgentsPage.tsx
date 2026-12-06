import { useEffect, useState } from "react";
import { Bot, GitBranch, StopCircle, ExternalLink } from "lucide-react";
import { EmptyState, LoadingState } from "@/components/EmptyState";
import { useApp } from "@/store/app-store";
import { useRuntime } from "@/store/runtime-store";
import { TASK_STATUS_LABELS, labelOf } from "@/lib/labels";
import type { SubagentInfo, SubagentRun } from "@/lib/runtime-types";

export function AgentsPage() {
  const sessionId = useApp((s) => s.sessionId);
  const projectId = useApp((s) => s.projectId);
  const openSessionIn = useApp((s) => s.openSessionIn);
  const runtimeRuns = useRuntime((s) => s.subagents);
  const [agents, setAgents] = useState<SubagentInfo[]>([]);
  const [runs, setRuns] = useState<SubagentRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [agentName, setAgentName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const [nextAgents, nextRuns] = await Promise.all([window.agent.listSubagents(), window.agent.listSubagentRuns()]);
      setAgents(nextAgents);
      setRuns(nextRuns);
      setAgentName((prev) => prev || nextAgents[0]?.name || "");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    const values = Object.values(runtimeRuns);
    if (values.length) setRuns(values.sort((a, b) => b.createdAt - a.createdAt));
  }, [runtimeRuns]);

  const delegate = async () => {
    if (!sessionId || !agentName || !prompt.trim()) return;
    try {
      const run = await window.agent.delegateTask({ parentSessionId: sessionId, agentName, prompt: prompt.trim() });
      setRuns((prev) => [run, ...prev]);
      setPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[900px] px-8 py-6">
        <h1 className="text-display font-semibold tracking-tight">子 Agent</h1>
        <p className="mb-5 mt-1 text-body text-muted-foreground">委派独立任务，查看子会话并汇总成本。</p>
        {error && <div className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}

        <div className="rounded-xl border border-border bg-background p-4">
          <div className="mb-2 flex items-center gap-2 text-body font-medium"><GitBranch className="size-4 text-brand" />委派任务</div>
          <select value={agentName} onChange={(e) => setAgentName(e.target.value)} className="mb-2 w-full rounded-lg border border-border bg-background px-3 py-2 text-body outline-none">
            {agents.map((agent) => <option key={agent.name} value={agent.name}>{agent.name} — {agent.description ?? "子 Agent"}</option>)}
          </select>
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} placeholder="子任务目标与交付要求" className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-body outline-none focus:border-brand/50" />
          <div className="mt-2 text-right"><button disabled={!sessionId || !agentName || !prompt.trim()} onClick={() => void delegate()} className="rounded-lg bg-primary px-3 py-1.5 text-body text-primary-foreground disabled:opacity-40">开始委派</button></div>
        </div>

        <div className="mt-5 space-y-2">
          {runs.map((run) => (
            <div key={run.id} className="flex items-start gap-3 rounded-xl border border-border bg-background p-3">
              <Bot className="mt-0.5 size-4 shrink-0 text-brand" />
              <div className="min-w-0 flex-1"><div className="flex items-center gap-2 text-body"><span className="font-mono font-medium">{run.agentName}</span><span className="text-meta text-muted-foreground">{labelOf(TASK_STATUS_LABELS, run.status)}</span>{run.childSessionId && projectId && <button onClick={() => void openSessionIn(projectId, run.childSessionId)} className="ml-auto flex items-center gap-1 text-meta text-brand hover:underline">查看子会话<ExternalLink className="size-3" /></button>}</div><p className="mt-1 line-clamp-2 text-caption text-muted-foreground">{run.prompt}</p><div className="mt-1.5 text-meta text-muted-foreground">{run.usage.tokens} tokens · ${run.usage.cost.toFixed(3)}</div></div>
              {!["succeeded", "failed", "cancelled"].includes(run.status) && (
                <button
                  title="取消"
                  onClick={async () => {
                    const updated = await window.agent.cancelSubagent(run.id);
                    setRuns((prev) => prev.map((item) => item.id === run.id ? updated : item));
                  }}
                  className="rounded-md p-1 text-muted-foreground hover:text-destructive"
                >
                  <StopCircle className="size-3.5" />
                </button>
              )}
            </div>
          ))}
          {!loaded && runs.length === 0 && <LoadingState label="正在读取子 Agent 运行…" />}
          {loaded && !error && runs.length === 0 && (
            <EmptyState
              icon={Bot}
              title="还没有子 Agent 运行"
              description="在上方选择子 Agent、写清交付要求后开始委派；每一次运行都会带着成本记录留在这里。"
            />
          )}
        </div>
      </div>
    </div>
  );
}
