import { useState } from "react";
import { ArrowRight, FileInput, GitBranch, Sparkles, X } from "lucide-react";

function DialogShell({ title, description, icon, onClose, children }) {
  return (
    <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="chain-dialog-title">
        <header className="dialog-header">
          <div className="asset-icon">{icon}</div>
          <div><h2 id="chain-dialog-title">{title}</h2><p>{description}</p></div>
          <button className="icon-button" onClick={onClose} aria-label="关闭对话框"><X size={15} /></button>
        </header>
        {children}
      </section>
    </div>
  );
}

export function CreateChainDialog({ onClose, onCreate }) {
  const [goal, setGoal] = useState("");
  const examples = [
    "制作一个对标漫剧剧本的链路",
    "把代码审查到修复验收的流程做成链路",
    "把公众号文章从选题到发布做成链路",
  ];
  return (
    <DialogShell title="新建链路" description="描述你想沉淀的工作流，架构师会生成可编辑的临时草稿。" icon={<GitBranch size={18} />} onClose={onClose}>
      <div className="dialog-body">
        <label className="field-label" htmlFor="new-chain-goal">制作链路的需求</label>
        <textarea id="new-chain-goal" autoFocus className="prompt-textarea" rows={5} value={goal} onChange={(event) => setGoal(event.target.value)} placeholder="例如：制作一个对标漫剧剧本的链路…" />
        <div className="dialog-examples">
          <span className="field-label">试试这些</span>
          {examples.map((example) => <button key={example} onClick={() => setGoal(example)}>{example}<ArrowRight size={12} /></button>)}
        </div>
      </div>
      <footer className="dialog-footer"><button className="button secondary" onClick={onClose}>取消</button><button className="button primary" disabled={!goal.trim()} onClick={() => onCreate(goal.trim())}><Sparkles size={14} />生成临时链路</button></footer>
    </DialogShell>
  );
}

export function SedimentChainDialog({ onClose, onSediment }) {
  const [goal, setGoal] = useState("");
  const [transcript, setTranscript] = useState("");
  return (
    <DialogShell title="从Agent会话沉淀" description="粘贴一段满意的会话记录，架构师会提取步骤、决策点和验收标准。" icon={<FileInput size={18} />} onClose={onClose}>
      <div className="dialog-body">
        <label className="field-label" htmlFor="sediment-goal">链路目标</label>
        <input id="sediment-goal" className="text-input" value={goal} onChange={(event) => setGoal(event.target.value)} placeholder="例如：漫剧剧本创作流程" />
        <label className="field-label" htmlFor="sediment-transcript">会话记录</label>
        <textarea id="sediment-transcript" className="prompt-textarea" rows={8} value={transcript} onChange={(event) => setTranscript(event.target.value)} placeholder="用户：…\n助手：…\n工具调用：…" />
      </div>
      <footer className="dialog-footer"><button className="button secondary" onClick={onClose}>取消</button><button className="button primary" disabled={!goal.trim() || !transcript.trim()} onClick={() => onSediment(goal.trim(), transcript.trim())}><Sparkles size={14} />提取为临时链路</button></footer>
    </DialogShell>
  );
}
