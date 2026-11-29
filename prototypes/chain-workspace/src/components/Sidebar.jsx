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

export function Sidebar({
  chains,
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
        <button className="history-item">
          <span className="history-status success"><Clock3 size={12} /></span>
          <span>
            <strong>产品发布筹备</strong>
            <small>今天 14:18 · 6 个节点</small>
          </span>
          <span className="history-result">通过</span>
        </button>
        <button className="history-item">
          <span className="history-status failed"><Clock3 size={12} /></span>
          <span>
            <strong>代码变更审查</strong>
            <small>昨天 22:06 · 验收未通过</small>
          </span>
        </button>
        <button className="history-item">
          <span className="history-status neutral"><Clock3 size={12} /></span>
          <span>
            <strong>公众号文章生产</strong>
            <small>3 天前 · 已手动停止</small>
          </span>
        </button>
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
