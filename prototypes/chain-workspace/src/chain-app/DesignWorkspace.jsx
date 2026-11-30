import { useMemo, useState } from "react";
import {
  ArrowDown,
  Bot,
  Braces,
  Check,
  ChevronRight,
  CirclePlus,
  Database,
  FileInput,
  GitBranch,
  GripVertical,
  Layers3,
  Link2,
  ListChecks,
  Plus,
  Repeat2,
  Search,
  ShieldCheck,
  Split,
  Terminal,
  UserRoundCheck,
  Wrench,
} from "lucide-react";
import { ArchitectPanel } from "./ArchitectPanel";
import { NodeInspector } from "./NodeInspector";
import { TestPanel } from "./TestPanel";
import { FixPanel } from "./FixPanel";

const TYPE_META = {
  agent: { label: "Agent", icon: Bot, group: "智能节点" },
  script: { label: "Script", icon: Terminal, group: "确定性节点" },
  processor: { label: "Processor", icon: Braces, group: "确定性节点" },
  tool: { label: "Tool / MCP", icon: Wrench, group: "确定性节点" },
  retrieval: { label: "Retrieval", icon: Search, group: "确定性节点" },
  validator: { label: "Validator", icon: ShieldCheck, group: "确定性节点" },
  input: { label: "Input", icon: FileInput, group: "协作节点" },
  human: { label: "Human", icon: UserRoundCheck, group: "协作节点" },
  subchain: { label: "Subchain", icon: GitBranch, group: "协作节点" },
  map: { label: "Map / Fan-out", icon: Split, group: "协作节点" },
};

const GROUPS = ["智能节点", "确定性节点", "协作节点"];
const MVP_TYPES = new Set(["agent", "script", "processor", "human", "validator"]);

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

export function DesignWorkspace({
  definition,
  selectedNodeId,
  onSelectNode,
  onChangeNode,
  onAddNode,
  onDeleteNode,
  onDuplicateNode,
  onConnect,
  phase,
  onPhaseChange,
  validation,
  testInput,
  setTestInput,
  onRunTest,
  testReport,
  testing,
  onFix,
  fixing,
  versionName,
  setVersionName,
  onFixChain,
  canFix,
  messages,
  onSendArchitect,
  architectBusy,
  onStopArchitect,
  budget,
  availableTypes = MVP_TYPES,
}) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const layers = useMemo(() => getLayers(definition.nodes), [definition.nodes]);
  const selectedNode = definition.nodes.find((node) => node.id === selectedNodeId);

  return (
    <div className="design-workspace">
      <header className="design-header">
        <div className="design-title">
          <span className="status-badge draft">临时链路</span>
          <h1>{definition.name}</h1>
          <span>{definition.nodes.length} 个节点</span>
        </div>
        <div className="phase-switch" role="tablist" aria-label="链路设计阶段">
          <button role="tab" aria-selected={phase === "design"} className={phase === "design" ? "active" : ""} onClick={() => onPhaseChange("design")}>设计</button>
          <button role="tab" aria-selected={phase === "test"} className={phase === "test" ? "active" : ""} onClick={() => onPhaseChange("test")}>测试</button>
          <button role="tab" aria-selected={phase === "fixed"} className={phase === "fixed" ? "active" : ""} onClick={() => onPhaseChange("fixed")}>固定</button>
        </div>
      </header>

      {phase === "design" && (
        <div className="design-grid">
          <ArchitectPanel messages={messages} onSend={onSendArchitect} busy={architectBusy} onStop={onStopArchitect} budget={budget} />
          <main className="graph-workspace">
            <div className="graph-toolbar">
              <div><GitBranch size={14} />链路图<span>{definition.nodes.length} 节点</span></div>
              <div>
                <span className={`validation-indicator ${validation.valid ? "valid" : "invalid"}`}>
                  {validation.valid ? <Check size={12} /> : <AlertDot />}
                  {validation.valid ? "结构有效" : `${validation.errors.length} 个问题`}
                </span>
                <button className="button secondary small" onClick={() => setPaletteOpen((value) => !value)}><Plus size={13} />添加节点</button>
              </div>
            </div>

            {paletteOpen && (
              <div className="node-palette">
                <div className="palette-header">
                  <strong>添加能力节点</strong>
                  <button className="icon-button" onClick={() => setPaletteOpen(false)} aria-label="关闭节点面板">×</button>
                </div>
                {GROUPS.map((group) => (
                  <div className="palette-group" key={group}>
                    <span>{group}</span>
                    <div>
                      {Object.entries(TYPE_META).filter(([, meta]) => meta.group === group).map(([type, meta]) => {
                        const Icon = meta.icon;
                        const disabled = !availableTypes.has(type);
                        return (
                          <button key={type} disabled={disabled} onClick={() => { onAddNode(type); setPaletteOpen(false); }}>
                            <Icon size={15} />
                            <strong>{meta.label}</strong>
                            <small>{disabled ? "即将支持" : "添加"}</small>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="graph-scroll">
              <div className="graph-canvas">
                {layers.map((layer, layerIndex) => (
                  <div className="graph-layer" key={`${layer.map((node) => node.id).join("-")}-${layerIndex}`}>
                    {layerIndex > 0 && <div className="layer-connector"><ArrowDown size={13} /></div>}
                    <div className={`layer-nodes ${layer.length > 1 ? "parallel" : ""}`}>
                      {layer.map((node) => {
                        const meta = TYPE_META[node.type] ?? TYPE_META.agent;
                        const Icon = meta.icon;
                        return (
                          <article
                            className={`graph-node ${selectedNodeId === node.id ? "selected" : ""}`}
                            key={node.id}
                            onClick={() => onSelectNode(node.id)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") onSelectNode(node.id); }}
                            onDragOver={(event) => { if (event.dataTransfer.types.includes("text/chain-node")) event.preventDefault(); }}
                            onDrop={(event) => {
                              const sourceId = event.dataTransfer.getData("text/chain-node");
                              if (sourceId && sourceId !== node.id) onConnect(sourceId, node.id);
                            }}
                          >
                            <div className="graph-node-top">
                              <GripVertical size={13} className="drag-handle" />
                              <div className="graph-node-icon"><Icon size={15} /></div>
                              <div className="graph-node-title">
                                <strong>{node.name}</strong>
                                <span>{meta.label}</span>
                              </div>
                              <button
                                className="node-port output"
                                aria-label={`从 ${node.name} 建立依赖`}
                                draggable
                                onDragStart={(event) => event.dataTransfer.setData("text/chain-node", node.id)}
                                onClick={(event) => { event.stopPropagation(); onConnect(node.id, null); }}
                              />
                            </div>
                            <p>{node.config?.prompt?.slice(0, 72) || node.config?.operation || node.config?.scriptRef || "等待配置"}</p>
                            <div className="graph-node-footer">
                              <span><Link2 size={11} />{node.dependsOn?.length ?? 0} 个上游</span>
                              <span>{node.timeout ?? 180}s</span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                ))}
                <button className="add-node-canvas" onClick={() => setPaletteOpen(true)}><CirclePlus size={15} />添加节点</button>
              </div>
            </div>
          </main>
          <NodeInspector
            node={selectedNode}
            nodes={definition.nodes}
            onChange={onChangeNode}
            onDelete={onDeleteNode}
            onDuplicate={onDuplicateNode}
          />
        </div>
      )}

      {phase === "test" && (
        <TestPanel
          definition={definition}
          testInput={testInput}
          setTestInput={setTestInput}
          onRunTest={onRunTest}
          report={testReport}
          testing={testing}
          onBack={() => onPhaseChange("design")}
          onContinue={() => onPhaseChange("fixed")}
        />
      )}

      {phase === "fixed" && (
        <FixPanel
          definition={definition}
          validation={validation}
          report={testReport}
          versionName={versionName}
          setVersionName={setVersionName}
          onFix={onFix}
          fixing={fixing}
          canFix={canFix}
          onFixChain={onFixChain}
          onBack={() => onPhaseChange("test")}
        />
      )}
    </div>
  );
}

function AlertDot() {
  return <span className="alert-dot">!</span>;
}
