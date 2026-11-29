import { useEffect } from "react";
import { Check, ChevronsDown, GitBranch, Plus } from "lucide-react";
import { STAGE_META } from "../data";
import { NodeCard } from "./NodeCard";

export function ChainCanvas({
  nodes,
  run,
  selectedNodeId,
  onSelectNode,
  onRetryNode,
  onAddNode,
  follow,
  onToggleFollow,
  connectionSource,
  onStartConnection,
  onCompleteConnection,
  canvasRef,
}) {
  const stageKeys = [...new Set(nodes.map((node) => node.stage))]
    .sort((a, b) => STAGE_META[a].order - STAGE_META[b].order);

  useEffect(() => {
    if (!follow || !canvasRef.current) return;
    const active = Object.entries(run.nodes).find(([, value]) => value.status === "running");
    if (!active) return;
    const card = canvasRef.current.querySelector(`[data-node-id="${active[0]}"]`);
    card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [follow, run, canvasRef]);

  function stageState(stageNodes) {
    const states = stageNodes.map((node) => run.nodes[node.id]?.status);
    if (states.every((state) => state === "succeeded")) return "done";
    if (states.some((state) => ["running", "waiting_permission"].includes(state))) return "active";
    if (states.some((state) => state === "failed")) return "failed";
    if (states.some((state) => state === "paused")) return "paused";
    return "pending";
  }

  return (
    <>
      <div className="canvas-toolbar">
        <div className="canvas-caption">
          <GitBranch size={14} />
          <span>执行链路</span>
          <span className="caption-count">{nodes.length} 个节点</span>
        </div>
        <div className="canvas-toolbar-actions">
          {connectionSource && (
            <span className="connection-hint">
              正在从「{nodes.find((node) => node.id === connectionSource)?.title}」连线，点击或拖到目标节点
              <button onClick={() => onStartConnection(null)}>取消</button>
            </span>
          )}
          <button className={`follow-button ${follow ? "active" : ""}`} onClick={onToggleFollow}>
            <ChevronsDown size={13} />
            跟随运行
          </button>
        </div>
      </div>
      <div className="canvas-scroll" ref={canvasRef}>
      <div className="chain-canvas">
        {stageKeys.map((stageKey, stageIndex) => {
          const stageNodes = nodes.filter((node) => node.stage === stageKey);
          const meta = STAGE_META[stageKey];
          const state = stageState(stageNodes);
          return (
            <section className={`chain-stage stage-${state}`} key={stageKey}>
              <div className="stage-rail" aria-hidden="true">
                <span className="stage-number">
                  {state === "done" ? <Check size={13} /> : meta.order}
                </span>
              </div>
              <div className="stage-body">
                <header className="stage-header">
                  <div>
                    <h2>{meta.label}</h2>
                    <span>{stageNodes.length > 1 ? `${stageNodes.length} 个节点并行` : stageNodes[0]?.role ? "串行节点" : "自定义节点"}</span>
                  </div>
                  {state === "active" && <span className="stage-live"><i />正在执行</span>}
                  {state === "done" && <span className="stage-done">已完成</span>}
                  {state === "paused" && <span className="stage-paused">已暂停</span>}
                </header>
                <div className={`node-grid ${stageNodes.length > 1 ? "parallel" : "single"}`}>
                  {stageNodes.map((node) => (
                    <div className="node-slot" data-node-id={node.id} key={node.id}>
                      <NodeCard
                        node={node}
                        run={run.nodes[node.id] ?? { status: "pending", progress: 0, logs: [], elapsed: 0, attempt: 1 }}
                        selected={selectedNodeId === node.id}
                        connecting={connectionSource === node.id}
                        onSelect={onSelectNode}
                        onRetry={onRetryNode}
                        onStartConnection={onStartConnection}
                        onCompleteConnection={onCompleteConnection}
                      />
                    </div>
                  ))}
                </div>
              </div>
              {stageIndex < stageKeys.length - 1 && <div className="stage-connector" aria-hidden="true" />}
            </section>
          );
        })}

        <button className="add-node-button" onClick={onAddNode}>
          <Plus size={15} />
          添加节点
          <span>放在当前链路末尾</span>
        </button>
      </div>
      </div>
    </>
  );
}
