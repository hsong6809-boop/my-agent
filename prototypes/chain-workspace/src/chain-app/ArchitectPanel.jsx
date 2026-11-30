import { useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, CircleStop, Coins, Sparkles } from "lucide-react";

const EXAMPLES = [
  "制作一个对标漫剧剧本的链路",
  "把代码审查到修复验收的流程做成链路",
  "把公众号文章从选题到发布做成链路",
];

export function ArchitectPanel({ messages, onSend, busy, budget, onStop }) {
  const [text, setText] = useState("");
  const endRef = useRef(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, busy]);

  function submit() {
    if (!text.trim() || busy) return;
    onSend(text.trim());
    setText("");
  }

  return (
    <aside className="architect-panel" aria-label="链路架构师">
      <header className="architect-header">
        <div className="architect-avatar"><Bot size={17} /></div>
        <div>
          <strong>链路架构师</strong>
          <span>{busy ? "正在分析或修复…" : "只负责设计、测试和修改链路"}</span>
        </div>
        {busy && <button className="icon-button" onClick={onStop} aria-label="停止架构师"><CircleStop size={15} /></button>}
      </header>

      <div className="architect-budget">
        <Coins size={12} />
        <span>设计预算</span>
        <strong>{budget.used}/{budget.limit}</strong>
        <span>修复 {budget.repairs}/3</span>
      </div>

      <div className="architect-messages">
        {messages.length === 0 && (
          <div className="architect-empty">
            <div className="architect-empty-icon"><Sparkles size={22} /></div>
            <h3>告诉我想制作什么链路</h3>
            <p>我会分析职能、节点数量和流转关系，再和你一起测试到可以固定。</p>
            <div className="architect-examples">
              {EXAMPLES.map((example) => <button key={example} onClick={() => setText(example)}>{example}</button>)}
            </div>
          </div>
        )}
        {messages.map((message) => (
          <div className={`architect-message ${message.role}`} key={message.id}>
            <div className="message-author">{message.role === "user" ? "你" : "架构师"}</div>
            <p>{message.content}</p>
            {message.changes?.length > 0 && (
              <div className="architect-changes">
                {message.changes.map((change) => <span key={change}>{change}</span>)}
              </div>
            )}
          </div>
        ))}
        {busy && <div className="architect-thinking"><span /><span /><span />正在推演节点与依赖</div>}
        <div ref={endRef} />
      </div>

      <div className="architect-composer">
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="描述需求，或要求我修改某个节点…"
          rows={3}
        />
        <div className="architect-composer-footer">
          <span>Enter 发送 · Shift+Enter 换行</span>
          <button className="send-button" onClick={submit} disabled={!text.trim() || busy} aria-label="发送给架构师"><ArrowUp size={15} /></button>
        </div>
      </div>
    </aside>
  );
}
