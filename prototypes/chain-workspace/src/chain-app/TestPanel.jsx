import { ArrowLeft, ArrowRight, Check, CircleAlert, Clock3, Coins, FlaskConical, Loader, Play, RefreshCw } from "lucide-react";

export function TestPanel({ definition, testInput, setTestInput, onRunTest, report, testing, onBack, onContinue }) {
  const checks = report ? [
    { label: "结构校验", passed: report.structure?.passed ?? false, detail: report.structure?.message ?? "节点、依赖、契约、权限和循环" },
    { label: "契约校验", passed: report.contract?.passed ?? false, detail: report.contract?.message ?? "上下游输入输出可解析" },
    { label: "样例试跑", passed: report.sample?.passed ?? false, detail: report.sample?.message ?? "真实执行器端到端运行" },
    { label: "标准用例验收", passed: report.standard?.passed ?? false, detail: report.standard?.message ?? "通过率与质量阈值" },
  ] : [];

  return (
    <div className="test-workspace">
      <header className="stage-page-header">
        <div>
          <span className="page-kicker"><FlaskConical size={14} />测试阶段</span>
          <h1>验证链路是否真的可用</h1>
          <p>Mock只能验证结构。固定链路必须使用真实执行器，并留下可复查的测试证据。</p>
        </div>
        <button className="button secondary" onClick={onBack}><ArrowLeft size={14} />返回设计</button>
      </header>

      <div className="test-grid">
        <section className="test-input-card">
          <div className="card-section-title">
            <div><FlaskConical size={16} />测试输入</div>
            <span>标准用例</span>
          </div>
          <label className="field-label" htmlFor="test-goal">本次要验证的需求</label>
          <textarea id="test-goal" className="test-textarea" rows={8} value={testInput} onChange={(event) => setTestInput(event.target.value)} placeholder="输入一个能覆盖链路主要分支的具体需求…" />
          <div className="test-example">
            <span>示例</span>
            <button onClick={() => setTestInput("制作一集 3 分钟的赛博修仙悬疑漫剧剧本，包含角色小传、分场大纲和完整台词。")}>使用漫剧示例</button>
          </div>
          <div className="test-input-meta">
            <span><Clock3 size={12} />Agent用例默认重复 3 次</span>
            <span><Coins size={12} />独立测试预算</span>
          </div>
          <button className="button primary run-test-button" onClick={onRunTest} disabled={testing || !testInput.trim()}>
            {testing ? <Loader size={15} className="spin" /> : <Play size={15} />}
            {testing ? "正在运行测试…" : report ? "重新运行测试" : "开始试跑"}
          </button>
        </section>

        <section className="test-report-card">
          <div className="card-section-title">
            <div><ShieldReportIcon />验收报告</div>
            {report && <span className={`report-result ${report.canFix ? "passed" : "failed"}`}>{report.canFix ? "可以固定" : "尚未通过"}</span>}
          </div>

          {!report && !testing && (
            <div className="report-empty">
              <FlaskConical size={28} />
              <h3>还没有测试报告</h3>
              <p>运行一次端到端测试后，这里会显示四层门槛、通过率和节点问题。</p>
            </div>
          )}

          {testing && (
            <div className="report-running">
              <Loader size={24} className="spin" />
              <strong>正在执行真实链路</strong>
              <span>结构校验已完成，正在运行标准用例 1/3</span>
              <div className="testing-steps"><i /><i /><i /></div>
            </div>
          )}

          {report && !testing && (
            <>
              <div className="check-list">
                {checks.map((check) => (
                  <div className={`check-item ${check.passed ? "passed" : "failed"}`} key={check.label}>
                    {check.passed ? <Check size={14} /> : <CircleAlert size={14} />}
                    <div><strong>{check.label}</strong><span>{check.detail}</span></div>
                  </div>
                ))}
              </div>
              <div className="report-metrics">
                <div><span>通过率</span><strong>{Math.round(report.passRate * 100)}%</strong></div>
                <div><span>平均成本</span><strong>${report.avgCost?.toFixed(3) ?? "0.000"}</strong></div>
                <div><span>最差耗时</span><strong>{report.worstDuration ?? 0}s</strong></div>
                <div><span>执行模式</span><strong>{report.executionMode === "real" ? "真实执行" : "Mock"}</strong></div>
              </div>
              {report.issues?.length > 0 && (
                <div className="report-issues">
                  <strong>需要修复</strong>
                  {report.issues.map((issue) => <p key={issue}><CircleAlert size={12} />{issue}</p>)}
                  <button className="button secondary small" onClick={onBack}><RefreshCw size={12} />返回架构师修复</button>
                </div>
              )}
              {report.canFix && (
                <div className="report-pass-note"><Check size={14} />所有固定门槛已满足，可以进入版本确认。</div>
              )}
            </>
          )}
        </section>
      </div>

      <footer className="stage-footer">
        <span>{report ? `最近测试：${report.createdAtLabel}` : "测试记录会自动保存到临时草稿"}</span>
        <button className="button primary" onClick={onContinue} disabled={!report?.canFix}>进入固定检查<ArrowRight size={14} /></button>
      </footer>
    </div>
  );
}

function ShieldReportIcon() {
  return <Check size={15} />;
}
