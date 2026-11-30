import { ChevronDown, Copy, Save, Trash2 } from "lucide-react";

const TYPE_OPTIONS = [
  ["agent", "Agent · 智能任务"],
  ["script", "Script · 确定性脚本"],
  ["processor", "Processor · 结构化处理"],
  ["tool", "Tool / MCP · 外部能力"],
  ["retrieval", "Retrieval · 知识检索"],
  ["map", "Map / Fan-out · 列表展开"],
  ["input", "Input · 用户补充输入"],
  ["human", "Human · 人工审核"],
  ["subchain", "Subchain · 固定子链路"],
  ["validator", "Validator · 验收器"],
];

export function NodeInspector({ node, nodes, onChange, onDelete, onDuplicate }) {
  if (!node) {
    return (
      <aside className="node-inspector empty">
        <p>选择一个节点查看配置</p>
      </aside>
    );
  }
  const config = node.config ?? {};
  const updateConfig = (patch) => onChange({ ...node, config: { ...config, ...patch } });

  return (
    <aside className="node-inspector" aria-label="节点配置">
      <header className="inspector-title">
        <div>
          <span>节点配置</span>
          <strong>{node.name}</strong>
        </div>
        <div className="inspector-title-actions">
          <button className="icon-button" onClick={onDuplicate} aria-label="复制节点"><Copy size={14} /></button>
          <button className="icon-button danger" onClick={onDelete} aria-label="删除节点"><Trash2 size={14} /></button>
        </div>
      </header>

      <div className="inspector-scroll">
        <label className="field-label" htmlFor="node-name">节点名称</label>
        <input id="node-name" className="text-input" value={node.name} onChange={(event) => onChange({ ...node, name: event.target.value })} />

        <label className="field-label" htmlFor="node-type">节点类型</label>
        <div className="select-wrap">
          <select id="node-type" value={node.type} onChange={(event) => onChange({ ...node, type: event.target.value, config: {} })}>
            {TYPE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <ChevronDown size={13} />
        </div>

        {node.type === "agent" && (
          <>
            <label className="field-label" htmlFor="agent-prompt">提示词</label>
            <textarea id="agent-prompt" className="prompt-textarea" rows={8} value={config.prompt ?? ""} onChange={(event) => updateConfig({ prompt: event.target.value })} />
            <div className="variable-chips">
              <button onClick={() => updateConfig({ prompt: `${config.prompt ?? ""} {{input.goal}}` })}>{"{{input.goal}}"}</button>
              <button onClick={() => updateConfig({ prompt: `${config.prompt ?? ""} {{upstream.output}}` })}>{"{{upstream.output}}"}</button>
            </div>
            <label className="field-label" htmlFor="agent-model">模型</label>
            <div className="select-wrap">
              <select id="agent-model" value={config.model ?? "default"} onChange={(event) => updateConfig({ model: event.target.value })}>
                <option value="default">跟随主程序</option>
                <option value="gpt-5.2-codex">gpt-5.2-codex</option>
                <option value="gpt-5.2">gpt-5.2</option>
              </select>
              <ChevronDown size={13} />
            </div>
            <label className="field-label" htmlFor="agent-skills">绑定Skill</label>
            <input id="agent-skills" className="text-input" value={(config.skills ?? []).join(", ")} onChange={(event) => updateConfig({ skills: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} placeholder="例如：script-writing, story-bible" />
          </>
        )}

        {node.type === "script" && (
          <>
            <label className="field-label" htmlFor="script-ref">脚本引用</label>
            <input id="script-ref" className="text-input" value={config.scriptRef ?? ""} onChange={(event) => updateConfig({ scriptRef: event.target.value })} placeholder="builtin:json-transform" />
            <label className="field-label" htmlFor="script-runtime">运行时</label>
            <div className="select-wrap">
              <select id="script-runtime" value={config.runtime ?? "sandbox"} onChange={(event) => updateConfig({ runtime: event.target.value })}>
                <option value="sandbox">受限沙箱</option>
                <option value="builtin">内置处理器</option>
              </select>
              <ChevronDown size={13} />
            </div>
            <label className="field-label" htmlFor="script-params">参数JSON</label>
            <textarea id="script-params" className="schema-textarea" rows={5} value={config.params ?? "{}"} onChange={(event) => updateConfig({ params: event.target.value })} />
          </>
        )}

        {node.type === "processor" && (
          <>
            <label className="field-label" htmlFor="processor-op">操作类型</label>
            <div className="select-wrap">
              <select id="processor-op" value={config.operation ?? "map"} onChange={(event) => updateConfig({ operation: event.target.value })}>
                <option value="map">字段映射</option>
                <option value="filter">过滤</option>
                <option value="merge">合并</option>
                <option value="template">模板渲染</option>
              </select>
              <ChevronDown size={13} />
            </div>
            <label className="field-label" htmlFor="processor-rules">规则JSON</label>
            <textarea id="processor-rules" className="schema-textarea" rows={6} value={config.rules ?? "{}"} onChange={(event) => updateConfig({ rules: event.target.value })} />
          </>
        )}

        {node.type === "tool" && (
          <>
            <label className="field-label" htmlFor="tool-name">工具</label>
            <input id="tool-name" className="text-input" value={config.toolName ?? ""} onChange={(event) => updateConfig({ toolName: event.target.value })} placeholder="例如：web.search" />
            <label className="field-label" htmlFor="tool-params">参数映射JSON</label>
            <textarea id="tool-params" className="schema-textarea" rows={6} value={config.params ?? "{}"} onChange={(event) => updateConfig({ params: event.target.value })} />
          </>
        )}

        {node.type === "retrieval" && (
          <>
            <label className="field-label" htmlFor="retrieval-source">数据源</label>
            <input id="retrieval-source" className="text-input" value={config.source ?? "project"} onChange={(event) => updateConfig({ source: event.target.value })} />
            <label className="field-label" htmlFor="retrieval-topk">TopK</label>
            <input id="retrieval-topk" className="text-input" type="number" min="1" max="20" value={config.topK ?? 5} onChange={(event) => updateConfig({ topK: Number(event.target.value) })} />
          </>
        )}

        {node.type === "map" && (
          <>
            <label className="field-label" htmlFor="map-source">列表来源字段</label>
            <input id="map-source" className="text-input" value={config.listSource ?? "items"} onChange={(event) => updateConfig({ listSource: event.target.value })} />
            <div className="settings-grid">
              <div>
                <label className="field-label" htmlFor="map-max">最大展开数</label>
                <input id="map-max" className="text-input" type="number" min="1" max="20" value={config.maxItems ?? 10} onChange={(event) => updateConfig({ maxItems: Number(event.target.value) })} />
              </div>
              <div>
                <label className="field-label" htmlFor="map-concurrency">并发数</label>
                <input id="map-concurrency" className="text-input" type="number" min="1" max="4" value={config.concurrency ?? 2} onChange={(event) => updateConfig({ concurrency: Number(event.target.value) })} />
              </div>
            </div>
            <label className="field-label" htmlFor="map-failure">失败策略</label>
            <div className="select-wrap">
              <select id="map-failure" value={config.failurePolicy ?? "collect"} onChange={(event) => updateConfig({ failurePolicy: event.target.value })}>
                <option value="fail-fast">整体失败</option>
                <option value="skip">跳过失败项</option>
                <option value="collect">收集后继续</option>
              </select>
              <ChevronDown size={13} />
            </div>
            <label className="field-label" htmlFor="map-merge">合并规则</label>
            <textarea id="map-merge" className="schema-textarea" rows={4} value={config.mergeRule ?? "array"} onChange={(event) => updateConfig({ mergeRule: event.target.value })} />
          </>
        )}

        {(node.type === "input" || node.type === "human") && (
          <>
            <label className="field-label" htmlFor="interaction-fields">表单字段JSON</label>
            <textarea id="interaction-fields" className="schema-textarea" rows={7} value={config.fields ?? '[{"name":"decision","type":"text","required":true}]'} onChange={(event) => updateConfig({ fields: event.target.value })} />
            <label className="field-label" htmlFor="interaction-description">说明文案</label>
            <textarea id="interaction-description" className="prompt-textarea" rows={4} value={config.description ?? ""} onChange={(event) => updateConfig({ description: event.target.value })} />
          </>
        )}

        {node.type === "subchain" && (
          <>
            <label className="field-label" htmlFor="subchain-id">固定链路</label>
            <input id="subchain-id" className="text-input" value={config.chainId ?? ""} onChange={(event) => updateConfig({ chainId: event.target.value })} placeholder="chain asset id" />
            <label className="field-label" htmlFor="subchain-version">版本</label>
            <input id="subchain-version" className="text-input" value={config.versionNo ?? "latest"} onChange={(event) => updateConfig({ versionNo: event.target.value })} />
          </>
        )}

        {node.type === "validator" && (
          <>
            <label className="field-label" htmlFor="validator-schema">JSON Schema</label>
            <textarea id="validator-schema" className="schema-textarea" rows={7} value={config.schema ?? '{"type":"object"}'} onChange={(event) => updateConfig({ schema: event.target.value })} />
            <label className="field-label" htmlFor="validator-threshold">最低通过分数</label>
            <input id="validator-threshold" className="text-input" type="number" min="0" max="100" value={config.threshold ?? 80} onChange={(event) => updateConfig({ threshold: Number(event.target.value) })} />
            <label className="field-label" htmlFor="validator-rework">返工目标节点</label>
            <input id="validator-rework" className="text-input" value={config.reworkNode ?? ""} onChange={(event) => updateConfig({ reworkNode: event.target.value })} placeholder="node id" />
          </>
        )}

        <div className="inspector-divider" />
        <label className="field-label">上游依赖</label>
        <div className="dependency-list">
          {nodes.filter((item) => item.id !== node.id).map((item) => (
            <label className="check-row" key={item.id}>
              <input
                type="checkbox"
                checked={(node.dependsOn ?? []).includes(item.id)}
                onChange={(event) => onChange({
                  ...node,
                  dependsOn: event.target.checked
                    ? [...(node.dependsOn ?? []), item.id]
                    : (node.dependsOn ?? []).filter((id) => id !== item.id),
                })}
              />
              <span>{item.name}</span>
            </label>
          ))}
        </div>

        <div className="settings-grid">
          <div>
            <label className="field-label" htmlFor="node-timeout">超时（秒）</label>
            <input id="node-timeout" className="text-input" type="number" min="1" value={node.timeout ?? 180} onChange={(event) => onChange({ ...node, timeout: Number(event.target.value) })} />
          </div>
          <div>
            <label className="field-label" htmlFor="node-retries">重试次数</label>
            <input id="node-retries" className="text-input" type="number" min="0" max="3" value={node.retries ?? 1} onChange={(event) => onChange({ ...node, retries: Number(event.target.value) })} />
          </div>
        </div>
      </div>

      <footer className="inspector-footer">
        <span>修改自动保存到临时草稿</span>
        <button className="button primary small" onClick={() => onChange(node)}><Save size={13} />应用</button>
      </footer>
    </aside>
  );
}
