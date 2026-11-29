import {
  ChevronDown,
  Download,
  GitBranch,
  Menu,
  MoreHorizontal,
  PanelRight,
  Pause,
  Play,
  RotateCcw,
  Save,
  Sparkles,
  Square,
} from "lucide-react";

const RUN_LABELS = {
  idle: "待运行",
  running: "运行中",
  paused: "已暂停",
  waiting: "等待处理",
  succeeded: "已通过",
  cancelled: "已取消",
};

export function WorkspaceHeader({
  title,
  version,
  dirty,
  runStatus,
  onSave,
  onRun,
  onPause,
  onCancel,
  onExport,
  onOpenSidebar,
  onToggleInspector,
}) {
  const primaryAction = runStatus === "running"
    ? { label: "暂停", icon: Pause, onClick: onPause }
    : runStatus === "paused"
      ? { label: "继续运行", icon: Play, onClick: onRun }
      : { label: runStatus === "succeeded" || runStatus === "cancelled" ? "重新运行" : "运行链路", icon: runStatus === "succeeded" || runStatus === "cancelled" ? RotateCcw : Play, onClick: onRun };
  const ActionIcon = primaryAction.icon;

  return (
    <header className="workspace-header">
      <div className="header-title-row">
        <button className="icon-button mobile-menu" onClick={onOpenSidebar} aria-label="打开链路导航"><Menu size={17} /></button>
        <div className="breadcrumb"><GitBranch size={14} /><span>链路</span><span>/</span></div>
        <div className="workspace-title">
          <h1>{title}</h1>
          <span className="version-badge">v{version}</span>
          {dirty && <span className="dirty-label">未保存</span>}
        </div>
        <div className={`run-state-badge ${runStatus}`}><i />{RUN_LABELS[runStatus] ?? runStatus}</div>
      </div>
      <div className="header-actions">
        <button className="secondary-button export-button" onClick={onExport}><Download size={14} />导出</button>
        <button className="secondary-button" onClick={onSave}><Save size={14} />保存</button>
        {["running", "paused"].includes(runStatus) && (
          <button className="icon-button cancel-button" onClick={onCancel} aria-label="取消运行" title="取消运行"><Square size={14} /></button>
        )}
        <button className="primary-button run-button" onClick={primaryAction.onClick}><ActionIcon size={14} />{primaryAction.label}</button>
        <button className="icon-button more-button" aria-label="更多操作"><MoreHorizontal size={17} /></button>
        <button className="icon-button inspector-toggle" onClick={onToggleInspector} aria-label="切换节点检查器"><PanelRight size={16} /></button>
      </div>
    </header>
  );
}

export function GoalComposer({ goal, onChange, onGenerate, generating }) {
  return (
    <section className="goal-composer" aria-label="链路目标">
      <div className="goal-icon"><Sparkles size={17} /></div>
      <div className="goal-content">
        <label htmlFor="chain-goal">一句话目标</label>
        <textarea id="chain-goal" rows={2} value={goal} onChange={(event) => onChange(event.target.value)} />
      </div>
      <button className="generate-button" disabled={generating || !goal.trim()} onClick={onGenerate}>
        <Sparkles size={14} className={generating ? "spin" : ""} />
        {generating ? "正在生成…" : "重新生成"}
        <ChevronDown size={13} />
      </button>
    </section>
  );
}
