import { useMemo, useState } from "react";
import {
  ArrowRight,
  Bot,
  Clock3,
  FileInput,
  GitBranch,
  History,
  Plus,
  Search,
  Sparkles,
  Workflow,
} from "lucide-react";

const TYPE_LABELS = {
  agent: "Agent",
  script: "Script",
  processor: "Processor",
  tool: "Tool",
  retrieval: "Retrieval",
  map: "Map",
  input: "Input",
  human: "Human",
  subchain: "Subchain",
  validator: "Validator",
};

export function ChainLibrary({ assets, drafts, runs, onOpenAsset, onOpenDraft, onNew, onSediment }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("fixed");

  const filteredAssets = useMemo(() => assets.filter((asset) => (
    `${asset.name} ${asset.description} ${(asset.tags ?? []).join(" ")}`.toLowerCase().includes(query.toLowerCase())
  )), [assets, query]);
  const filteredDrafts = useMemo(() => drafts.filter((draft) => (
    `${draft.definition.name} ${draft.definition.description}`.toLowerCase().includes(query.toLowerCase())
  )), [drafts, query]);

  return (
    <div className="chain-library">
      <header className="library-header">
        <div>
          <div className="page-kicker"><Workflow size={14} />链路模式</div>
          <h1>链路库</h1>
          <p>把经过验证的工作流变成可以反复使用的能力。</p>
        </div>
        <div className="library-actions">
          <button className="button secondary" onClick={onSediment}><FileInput size={15} />从会话沉淀</button>
          <button className="button primary" onClick={onNew}><Plus size={15} />新建链路</button>
        </div>
      </header>

      <div className="library-toolbar">
        <div className="library-tabs" role="tablist" aria-label="链路类型">
          <button role="tab" aria-selected={tab === "fixed"} className={tab === "fixed" ? "active" : ""} onClick={() => setTab("fixed")}>
            固定链路 <span>{assets.length}</span>
          </button>
          <button role="tab" aria-selected={tab === "draft"} className={tab === "draft" ? "active" : ""} onClick={() => setTab("draft")}>
            临时草稿 <span>{drafts.length}</span>
          </button>
        </div>
        <label className="search-field">
          <Search size={14} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索链路、标签或节点类型" />
        </label>
      </div>

      {tab === "fixed" ? (
        <section className="asset-grid" aria-label="固定链路">
          {filteredAssets.map((asset) => {
            const version = asset.defaultVersion;
            const counts = version?.definition?.nodes?.reduce((acc, node) => {
              acc[node.type] = (acc[node.type] ?? 0) + 1;
              return acc;
            }, {}) ?? {};
            return (
              <button className="asset-card" key={asset.id} onClick={() => onOpenAsset(asset)}>
                <div className="asset-card-top">
                  <div className="asset-icon"><GitBranch size={19} /></div>
                  <span className="status-badge fixed"><CheckDot />已固定</span>
                </div>
                <h2>{asset.name}</h2>
                <p>{asset.description}</p>
                <div className="node-type-summary">
                  {Object.entries(counts).slice(0, 4).map(([type, count]) => (
                    <span key={type}>{TYPE_LABELS[type]} × {count}</span>
                  ))}
                </div>
                <div className="asset-card-footer">
                  <span>v{version?.versionNo ?? 1}</span>
                  <span>{asset.runCount ?? 0} 次运行</span>
                  <ArrowRight size={14} />
                </div>
              </button>
            );
          })}
          {filteredAssets.length === 0 && (
            <div className="library-empty">
              <GitBranch size={28} />
              <h3>还没有固定链路</h3>
              <p>从一句话开始设计，或把一次满意的Agent会话沉淀成链路。</p>
              <button className="button primary" onClick={onNew}><Plus size={14} />创建第一条链路</button>
            </div>
          )}
        </section>
      ) : (
        <section className="draft-list" aria-label="临时链路草稿">
          {filteredDrafts.map((draft) => (
            <button className="draft-row" key={draft.id} onClick={() => onOpenDraft(draft)}>
              <div className="draft-icon"><Sparkles size={17} /></div>
              <div className="draft-copy">
                <strong>{draft.definition.name}</strong>
                <span>{draft.definition.description}</span>
              </div>
              <span className="status-badge draft">草稿</span>
              <span className="draft-node-count">{draft.definition.nodes.length} 个节点</span>
              <ArrowRight size={14} />
            </button>
          ))}
          {filteredDrafts.length === 0 && (
            <div className="library-empty compact">
              <Sparkles size={25} />
              <h3>没有临时草稿</h3>
              <p>新建链路或从Agent会话沉淀后，会出现在这里。</p>
            </div>
          )}
        </section>
      )}

      <section className="recent-runs">
        <div className="recent-runs-header">
          <div><History size={15} />最近运行</div>
          <span>{runs.length} 条记录</span>
        </div>
        {runs.slice(0, 4).map((run) => (
          <button className="recent-run-row" key={run.id} onClick={() => onOpenAsset({ id: run.chainId, defaultVersion: { versionNo: run.chainVersionId }, name: run.chainName }, run.id)}>
            <span className={`run-dot ${run.status}`} />
            <strong>{run.chainName}</strong>
            <span>{run.inputSummary}</span>
            <span className="recent-run-time"><Clock3 size={12} />{run.createdAtLabel}</span>
            <ArrowRight size={13} />
          </button>
        ))}
      </section>
    </div>
  );
}

function CheckDot() {
  return <span className="check-dot">✓</span>;
}
