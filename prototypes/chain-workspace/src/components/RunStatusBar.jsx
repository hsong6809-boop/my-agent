import { Bot, CheckCircle2, CircleDollarSign, Clock3, Cpu, ShieldCheck } from "lucide-react";

export function RunStatusBar({ nodes, run }) {
  const completed = nodes.filter((node) => run.nodes[node.id]?.status === "succeeded").length;
  const running = nodes.filter((node) => run.nodes[node.id]?.status === "running").length;
  const percent = nodes.length ? Math.round((completed / nodes.length) * 100) : 0;
  const elapsed = Object.values(run.nodes).reduce((total, node) => total + (node.elapsed ?? 0), 0);
  const tokens = Object.values(run.nodes).reduce((total, node) => total + (node.usage?.tokens ?? 0), 0);
  const cost = Object.values(run.nodes).reduce((total, node) => total + (node.usage?.costUsd ?? 0), 0).toFixed(3);

  return (
    <footer className="run-status-bar">
      <div className="run-progress-summary">
        <div className="progress-ring" style={{ "--progress": `${percent * 3.6}deg` }}>
          <span>{percent}%</span>
        </div>
        <div>
          <strong>{completed}/{nodes.length} 节点完成</strong>
          <span>{running ? `${running} 个节点正在并行执行` : run.status === "succeeded" ? "全部验收通过" : "等待下一步"}</span>
        </div>
      </div>
      <div className="run-metrics">
        <span><Clock3 size={13} />{Math.floor(elapsed / 60)}m {elapsed % 60}s</span>
        <span><Cpu size={13} />Mock · {tokens} tokens</span>
        <span><CircleDollarSign size={13} />${cost}</span>
        <span><Bot size={13} />{nodes.length} 个 Agent</span>
      </div>
      <div className="prototype-note">
        {run.status === "succeeded" ? <CheckCircle2 size={13} /> : <ShieldCheck size={13} />}
        独立原型 · 模拟执行
      </div>
    </footer>
  );
}
