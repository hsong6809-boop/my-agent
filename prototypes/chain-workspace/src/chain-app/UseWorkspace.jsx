import { useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Coins,
  Copy,
  Download,
  FileInput,
  FileText,
  GitBranch,
  History,
  Loader,
  Pause,
  Play,
  Rocket,
  RotateCcw,
  Search,
  ShieldCheck,
  Split,
  Square,
  Terminal,
  UserRoundCheck,
  Wrench,
  X,
} from "lucide-react";

const TYPE_META = {
  agent: { label: "Agent", icon: Bot },
  script: { label: "Script", icon: Terminal },
  processor: { label: "Processor", icon: Braces },
  tool: { label: "Tool / MCP", icon: Wrench },
  retrieval: { label: "Retrieval", icon: Search },
  map: { label: "Map / Fan-out", icon: Split },
  input: { label: "Input", icon: FileInput },
  human: { label: "Human", icon: UserRoundCheck },
  subchain: { label: "Subchain", icon: GitBranch },
  validator: { label: "Validator", icon: ShieldCheck },
};

const STATUS_META = {
  pending: { label: "等待依赖", tone: "neutral" },
  queued: { label: "已排队", tone: "neutral" },
  running: { label: "运行中", tone: "running" },
  waiting_input: { label: "等待输入", tone: "warning" },
  waiting_permission: { label: "等待确认", tone: "warning" },
  paused: { label: "已暂停", tone: "warning" },
  succeeded: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  skipped: { label: "已跳过", tone: "neutral" },
};

function getLayers(nodes) {
  const remaining = new Set(nodes.map((node) => node.id));
  const completed = new Set();
  const layers = [];
  while (remaining.size) {
    const layer = nodes.filter((node) => remaining.has(node.id) && (node.dependsOn ?? []).every((id) => completed.has(id)));
    if (!layer.length) {
      layers.push(nodes.filter((node) => remaining.has(node.id)));
      break;
    }
    layers.push(layer);
    layer.forEach((node) => { remaining.delete(node.id); completed.add(node.id); });
  }
  return layers;
}

export function UseWorkspace({
  asset,
  version,
  run,
  input,
  setInput,
  onStart,
  onBack,
  onModify,
  onVersionHistory,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onSubmitInput,
}) {
  const [attachmentNames, setAttachmentNames] = useState([]);
  const layers = useMemo(() => getLayers(version.definition.nodes), [version.definition.nodes]);

  if (!run) {
    return (
      <div className="use-workspace">
        <header className="use-header">
          <button className="back-link" onClick={onBack}><ArrowLeft size={14} />链路库</button>
          <div className="use-header-actions">
            <button className="button secondary" onClick={onVersionHistory}><History size={14} />版本历史</button>
            <button className="button secondary" onClick={onModify}><GitBranch size={14} />创建修改草稿</button>
          </div>
        </header>

        <div className="capability-layout">
          <section className="capability-card">
            <div className="capability-hero">
              <div className="capability-icon"><GitBranch size={25} /></div>
              <div>
                <div className="capability-badges"><span className="status-badge fixed">已固定</span><span>v{version.versionNo}</span></div>
                <h1>{asset.name}</h1>
                <p>{asset.description}</p>
              </div>
            </div>
            <div className="capability-stats">
              <div><span>节点</span><strong>{version.definition.nodes.length}</strong></div>
              <div><span>最近成功率</span><strong>{asset.successRate ?? 92}%</strong></div>
              <div><span>平均耗时</span><strong>{asset.avgDuration ?? "4m 20s"}</strong></div>
              <div><span>人工步骤</span><strong>{version.definition.nodes.filter((node) => ["human", "input"].includes(node.type)).length}</strong></div>
            </div>
            <div className="capability-section">
              <h3>这条链路会做什么</h3>
              <div className="capability-flow">
                {version.definition.nodes.map((node, index) => {
                  const meta = TYPE_META[node.type] ?? TYPE_META.agent;
                  const Icon = meta.icon;
                  return (
                    <div className="capability-flow-item" key={node.id}>
                      <span><Icon size={13} />{meta.label}</span>
                      <strong>{node.name}</strong>
                      {index < version.definition.nodes.length - 1 && <ChevronRight size={13} />}
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="capability-examples">
              <div><span>输入示例</span><p>制作一集 3 分钟的赛博修仙悬疑漫剧剧本，包含角色小传、分场大纲和完整台词。</p></div>
              <div><span>产出示例</span><p>角色小传、故事圣经、分场大纲、完整剧本、一致性验收报告。</p></div>
            </div>
          </section>

          <section className="use-input-card">
            <div className="card-section-title"><div><Rocket size={16} />开始一次使用</div><span>自然语言输入</span></div>
            <label className="field-label" htmlFor="chain-input">这次你想完成什么？</label>
            <textarea id="chain-input" className="use-textarea" rows={8} value={input} onChange={(event) => setInput(event.target.value)} placeholder="描述本次具体需求、受众、风格、长度和交付格式…" />
            <label className="attachment-button">
              <FileInput size={14} />添加附件
              <input
                type="file"
                multiple
                onChange={(event) => setAttachmentNames(Array.from(event.target.files ?? []).map((file) => file.name))}
              />
            </label>
            {attachmentNames.length > 0 && (
              <div className="attachment-list">{attachmentNames.map((name) => <span key={name}>{name}<X size={11} /></span>)}</div>
            )}
            <div className="use-input-hint"><Clock3 size={12} />预计 4～6 分钟<ChevronDown size={12} /></div>
            <button className="button primary start-run-button" disabled={!input.trim()} onClick={onStart}><Play size={15} />开始运行</button>
            <p className="use-footnote">运行会固定使用 v{version.versionNo}，修改链路不会影响本次结果。</p>
          </section>
        </div>
      </div>
    );
  }

  const runStatus = run.status;
  const active = ["queued", "running", "waiting_input", "waiting_permission", "paused"].includes(runStatus);
  const completed = run.nodeRuns.filter((node) => node.status === "succeeded").length;

  return (
    <div className="run-workspace">
      <header className="run-header">
        <div className="run-title">
          <button className="back-link" onClick={onBack}><ArrowLeft size={14} />链路库</button>
          <div><h1>{asset.name}</h1><span>v{version.versionNo} · {run.inputSummary}</span></div>
        </div>
        <div className="run-header-actions">
          <span className={`run-state-badge ${runStatus}`}>{STATUS_META[runStatus]?.label ?? runStatus}</span>
          {runStatus === "running" && <button className="button secondary" onClick={onPause}><Pause size={14} />暂停</button>}
          {runStatus === "paused" && <button className="button primary" onClick={onResume}><Play size={14} />继续</button>}
          {active && <button className="icon-button danger" onClick={onCancel} aria-label="取消运行"><Square size={14} /></button>}
        </div>
      </header>

      <div className="run-layout">
        <main className="run-timeline">
          {runStatus === "succeeded" && <FinalOutput run={run} />}
          {layers.map((layer, layerIndex) => (
            <section className="run-layer" key={`${layer.map((node) => node.id).join("-")}-${layerIndex}`}>
              {layerIndex > 0 && <div className="run-connector" />}
              <div className={`run-layer-nodes ${layer.length > 1 ? "parallel" : ""}`}>
                {layer.map((node) => {
                  const nodeRun = run.nodeRuns.find((item) => item.nodeId === node.id) ?? { status: "pending", logs: [] };
                  return (
                    <RunNodeCard
                      key={node.id}
                      node={node}
                      nodeRun={nodeRun}
                      onSubmitInput={onSubmitInput}
                      onRetry={onRetry}
                    />
                  );
                })}
              </div>
            </section>
          ))}
        </main>

        <aside className="run-summary">
          <div className="run-progress-card">
            <div className="run-progress-ring" style={{ "--progress": `${(completed / Math.max(1, version.definition.nodes.length)) * 360}deg` }}><span>{Math.round((completed / Math.max(1, version.definition.nodes.length)) * 100)}%</span></div>
            <div><strong>{completed}/{version.definition.nodes.length} 节点完成</strong><span>{runStatus === "running" ? "链路正在按设计流转" : STATUS_META[runStatus]?.label}</span></div>
          </div>
          <div className="summary-section">
            <h3>运行摘要</h3>
            <dl>
              <div><dt>耗时</dt><dd>{run.elapsedLabel ?? "0m 00s"}</dd></div>
              <div><dt>Token</dt><dd>{run.tokens ?? "0"}</dd></div>
              <div><dt>成本</dt><dd>${(run.cost ?? 0).toFixed(3)}</dd></div>
              <div><dt>重试</dt><dd>{run.retries ?? 0} 次</dd></div>
            </dl>
          </div>
          <div className="summary-section">
            <h3>当前动作</h3>
            <p>{run.currentAction ?? "等待节点开始"}</p>
          </div>
          <div className="summary-section artifact-summary">
            <h3>产物</h3>
            {(run.artifacts ?? []).length === 0 ? <p>节点完成后，产物会出现在这里。</p> : (run.artifacts ?? []).map((artifact) => (
              <button key={artifact.id}><FileText size={14} /><span>{artifact.name}</span><Download size={12} /></button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}

function RunNodeCard({ node, nodeRun, onSubmitInput, onRetry }) {
  const [logsOpen, setLogsOpen] = useState(false);
  const [answer, setAnswer] = useState("");
  const meta = TYPE_META[node.type] ?? TYPE_META.agent;
  const status = STATUS_META[nodeRun.status] ?? STATUS_META.pending;
  const Icon = meta.icon;
  const waiting = ["waiting_input", "waiting_permission"].includes(nodeRun.status);
  const fields = (() => {
    try { return JSON.parse(node.config?.fields ?? "[]"); } catch { return []; }
  })();

  return (
    <article className={`run-node-card ${nodeRun.status} ${waiting ? "waiting" : ""}`}>
      <div className="run-node-top">
        <div className="run-node-icon"><Icon size={15} /></div>
        <div className="run-node-title"><strong>{node.name}</strong><span>{meta.label}</span></div>
        <div className={`node-status ${status.tone}`}>{nodeRun.status === "running" ? <Loader size={12} className="spin" /> : nodeRun.status === "succeeded" ? <Check size={12} /> : nodeRun.status === "failed" ? <CircleAlert size={12} /> : <span className="status-dot" />}{status.label}</div>
      </div>
      <p className="run-node-action">{nodeRun.currentAction ?? node.config?.prompt?.slice(0, 80) ?? "等待上游节点"}</p>

      {(nodeRun.status === "running" || nodeRun.status === "succeeded") && (
        <div className="run-node-progress"><div><span style={{ width: `${nodeRun.progress ?? 0}%` }} /></div><span>{nodeRun.progress ?? 0}%</span></div>
      )}

      {node.type === "map" && nodeRun.status === "running" && (
        <div className="map-progress"><Split size={12} />分片 {nodeRun.mapCompleted ?? 0}/{nodeRun.mapTotal ?? node.config?.maxItems ?? 0}</div>
      )}

      {nodeRun.status === "failed" && (
        <div className="run-node-error"><CircleAlert size={12} /><span>{nodeRun.error?.message ?? "节点执行失败"}</span><button onClick={() => onRetry(node.id)}><RotateCcw size={11} />重试</button></div>
      )}

      {waiting && (
        <div className="inline-interaction">
          <strong>{node.type === "human" ? "需要你确认" : "需要补充信息"}</strong>
          <p>{node.config?.description || "请完成以下字段后继续。"}</p>
          {fields.length > 0 ? fields.map((field) => (
            <label key={field.name} className="field-label">{field.label ?? field.name}
              <input className="text-input" value={field.name === "decision" ? answer : ""} onChange={(event) => setAnswer(event.target.value)} placeholder={field.placeholder ?? ""} />
            </label>
          )) : <textarea className="text-input" rows={3} value={answer} onChange={(event) => setAnswer(event.target.value)} />}
          <button className="button primary small" onClick={() => onSubmitInput(node.id, answer)}>提交并继续<ArrowRight size={12} /></button>
        </div>
      )}

      {nodeRun.output && nodeRun.status === "succeeded" && (
        <div className="node-output-preview"><span>输出</span><p>{typeof nodeRun.output === "string" ? nodeRun.output.slice(0, 180) : JSON.stringify(nodeRun.output).slice(0, 180)}</p></div>
      )}

      <div className="run-node-footer">
        <span><Clock3 size={11} />{nodeRun.elapsedLabel ?? "—"}</span>
        <button onClick={() => setLogsOpen((value) => !value)}>运行日志{logsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</button>
      </div>
      {logsOpen && (
        <div className="run-node-logs">
          {(nodeRun.logs ?? []).length === 0 ? <p>暂无日志</p> : (nodeRun.logs ?? []).map((log, index) => <div key={`${log.time}-${index}`}><time>{log.time}</time><span>{log.text}</span></div>)}
        </div>
      )}
    </article>
  );
}

function FinalOutput({ run }) {
  return (
    <section className="final-output">
      <div className="final-output-icon"><Check size={24} /></div>
      <div><span>链路已完成</span><h2>成品已经准备好</h2><p>{run.summary ?? "所有节点已通过验收，产物已汇总。"}</p></div>
      <button className="button secondary small"><Copy size={12} />复制摘要</button>
    </section>
  );
}
