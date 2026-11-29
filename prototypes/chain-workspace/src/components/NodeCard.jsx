import { useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock3,
  Code2,
  FileText,
  FlaskConical,
  GitBranch,
  Layers3,
  Loader,
  Pause,
  Rocket,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
} from "lucide-react";
import { ROLES } from "../data";

const ROLE_ICONS = {
  planner: GitBranch,
  researcher: Search,
  writer: FileText,
  auditor: Code2,
  tester: FlaskConical,
  synthesizer: Layers3,
  reviewer: ShieldCheck,
  delivery: Rocket,
};

const STATUS_META = {
  pending: { label: "等待", icon: Circle, tone: "neutral" },
  running: { label: "运行中", icon: Loader, tone: "running" },
  waiting_permission: { label: "等待权限", icon: Clock3, tone: "warning" },
  paused: { label: "已暂停", icon: Pause, tone: "warning" },
  succeeded: { label: "已完成", icon: Check, tone: "success" },
  failed: { label: "失败", icon: AlertCircle, tone: "danger" },
  cancelled: { label: "已取消", icon: Square, tone: "neutral" },
};

function formatDuration(seconds) {
  if (!seconds) return "—";
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatLogTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString("zh-CN", { hour12: false });
}

export function NodeCard({ node, run, selected, connecting, onSelect, onRetry, onStartConnection, onCompleteConnection }) {
  const [logsOpen, setLogsOpen] = useState(false);
  const role = ROLES[node.role];
  const RoleIcon = ROLE_ICONS[node.role] ?? GitBranch;
  const status = STATUS_META[run.status] ?? STATUS_META.pending;
  const StatusIcon = status.icon;
  const isRunning = run.status === "running";

  return (
    <article
      className={`node-card tone-${role.tone} status-${run.status} ${selected ? "selected" : ""}`}
      onClick={() => onSelect(node.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(node.id);
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`${node.title}，${status.label}`}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("text/chain-node-id")) event.preventDefault();
      }}
      onDrop={(event) => {
        const sourceId = event.dataTransfer.getData("text/chain-node-id");
        if (!sourceId) return;
        event.preventDefault();
        event.stopPropagation();
        onCompleteConnection(sourceId, node.id);
      }}
    >
      <button
        className="connection-port input"
        aria-label={`连接到 ${node.title}`}
        title="拖到这里建立依赖"
        onClick={(event) => { event.stopPropagation(); if (connecting) onCompleteConnection(connecting, node.id); }}
      />
      <button
        className={`connection-port output ${connecting ? "active" : ""}`}
        aria-label={`从 ${node.title} 建立依赖`}
        title="拖到目标节点或点击后选择目标"
        draggable
        onClick={(event) => { event.stopPropagation(); onStartConnection(connecting === node.id ? null : node.id); }}
        onDragStart={(event) => {
          event.dataTransfer.setData("text/chain-node-id", node.id);
          event.dataTransfer.effectAllowed = "link";
          onStartConnection(node.id);
        }}
        onDragEnd={() => onStartConnection(null)}
      />
      <div className="node-card-top">
        <div className={`role-icon tone-${role.tone}`}>
          <RoleIcon size={16} strokeWidth={1.8} />
        </div>
        <div className="node-heading">
          <div className="node-title-row">
            <h3>{node.title}</h3>
            {run.attempt > 1 && <span className="attempt-badge">第 {run.attempt} 次</span>}
          </div>
          <div className="node-meta">
            <span>{role.label}</span>
            <span className="meta-divider" />
            <span>{node.model}</span>
          </div>
        </div>
        <div className={`node-status ${status.tone}`}>
          <StatusIcon size={13} className={isRunning ? "spin" : ""} />
          {status.label}
        </div>
      </div>

      <p className="node-description">{role.description}</p>

      {(isRunning || run.status === "succeeded") && (
        <div className="node-progress" aria-label={`进度 ${run.progress}%`}>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${run.progress}%` }} />
          </div>
          <span>{run.progress}%</span>
        </div>
      )}

      <div className="node-io">
        <div>
          <span className="io-label">输入</span>
          <span>{node.dependsOn.length ? `${node.dependsOn.length} 个上游结果` : "原始目标"}</span>
        </div>
        <ChevronRight size={13} className="io-arrow" />
        <div>
          <span className="io-label">输出</span>
          <span>{run.status === "succeeded" ? "结构化结果已就绪" : run.status === "running" ? "正在生成" : "等待上游"}</span>
        </div>
      </div>

      {run.status === "failed" && (
        <div className="node-error">
          <AlertCircle size={13} />
          <span>验收发现 2 个问题，需要返工</span>
          <button onClick={(event) => { event.stopPropagation(); onRetry(node.id); }}>
            <RotateCcw size={12} />重试
          </button>
        </div>
      )}

      <div className="node-card-footer">
        <span className="elapsed"><Clock3 size={12} />{formatDuration(run.elapsed)}</span>
        <button
          className="logs-toggle"
          onClick={(event) => { event.stopPropagation(); setLogsOpen((value) => !value); }}
          aria-expanded={logsOpen}
        >
          运行日志
          {logsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>

      {logsOpen && (
        <div className="node-logs" onClick={(event) => event.stopPropagation()}>
          {run.logs.length === 0 ? (
            <p>暂无日志，节点开始运行后会显示在这里。</p>
          ) : run.logs.map((log, index) => (
            <div key={`${log.time}-${index}`}>
              <time>{formatLogTime(log.time)}</time>
              <span>{log.text}</span>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}
