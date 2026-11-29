import { useEffect, useState } from "react";
import { ArrowRight, ChevronDown, GitBranch, Plus, Sparkles, X } from "lucide-react";
import { ROLES } from "../data";

function DialogShell({ title, description, onClose, children }) {
  useEffect(() => {
    function onKeyDown(event) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
        <header className="dialog-header">
          <div className="dialog-icon"><GitBranch size={18} /></div>
          <div>
            <h2 id="dialog-title">{title}</h2>
            <p>{description}</p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="关闭对话框"><X size={16} /></button>
        </header>
        {children}
      </section>
    </div>
  );
}

export function NewChainDialog({ onClose, onCreate }) {
  const [goal, setGoal] = useState("");
  const examples = [
    "审查当前项目的最新改动，检查实现风险并补充关键测试。",
    "为一篇关于高效知识管理的文章完成调研、写作和验收。",
    "为一款新的 AI 笔记应用制定发布计划，完成内容、页面和验收。",
  ];

  return (
    <DialogShell title="用一句话创建链路" description="先描述目标，系统会生成可编辑的角色与依赖关系。" onClose={onClose}>
      <div className="dialog-body">
        <label className="field-label" htmlFor="new-chain-goal">你想完成什么？</label>
        <textarea
          id="new-chain-goal"
          autoFocus
          className="dialog-textarea"
          rows={5}
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
          placeholder="例如：为我的产品制定发布计划，完成调研、内容策划和验收。"
        />
        <div className="example-list">
          <span>试试这些目标</span>
          {examples.map((example) => <button key={example} onClick={() => setGoal(example)}>{example}<ArrowRight size={13} /></button>)}
        </div>
      </div>
      <footer className="dialog-footer">
        <span><Sparkles size={13} />生成后仍可逐节点修改</span>
        <div>
          <button className="secondary-button" onClick={onClose}>取消</button>
          <button className="primary-button" disabled={!goal.trim()} onClick={() => onCreate(goal.trim())}>生成链路<ArrowRight size={14} /></button>
        </div>
      </footer>
    </DialogShell>
  );
}

export function AddNodeDialog({ nodes, onClose, onAdd }) {
  const [title, setTitle] = useState("");
  const [role, setRole] = useState("writer");
  const [stage, setStage] = useState("custom");
  const [dependsOn, setDependsOn] = useState(nodes.at(-1)?.id ?? "");

  return (
    <DialogShell title="添加链路节点" description="新节点会追加到链路末尾，可继续调整依赖和提示词。" onClose={onClose}>
      <div className="dialog-body">
        <label className="field-label" htmlFor="add-node-title">节点名称</label>
        <input id="add-node-title" autoFocus className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：整理交付文件" />
        <label className="field-label" htmlFor="add-node-role">角色</label>
        <div className="select-wrap">
          <select id="add-node-role" value={role} onChange={(event) => setRole(event.target.value)}>
            {Object.entries(ROLES).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}
          </select>
          <ChevronDown size={14} />
        </div>
        <label className="field-label" htmlFor="add-node-stage">所在阶段</label>
        <div className="select-wrap">
          <select id="add-node-stage" value={stage} onChange={(event) => setStage(event.target.value)}>
            <option value="custom">新的自定义阶段</option>
            <option value="plan">规划</option>
            <option value="execute">并行执行</option>
            <option value="merge">汇总</option>
            <option value="review">验收</option>
            <option value="deliver">交付</option>
          </select>
          <ChevronDown size={14} />
        </div>
        <label className="field-label" htmlFor="add-node-dependency">上游依赖</label>
        <div className="select-wrap">
          <select id="add-node-dependency" value={dependsOn} onChange={(event) => setDependsOn(event.target.value)}>
            <option value="">无上游</option>
            {nodes.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}
          </select>
          <ChevronDown size={14} />
        </div>
      </div>
      <footer className="dialog-footer">
        <span><Plus size={13} />节点提示词可在右侧继续编辑</span>
        <div>
          <button className="secondary-button" onClick={onClose}>取消</button>
          <button className="primary-button" disabled={!title.trim()} onClick={() => onAdd({ title: title.trim(), role, stage, dependsOn: dependsOn ? [dependsOn] : [] })}>添加节点</button>
        </div>
      </footer>
    </DialogShell>
  );
}
