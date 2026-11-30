import { ArrowLeft, Check, CircleAlert, GitBranch, Loader, LockKeyhole, ShieldCheck } from "lucide-react";

export function FixPanel({ definition, validation, report, versionName, setVersionName, onFix, fixing, canFix, onFixChain, onBack }) {
  return (
    <div className="fix-workspace">
      <header className="stage-page-header">
        <div>
          <span className="page-kicker"><LockKeyhole size={14} />固定阶段</span>
          <h1>确认这个版本可以被反复使用</h1>
          <p>固定后会留下不可变版本。后续修改必须创建新草稿，不影响正在运行的会话。</p>
        </div>
        <button className="button secondary" onClick={onBack}><ArrowLeft size={14} />返回测试</button>
      </header>

      <div className="fix-grid">
        <section className="fix-summary-card">
          <div className="fix-chain-title">
            <div className="asset-icon"><GitBranch size={20} /></div>
            <div><h2>{definition.name}</h2><p>{definition.description}</p></div>
          </div>
          <div className="fix-checklist">
            <FixCheck passed={validation.valid} label="结构校验" detail="节点、依赖、契约、Loop与Map配置合法" />
            <FixCheck passed={Boolean(report?.sample?.passed)} label="真实样例试跑" detail={`执行模式：${report?.executionMode === "real" ? "真实执行器" : "Mock"}`} />
            <FixCheck passed={Boolean(report?.standard?.passed)} label="标准用例验收" detail={`通过率 ${Math.round((report?.passRate ?? 0) * 100)}%，达到最低阈值`} />
            <FixCheck passed={Boolean(report?.canFix)} label="固定门槛" detail="四层检查全部通过" />
          </div>
          <div className="fix-risk-note">
            <ShieldCheck size={16} />
            <div><strong>权限与依赖会被固定</strong><span>模型、Skill、脚本、工具和执行器版本会写入版本记录，便于复现和回滚。</span></div>
          </div>
        </section>

        <section className="fix-confirm-card">
          <div className="card-section-title"><div><GitBranch size={16} />版本确认</div></div>
          <label className="field-label" htmlFor="version-name">版本名称</label>
          <input id="version-name" className="text-input" value={versionName} onChange={(event) => setVersionName(event.target.value)} placeholder="例如：v1 · 漫剧剧本标准流程" />
          <div className="version-preview">
            <span>固定后链路库会显示</span>
            <div><GitBranch size={16} /><strong>{definition.name}</strong><span className="status-badge fixed">已固定</span></div>
          </div>
          {!canFix && (
            <div className="fix-blocked"><CircleAlert size={14} />测试尚未通过，不能固定。</div>
          )}
          <button className="button primary fix-button" disabled={!canFix || fixing || !versionName.trim()} onClick={onFixChain}>
            {fixing ? <Loader size={15} className="spin" /> : <Check size={15} />}
            {fixing ? "正在固定…" : "固定为链路"}
          </button>
          <p className="fix-footnote">固定后仍可通过“创建修改草稿”继续优化。</p>
        </section>
      </div>
    </div>
  );
}

function FixCheck({ passed, label, detail }) {
  return (
    <div className={`fix-check ${passed ? "passed" : "failed"}`}>
      {passed ? <Check size={14} /> : <CircleAlert size={14} />}
      <div><strong>{label}</strong><span>{detail}</span></div>
    </div>
  );
}
