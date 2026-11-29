import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Copy,
  FileJson2,
  Link2,
  Play,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { ROLES } from "../data";

const TOOL_LABELS = {
  read: "读取文件",
  search: "联网搜索",
  fetch: "读取网页",
  write: "写入文件",
  grep: "内容搜索",
  bash: "执行命令",
};

export function Inspector({
  node,
  nodes,
  run,
  onClose,
  onSave,
  onDelete,
  onRunNode,
  onSimulateReject,
}) {
  const [tab, setTab] = useState("prompt");
  const [draft, setDraft] = useState(node);
  const [dirty, setDirty] = useState(false);
  const promptRef = useRef(null);

  useEffect(() => {
    setDraft(node);
    setDirty(false);
    setTab("prompt");
  }, [node]);

  if (!node) return null;
  const role = ROLES[node.role];
  const availableUpstreams = nodes.filter((item) => item.id !== node.id);

  function update(patch) {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
  }

  function insertVariable(value) {
    const textarea = promptRef.current;
    const start = textarea?.selectionStart ?? draft.prompt.length;
    const end = textarea?.selectionEnd ?? start;
    const next = `${draft.prompt.slice(0, start)}${value}${draft.prompt.slice(end)}`;
    update({ prompt: next });
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(start + value.length, start + value.length);
    });
  }

  function save() {
    onSave(draft);
    setDirty(false);
  }

  return (
    <aside className="inspector" aria-label="节点检查器">
      <header className="inspector-header">
        <div>
          <span className="inspector-kicker">节点设置</span>
          <h2>{node.title}</h2>
        </div>
        <button className="icon-button" onClick={onClose} aria-label="关闭节点检查器">
          <X size={16} />
        </button>
      </header>

      <div className="inspector-node-summary">
        <div className={`role-icon tone-${role.tone}`}><Sparkles size={15} /></div>
        <div>
          <strong>{role.label}</strong>
          <span>{run.status === "running" ? "正在执行" : run.status === "succeeded" ? "本次运行已完成" : "等待运行"}</span>
        </div>
        {dirty && <span className="unsaved-dot" title="有未保存修改" />}
      </div>

      <div className="inspector-tabs" role="tablist" aria-label="节点设置分类">
        <button role="tab" aria-selected={tab === "prompt"} className={tab === "prompt" ? "active" : ""} onClick={() => setTab("prompt")}>提示词</button>
        <button role="tab" aria-selected={tab === "io"} className={tab === "io" ? "active" : ""} onClick={() => setTab("io")}>输入输出</button>
        <button role="tab" aria-selected={tab === "settings"} className={tab === "settings" ? "active" : ""} onClick={() => setTab("settings")}>运行设置</button>
      </div>

      <div className="inspector-scroll">
        {tab === "prompt" && (
          <div className="inspector-panel" role="tabpanel">
            <label className="field-label" htmlFor="node-title">节点名称</label>
            <input id="node-title" className="text-input" value={draft.title} onChange={(event) => update({ title: event.target.value })} />

            <label className="field-label" htmlFor="node-role">角色</label>
            <div className="select-wrap">
              <select id="node-role" value={draft.role} onChange={(event) => update({ role: event.target.value })}>
                {Object.entries(ROLES).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}
              </select>
              <ChevronDown size={14} />
            </div>
            <p className="field-help">{ROLES[draft.role].description}</p>

            <div className="field-label-row">
              <label className="field-label" htmlFor="node-prompt">节点提示词</label>
              <button className="text-button" onClick={() => update({ prompt: ROLES[draft.role].description })}>重置</button>
            </div>
            <textarea
              id="node-prompt"
              ref={promptRef}
              className="prompt-textarea"
              value={draft.prompt}
              onChange={(event) => update({ prompt: event.target.value })}
              rows={10}
            />
            <div className="variable-row">
              <span>插入变量</span>
              <button onClick={() => insertVariable("{{input.goal}}")}>{"{{input.goal}}"}</button>
              {node.dependsOn.slice(0, 1).map((id) => (
                <button key={id} onClick={() => insertVariable(`{{upstream.${id}.output}}`)}>{`{{upstream.${id}.output}}`}</button>
              ))}
            </div>

            <div className="prompt-preview">
              <div><FileJson2 size={13} />最终提示词预览</div>
              <p>{draft.prompt}</p>
              <button className="icon-button subtle" aria-label="复制提示词" onClick={() => navigator.clipboard?.writeText(draft.prompt)}><Copy size={13} /></button>
            </div>
          </div>
        )}

        {tab === "io" && (
          <div className="inspector-panel" role="tabpanel">
            <div className="panel-title"><Link2 size={14} />上游依赖</div>
            <p className="field-help">节点会等待所有勾选的上游节点成功后开始。</p>
            <div className="dependency-list">
              {availableUpstreams.map((item) => (
                <label key={item.id} className="check-row">
                  <input
                    type="checkbox"
                    checked={draft.dependsOn.includes(item.id)}
                    onChange={(event) => update({
                      dependsOn: event.target.checked
                        ? [...draft.dependsOn, item.id]
                        : draft.dependsOn.filter((id) => id !== item.id),
                    })}
                  />
                  <span>{item.title}</span>
                </label>
              ))}
            </div>

            <label className="field-label" htmlFor="output-schema">输出契约</label>
            <textarea id="output-schema" className="schema-textarea" rows={10} value={draft.outputSchema} onChange={(event) => update({ outputSchema: event.target.value })} />
            <p className="field-help">上游只读取结构化输出，不自动共享完整对话历史。</p>
          </div>
        )}

        {tab === "settings" && (
          <div className="inspector-panel" role="tabpanel">
            <label className="field-label" htmlFor="node-model">模型</label>
            <div className="select-wrap">
              <select id="node-model" value={draft.model} onChange={(event) => update({ model: event.target.value })}>
                <option value="gpt-5.2-codex">gpt-5.2-codex</option>
                <option value="gpt-5.2">gpt-5.2</option>
                <option value="gpt-5.1-codex">gpt-5.1-codex</option>
              </select>
              <ChevronDown size={14} />
            </div>

            <div className="field-label">工具权限</div>
            <div className="tool-list">
              {Object.entries(TOOL_LABELS).map(([key, label]) => (
                <label key={key} className="check-row">
                  <input
                    type="checkbox"
                    checked={draft.tools.includes(key)}
                    onChange={(event) => update({
                      tools: event.target.checked ? [...draft.tools, key] : draft.tools.filter((tool) => tool !== key),
                    })}
                  />
                  <span>{label}</span>
                  <code>{key}</code>
                </label>
              ))}
            </div>

            <div className="settings-grid">
              <div>
                <label className="field-label" htmlFor="node-timeout">超时（秒）</label>
                <input id="node-timeout" className="text-input" type="number" min="10" value={draft.timeout} onChange={(event) => update({ timeout: Number(event.target.value) })} />
              </div>
              <div>
                <label className="field-label" htmlFor="node-retries">失败重试</label>
                <div className="select-wrap">
                  <select id="node-retries" value={draft.retries} onChange={(event) => update({ retries: Number(event.target.value) })}>
                    <option value={0}>不重试</option>
                    <option value={1}>1 次</option>
                    <option value={2}>2 次</option>
                  </select>
                  <ChevronDown size={14} />
                </div>
              </div>
            </div>

            {node.role === "reviewer" && (
              <div className="demo-action-card">
                <ShieldCheck size={16} />
                <div>
                  <strong>演示验收反馈</strong>
                  <span>模拟验收未通过，查看返工状态。</span>
                </div>
                <button onClick={onSimulateReject}>模拟不通过</button>
              </div>
            )}
          </div>
        )}
      </div>

      <footer className="inspector-footer">
        <button className="secondary-button run-node-button" onClick={() => onRunNode(node.id)}><Play size={14} />试运行节点</button>
        <button className="primary-button" onClick={save} disabled={!dirty}><Save size={14} />{dirty ? "保存修改" : "已保存"}</button>
        <button className="icon-button danger" onClick={() => onDelete(node.id)} aria-label="删除节点"><Trash2 size={15} /></button>
      </footer>
    </aside>
  );
}
