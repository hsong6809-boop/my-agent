import {
  ChevronDown,
  Clock3,
  GitBranch,
  HelpCircle,
  Moon,
  Plus,
  Settings2,
  Sun,
} from "lucide-react";

const RUN_LABELS = {
  idle: "待运行",
  running: "运行中",
  paused: "已暂停",
  waiting: "待返工",
  succeeded: "通过",
  failed: "失败",
  cancelled: "已停止",
};

export function Sidebar({
  chains,
  runs,
  activeChain,
  onSelectChain,
  onNewChain,
  theme,
  onToggleTheme,
}) {
  return (
    <aside className="sidebar" aria-label="链路导航">
      <div className="brand-row">
        <div className="brand-mark" aria-hidden="true">
          <GitBranch size={18} strokeWidth={1.8} />
        </div>
        <div className="brand-copy">
          <strong>链</strong>
          <span>Chain Lab</span>
        </div>
        <span className="prototype-badge">原型</span>
      </div>

      <button className="new-chain-button" onClick={onNewChain}>
        <Plus size={15} />
        新建链路
        <span className="shortcut">⌘ N</span>
      </button>

      <div className="sidebar-section">
        <div className="section-label">
          <span>我的链路</span>
          <button className="icon-button subtle" aria-label="链路选项">
            <Settings2 size={14} />
          </button>
        </div>
        <div className="chain-list">
          {chains.map((chain) => (
            <button
              key={chain.id}
              className={`chain-item ${activeChain === chain.id ? "active" : ""}`}
              onClick={() => onSelectChain(chain)}
            >
              <GitBranch size={15} />
              <span className="chain-item-copy">
                <span>{chain.title}</span>
                <small>{chain.updated}</small>
              </span>
              {activeChain === chain.id && <span className="active-dot" />}
            </button>
          ))}
        </div>
      </div>

      <div className="sidebar-section runs-section">
        <div className="section-label">
          <span>最近运行</span>
          <button className="icon-button subtle" aria-label="展开运行历史">
            <ChevronDown size={14} />
          </button>
        </div>
        {runs.slice(0, 3).map((run) => (
          <button className="history-item" key={run.id}>
            <span className={`history-status ${run.status === "succeeded" ? "success" : run.status === "failed" ? "failed" : "neutral"}`}><Clock3 size={12} /></span>
            <span>
              <strong>{run.chainSnapshot.title}</strong>
              <small>{new Date(run.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} · {Object.keys(run.nodes).length} 个节点</small>
            </span>
            <span className="history-result">{RUN_LABELS[run.status] ?? run.status}</span>
          </button>
        ))}
        {runs.length === 0 && <p className="history-empty">运行后会在这里留下记录</p>}
      </div>

      <div className="sidebar-footer">
        <button className="footer-link" onClick={onToggleTheme}>
          {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          {theme === "dark" ? "切换亮色" : "切换暗色"}
        </button>
        <button className="footer-link">
          <HelpCircle size={15} />
          使用说明
        </button>
        <div className="account-row">
          <div className="avatar">L</div>
          <span>
            <strong>本地工作区</strong>
            <small>所有数据仅保存在本机</small>
          </span>
        </div>
      </div>
    </aside>
  );
}
