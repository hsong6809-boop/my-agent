import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, RotateCcw, X } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceHeader, GoalComposer } from "./components/WorkspaceHeader";
import { ChainCanvas } from "./components/ChainCanvas";
import { Inspector } from "./components/Inspector";
import { RunStatusBar } from "./components/RunStatusBar";
import { AddNodeDialog, NewChainDialog } from "./components/Dialogs";
import {
  CHAIN_PRESETS,
  PRESETS,
  ROLES,
  STAGE_META,
  createDemoRun,
  createNodes,
  createRun,
  pickPreset,
} from "./data";

function orderedStages(nodes) {
  return [...new Set(nodes.map((node) => node.stage))]
    .sort((a, b) => STAGE_META[a].order - STAGE_META[b].order);
}

function activateStage(run, nodes, stage) {
  const next = { ...run, nodes: { ...run.nodes }, status: "running" };
  for (const node of nodes.filter((item) => item.stage === stage)) {
    next.nodes[node.id] = {
      status: "running",
      progress: 8,
      attempt: next.nodes[node.id]?.attempt ?? 1,
      elapsed: next.nodes[node.id]?.elapsed ?? 0,
      logs: [{ time: currentTime(), text: "任务已启动，正在读取上游输出" }],
    };
  }
  return next;
}

function currentTime() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function advanceRun(previous, definitions) {
  const running = Object.entries(previous.nodes).filter(([, value]) => value.status === "running");
  if (!running.length) return previous;

  const next = { ...previous, nodes: { ...previous.nodes } };
  let stageFinished = true;
  for (const [id, value] of running) {
    const progress = Math.min(100, value.progress + 22);
    const logs = [...value.logs];
    if (progress >= 46 && value.progress < 46) logs.push({ time: currentTime(), text: "已形成中间结果，正在检查输出契约" });
    if (progress >= 78 && value.progress < 78) logs.push({ time: currentTime(), text: "正在完成验证并整理交付摘要" });
    next.nodes[id] = { ...value, progress, elapsed: value.elapsed + 2, logs };
    if (progress < 100) stageFinished = false;
  }

  if (!stageFinished) return next;

  for (const [id] of running) {
    next.nodes[id] = { ...next.nodes[id], status: "succeeded", progress: 100, logs: [...next.nodes[id].logs, { time: currentTime(), text: "节点完成，输出已通过结构校验" }] };
  }

  const firstRunningId = running[0][0];
  const currentStage = definitions.find((node) => node.id === firstRunningId)?.stage;
  const stages = orderedStages(definitions);
  const nextStage = stages[stages.indexOf(currentStage) + 1];
  if (!nextStage) return { ...next, status: "succeeded" };
  return activateStage(next, definitions, nextStage);
}

export default function App() {
  const initialGoal = PRESETS.product.goal;
  const [chains, setChains] = useState(CHAIN_PRESETS);
  const [activeChainId, setActiveChainId] = useState("launch");
  const [chainTitle, setChainTitle] = useState("产品发布筹备");
  const [goal, setGoal] = useState(initialGoal);
  const [nodes, setNodes] = useState(() => createNodes("product", initialGoal));
  const [run, setRun] = useState(() => createDemoRun(createNodes("product", initialGoal)));
  const [selectedNodeId, setSelectedNodeId] = useState("market");
  const [version, setVersion] = useState(3);
  const [dirty, setDirty] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [toast, setToast] = useState(null);
  const [theme, setTheme] = useState("light");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [follow, setFollow] = useState(true);
  const canvasRef = useRef(null);

  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? nodes[0];

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (run.status !== "running") return;
    const timer = window.setInterval(() => {
      setRun((previous) => advanceRun(previous, nodes));
    }, 1700);
    return () => window.clearInterval(timer);
  }, [run.status, nodes]);

  useEffect(() => {
    function onKeyDown(event) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        setDialog("new");
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveChain();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function notify(message) {
    setToast(message);
  }

  function saveChain() {
    setVersion((value) => value + 1);
    setDirty(false);
    notify(`已保存为 v${version + 1}`);
  }

  function startRun() {
    if (run.status === "paused") {
      setRun((previous) => ({
        ...previous,
        status: "running",
        nodes: Object.fromEntries(Object.entries(previous.nodes).map(([id, value]) => [id, value.status === "paused" ? { ...value, status: "running" } : value])),
      }));
      notify("已继续运行");
      return;
    }
    const fresh = createRun(nodes);
    const firstStage = orderedStages(nodes)[0];
    setRun(firstStage ? activateStage(fresh, nodes, firstStage) : fresh);
    notify("链路已启动");
  }

  function pauseRun() {
    setRun((previous) => ({
      ...previous,
      status: "paused",
      nodes: Object.fromEntries(Object.entries(previous.nodes).map(([id, value]) => [id, value.status === "running" ? { ...value, status: "paused" } : value])),
    }));
    notify("运行已暂停，当前进度已保留");
  }

  function cancelRun() {
    setRun((previous) => ({
      ...previous,
      status: "cancelled",
      nodes: Object.fromEntries(Object.entries(previous.nodes).map(([id, value]) => [id, ["running", "paused"].includes(value.status) ? { ...value, status: "cancelled" } : value])),
    }));
    notify("运行已取消");
  }

  function retryNode(nodeId) {
    const downstream = new Set([nodeId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of nodes) {
        if (!downstream.has(node.id) && node.dependsOn.some((id) => downstream.has(id))) {
          downstream.add(node.id);
          changed = true;
        }
      }
    }
    setRun((previous) => {
      const next = { ...previous, nodes: { ...previous.nodes }, status: "running" };
      for (const id of downstream) {
        next.nodes[id] = id === nodeId
          ? { status: "running", progress: 8, attempt: (previous.nodes[id]?.attempt ?? 0) + 1, elapsed: 0, logs: [{ time: currentTime(), text: "正在按最新提示词重新执行" }] }
          : { status: "pending", progress: 0, attempt: previous.nodes[id]?.attempt ?? 1, elapsed: 0, logs: [] };
      }
      return next;
    });
    setSelectedNodeId(nodeId);
    notify("已从当前节点重新运行，下游将依次刷新");
  }

  function simulateReject() {
    const reviewer = nodes.find((node) => node.role === "reviewer");
    if (!reviewer) return;
    setRun((previous) => ({
      ...previous,
      status: "waiting",
      nodes: {
        ...previous.nodes,
        [reviewer.id]: {
          ...previous.nodes[reviewer.id],
          status: "failed",
          progress: 100,
          logs: [...(previous.nodes[reviewer.id]?.logs ?? []), { time: currentTime(), text: "验收未通过：定价页内容缺失，发布任务负责人不明确" }],
        },
      },
    }));
    setSelectedNodeId(reviewer.id);
    notify("已模拟验收不通过");
  }

  function confirmReview() {
    const reviewer = nodes.find((node) => node.role === "reviewer");
    const deliverStage = orderedStages(nodes).at(-1);
    setRun((previous) => {
      const next = {
        ...previous,
        status: "running",
        nodes: {
          ...previous.nodes,
          ...(reviewer ? { [reviewer.id]: { ...previous.nodes[reviewer.id], status: "succeeded", progress: 100 } } : {}),
        },
      };
      return deliverStage ? activateStage(next, nodes, deliverStage) : next;
    });
    notify("已人工确认通过，继续交付");
  }

  function saveNode(nextNode) {
    setNodes((current) => current.map((node) => node.id === nextNode.id ? nextNode : node));
    setDirty(true);
    notify("节点修改已应用，保存链路后生成新版本");
  }

  function deleteNode(nodeId) {
    if (!window.confirm("删除这个节点？依赖它的下游节点会断开连接。")) return;
    const remaining = nodes.filter((node) => node.id !== nodeId).map((node) => ({ ...node, dependsOn: node.dependsOn.filter((id) => id !== nodeId) }));
    setNodes(remaining);
    setRun(createRun(remaining));
    setSelectedNodeId(remaining[0]?.id ?? null);
    setDirty(true);
    notify("节点已删除");
  }

  function addNode(input) {
    const id = `custom-${Date.now()}`;
    const role = ROLES[input.role];
    const node = {
      id,
      stage: input.stage,
      role: input.role,
      title: input.title,
      prompt: `请完成「${input.title}」。读取上游结果，按输出契约返回结构化交付物，并说明验证方式。`,
      dependsOn: input.dependsOn,
      outputSchema: '{\n  "summary": "...",\n  "artifacts": ["..."],\n  "verification": "..."\n}',
      model: role.model,
      tools: [...role.tools],
      timeout: 180,
      retries: 1,
    };
    const next = [...nodes, node];
    setNodes(next);
    setRun(createRun(next));
    setSelectedNodeId(id);
    setDirty(true);
    setDialog(null);
    notify("节点已添加，可在右侧编辑提示词");
  }

  function generateChain(nextGoal, createNew = false) {
    setGenerating(true);
    window.setTimeout(() => {
      const preset = pickPreset(nextGoal);
      const nextNodes = createNodes(preset, nextGoal);
      const title = createNew ? nextGoal.slice(0, 18) : chainTitle;
      setGoal(nextGoal);
      setNodes(nextNodes);
      setRun(createRun(nextNodes));
      setSelectedNodeId(nextNodes[0]?.id ?? null);
      setVersion(createNew ? 1 : version + 1);
      setDirty(false);
      setGenerating(false);
      if (createNew) {
        const id = `chain-${Date.now()}`;
        setChains((current) => [{ id, title, preset, updated: "刚刚" }, ...current]);
        setActiveChainId(id);
        setChainTitle(title);
        setDialog(null);
      }
      notify(`已生成 ${nextNodes.length} 个节点，可逐项调整后运行`);
    }, 850);
  }

  function selectChain(chain) {
    const preset = PRESETS[chain.preset] ?? PRESETS.product;
    const nextNodes = createNodes(chain.preset, preset.goal);
    setActiveChainId(chain.id);
    setChainTitle(chain.title);
    setGoal(preset.goal);
    setNodes(nextNodes);
    setRun(createDemoRun(nextNodes));
    setSelectedNodeId(nextNodes.find((node) => node.stage === "execute")?.id ?? nextNodes[0]?.id);
    setVersion(3);
    setDirty(false);
    setSidebarOpen(false);
  }

  function exportChain() {
    const payload = JSON.stringify({ title: chainTitle, goal, version, nodes }, null, 2);
    const url = URL.createObjectURL(new Blob([payload], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${chainTitle}.chain.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    notify("链路定义已导出");
  }

  return (
    <div className={`app-shell ${inspectorOpen ? "" : "inspector-closed"}`}>
      <Sidebar
        chains={chains}
        activeChain={activeChainId}
        onSelectChain={selectChain}
        onNewChain={() => setDialog("new")}
        theme={theme}
        onToggleTheme={() => setTheme((value) => value === "dark" ? "light" : "dark")}
      />
      {sidebarOpen && <button className="sidebar-scrim" aria-label="关闭链路导航" onClick={() => setSidebarOpen(false)} />}

      <main className="workspace-main">
        <WorkspaceHeader
          title={chainTitle}
          version={version}
          dirty={dirty}
          runStatus={run.status}
          onSave={saveChain}
          onRun={startRun}
          onPause={pauseRun}
          onCancel={cancelRun}
          onExport={exportChain}
          onOpenSidebar={() => setSidebarOpen(true)}
          onToggleInspector={() => setInspectorOpen((value) => !value)}
        />

        <div className="workspace-body">
          <section className="chain-main">
            <GoalComposer goal={goal} onChange={setGoal} onGenerate={() => generateChain(goal)} generating={generating} />
            {run.status === "waiting" && (
              <div className="review-banner" role="alert">
                <AlertCircle size={16} />
                <div>
                  <strong>验收未通过</strong>
                  <span>定价页内容缺失，发布任务负责人不明确。可以选择返工或人工确认。</span>
                </div>
                <button className="secondary-button" onClick={() => retryNode(nodes.find((node) => node.role === "writer")?.id)}><RotateCcw size={13} />返工并重试</button>
                <button className="primary-button" onClick={confirmReview}><CheckCircle2 size={13} />人工确认通过</button>
                <button className="icon-button" onClick={() => setRun((previous) => ({ ...previous, status: "paused" }))} aria-label="关闭验收提示"><X size={14} /></button>
              </div>
            )}
            <ChainCanvas
              nodes={nodes}
              run={run}
              selectedNodeId={selectedNode?.id}
              onSelectNode={setSelectedNodeId}
              onRetryNode={retryNode}
              onAddNode={() => setDialog("add")}
              follow={follow}
              onToggleFollow={() => setFollow((value) => !value)}
              canvasRef={canvasRef}
            />
          </section>

          {inspectorOpen && selectedNode && (
            <Inspector
              node={selectedNode}
              nodes={nodes}
              run={run.nodes[selectedNode.id] ?? { status: "pending" }}
              onClose={() => setInspectorOpen(false)}
              onSave={saveNode}
              onDelete={deleteNode}
              onRunNode={retryNode}
              onSimulateReject={simulateReject}
            />
          )}
        </div>

        <RunStatusBar nodes={nodes} run={run} />
      </main>

      {dialog === "new" && <NewChainDialog onClose={() => setDialog(null)} onCreate={(value) => generateChain(value, true)} />}
      {dialog === "add" && <AddNodeDialog nodes={nodes} onClose={() => setDialog(null)} onAdd={addNode} />}
      {toast && <div className="toast" role="status"><CheckCircle2 size={15} />{toast}</div>}
    </div>
  );
}
