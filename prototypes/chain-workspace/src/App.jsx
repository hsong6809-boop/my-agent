import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Database, RotateCcw, X } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceHeader, GoalComposer } from "./components/WorkspaceHeader";
import { ChainCanvas } from "./components/ChainCanvas";
import { Inspector } from "./components/Inspector";
import { RunStatusBar } from "./components/RunStatusBar";
import { AddNodeDialog, NewChainDialog } from "./components/Dialogs";
import { CHAIN_PRESETS, PRESETS, ROLES, createNodes, pickPreset } from "./data";
import { createChainDefinition, createNodeRun, createRunSnapshot, isoNow } from "./core/models";
import { ChainRuntime } from "./runtime/chain-runtime";
import { MockExecutor } from "./runtime/mock-executor";
import { LocalStorageStorage } from "./runtime/storage";

function bootRuntime() {
  try {
    const runtime = new ChainRuntime({
      storage: new LocalStorageStorage(window.localStorage),
      executor: new MockExecutor({ stepDelayMs: 220 }),
      knownRoles: new Set(Object.keys(ROLES)),
      maxParallel: 4,
    });
    const seeded = runtime.listChains().length === 0;
    if (seeded) {
      for (const preset of CHAIN_PRESETS) {
        const definition = PRESETS[preset.preset];
        runtime.saveChain(createChainDefinition({
          id: preset.id,
          title: preset.title,
          goal: definition.goal,
          nodes: createNodes(preset.preset, definition.goal),
        }));
      }
    }
    runtime.recoverInterruptedRuns();
    return { runtime, seeded };
  } catch (error) {
    return { error };
  }
}

function relativeTime(value) {
  const elapsed = Date.now() - new Date(value).getTime();
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
  return `${Math.floor(elapsed / 86_400_000)} 天前`;
}

function StartupError({ error, onReset }) {
  return (
    <main className="startup-error">
      <div className="startup-error-card">
        <div className="startup-error-icon"><Database size={22} /></div>
        <h1>本地链路数据无法读取</h1>
        <p>{error.message}</p>
        <p>现有数据没有被覆盖。你可以重置本地原型数据后重新开始。</p>
        <button className="primary-button" onClick={onReset}>重置本地数据</button>
      </div>
    </main>
  );
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const embedded = params.get("embedded") === "1";
  const [boot] = useState(bootRuntime);
  const runtime = boot.runtime;
  const initialChains = runtime ? runtime.listChains() : [];
  const initialChain = initialChains[0] ?? null;
  const [chains, setChains] = useState(initialChains);
  const [activeChainId, setActiveChainId] = useState(initialChain?.id ?? null);
  const [chain, setChain] = useState(initialChain);
  const [run, setRun] = useState(() => {
    if (!runtime || !initialChain) return null;
    const latest = runtime.listRuns(initialChain.id)[0];
    if (latest) return latest;
    return boot.seeded ? runtime.startRun(initialChain.id, { goal: initialChain.goal }) : null;
  });
  const [selectedNodeId, setSelectedNodeId] = useState(initialChain?.nodes.find((node) => node.stage === "execute")?.id ?? initialChain?.nodes[0]?.id ?? null);
  const [dirty, setDirty] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [toast, setToast] = useState(null);
  const [theme, setTheme] = useState(params.get("theme") === "dark" ? "dark" : "light");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [follow, setFollow] = useState(true);
  const [connectionSource, setConnectionSource] = useState(null);
  const [storageError, setStorageError] = useState(null);
  const canvasRef = useRef(null);

  const selectedNode = chain?.nodes.find((node) => node.id === selectedNodeId) ?? chain?.nodes[0] ?? null;
  const displayRun = useMemo(() => {
    const base = run?.chainId === chain?.id ? run : createRunSnapshot(chain);
    return {
      ...base,
      nodes: Object.fromEntries(chain.nodes.map((node) => {
        const nodeRun = base.nodes[node.id] ?? createNodeRun();
        return [node.id, { ...nodeRun, elapsed: Math.round((nodeRun.usage?.elapsedMs ?? 0) / 1000) }];
      })),
    };
  }, [run, chain]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!runtime) return undefined;
    return runtime.subscribe((event) => {
      setChains(runtime.listChains());
      if (event.run) setRun(event.run);
      if (event.error) setStorageError(event.error);
    });
  }, [runtime]);

  useEffect(() => {
    function onKeyDown(event) {
      if (event.key === "Escape") setConnectionSource(null);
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

  if (boot.error) {
    return <StartupError error={boot.error} onReset={() => { window.localStorage.removeItem("chain-workspace:v1"); window.location.reload(); }} />;
  }

  function notify(message) {
    setToast(message);
  }

  function saveChain() {
    const next = { ...chain, version: chain.version + 1, updatedAt: isoNow() };
    try {
      const saved = runtime.saveChain(next);
      setChain(saved);
      setDirty(false);
      notify(`已保存为 v${saved.version}`);
    } catch (error) {
      notify(error.errors?.[0]?.message ?? error.message);
    }
  }

  function startRun() {
    try {
      if (run?.chainId === chain.id && run.status === "paused") {
        setRun(runtime.resumeRun(run.id));
        notify("已继续运行");
      } else {
        setRun(runtime.startRun(chain.id, { goal: chain.goal }));
        notify("链路已启动");
      }
    } catch (error) {
      notify(error.message);
    }
  }

  function pauseRun() {
    if (!run) return;
    setRun(runtime.pauseRun(run.id));
    notify("运行已暂停，当前进度已保留");
  }

  function cancelRun() {
    if (!run) return;
    setRun(runtime.cancelRun(run.id));
    notify("运行已取消");
  }

  function retryNode(nodeId) {
    if (!run || run.chainId !== chain.id) {
      notify("请先启动一次链路，再试运行单个节点");
      return;
    }
    try {
      setRun(runtime.retryNode(run.id, nodeId));
      setSelectedNodeId(nodeId);
      notify("已从当前节点重新运行，下游将依次刷新");
    } catch (error) {
      notify(error.message);
    }
  }

  function simulateReject() {
    const reviewer = chain.nodes.find((node) => node.role === "reviewer");
    if (!reviewer) return;
    runtime.setFailNodes([reviewer.id]);
    if (!run || !["succeeded", "failed", "waiting", "cancelled"].includes(run.status)) {
      notify("已设置Mock验收失败，将在下次执行验收节点时生效");
      return;
    }
    try {
      setRun(runtime.retryNode(run.id, reviewer.id));
      setSelectedNodeId(reviewer.id);
      notify("正在模拟验收不通过");
    } catch (error) {
      notify(error.message);
    }
  }

  function confirmReview() {
    if (!run) return;
    setRun(runtime.confirmReview(run.id));
    notify("已人工确认通过，继续交付");
  }

  function rework() {
    const reviewer = chain.nodes.find((node) => node.role === "reviewer");
    const target = chain.nodes.find((node) => node.id === reviewer?.dependsOn[0])
      ?? chain.nodes.find((node) => node.role === "writer")
      ?? chain.nodes.find((node) => node.role === "researcher")
      ?? chain.nodes[0];
    if (!target) return;
    runtime.setFailNodes([]);
    retryNode(target.id);
  }

  function saveNode(nextNode) {
    setChain((current) => ({ ...current, nodes: current.nodes.map((node) => node.id === nextNode.id ? nextNode : node) }));
    setDirty(true);
    notify("节点修改已应用，保存链路后生成新版本");
  }

  function deleteNode(nodeId) {
    if (!window.confirm("删除这个节点？依赖它的下游节点会断开连接。")) return;
    const nodes = chain.nodes.filter((node) => node.id !== nodeId).map((node) => ({ ...node, dependsOn: node.dependsOn.filter((id) => id !== nodeId) }));
    setChain((current) => ({ ...current, nodes }));
    setSelectedNodeId(nodes[0]?.id ?? null);
    setDirty(true);
    notify("节点已删除，保存链路后生效");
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
    setChain((current) => ({ ...current, nodes: [...current.nodes, node] }));
    setSelectedNodeId(id);
    setDirty(true);
    setDialog(null);
    notify("节点已添加，可在右侧编辑提示词");
  }

  function connectNodes(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const target = chain.nodes.find((node) => node.id === targetId);
    if (target.dependsOn.includes(sourceId)) {
      notify("这两个节点已经存在依赖");
      setConnectionSource(null);
      return;
    }
    const next = {
      ...chain,
      version: chain.version + 1,
      updatedAt: isoNow(),
      nodes: chain.nodes.map((node) => node.id === targetId ? { ...node, dependsOn: [...node.dependsOn, sourceId] } : node),
    };
    try {
      const saved = runtime.saveChain(next);
      setChain(saved);
      setDirty(false);
      setConnectionSource(null);
      notify(`已建立依赖：${chain.nodes.find((node) => node.id === sourceId)?.title} → ${target.title}`);
    } catch (error) {
      notify(error.errors?.[0]?.message ?? error.message);
      setConnectionSource(null);
    }
  }

  function generateChain(nextGoal, createNew = false) {
    setGenerating(true);
    window.setTimeout(() => {
      try {
        const preset = pickPreset(nextGoal);
        const definition = createChainDefinition({
          id: createNew ? undefined : chain.id,
          title: createNew ? nextGoal.slice(0, 18) : chain.title,
          goal: nextGoal,
          nodes: createNodes(preset, nextGoal),
          version: createNew ? 1 : chain.version + 1,
          createdAt: createNew ? undefined : chain.createdAt,
        });
        const saved = runtime.saveChain(definition);
        setChains(runtime.listChains());
        setActiveChainId(saved.id);
        setChain(saved);
        setRun(null);
        setSelectedNodeId(saved.nodes[0]?.id ?? null);
        setDirty(false);
        setGenerating(false);
        setDialog(null);
        notify(`已生成 ${saved.nodes.length} 个节点，可逐项调整后运行`);
      } catch (error) {
        setGenerating(false);
        notify(error.message);
      }
    }, 550);
  }

  function selectChain(nextChain) {
    const stored = runtime.getChain(nextChain.id);
    if (!stored) return;
    setActiveChainId(stored.id);
    setChain(stored);
    setRun(runtime.listRuns(stored.id)[0] ?? null);
    setSelectedNodeId(stored.nodes.find((node) => node.stage === "execute")?.id ?? stored.nodes[0]?.id ?? null);
    setDirty(false);
    setSidebarOpen(false);
    setConnectionSource(null);
  }

  function exportChain() {
    const payload = JSON.stringify(chain, null, 2);
    const url = URL.createObjectURL(new Blob([payload], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${chain.title}.chain.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    notify("链路定义已导出");
  }

  const sidebarChains = chains.map((item) => ({ ...item, updated: relativeTime(item.updatedAt) }));

  return (
    <div className={`app-shell ${embedded ? "embedded" : ""} ${inspectorOpen ? "" : "inspector-closed"}`}>
      {!embedded && (
        <Sidebar
          chains={sidebarChains}
          runs={runtime.listRuns().slice(0, 3)}
          activeChain={activeChainId}
          onSelectChain={selectChain}
          onNewChain={() => setDialog("new")}
          theme={theme}
          onToggleTheme={() => setTheme((value) => value === "dark" ? "light" : "dark")}
        />
      )}
      {!embedded && sidebarOpen && <button className="sidebar-scrim" aria-label="关闭链路导航" onClick={() => setSidebarOpen(false)} />}

      <main className="workspace-main">
        <WorkspaceHeader
          title={chain.title}
          version={chain.version}
          dirty={dirty}
          runStatus={displayRun.status}
          onSave={saveChain}
          onRun={startRun}
          onPause={pauseRun}
          onCancel={cancelRun}
          onExport={exportChain}
          onOpenSidebar={() => setSidebarOpen(true)}
          onToggleInspector={() => setInspectorOpen((value) => !value)}
        />

        {storageError && (
          <div className="storage-error" role="alert">
            <AlertCircle size={14} />
            <span>本地保存失败：{storageError.message}</span>
            <button onClick={() => setStorageError(null)} aria-label="关闭保存错误"><X size={13} /></button>
          </div>
        )}

        <div className="workspace-body">
          <section className="chain-main">
            <GoalComposer
              goal={chain.goal}
              onChange={(goal) => { setChain((current) => ({ ...current, goal })); setDirty(true); }}
              onGenerate={() => generateChain(chain.goal)}
              generating={generating}
            />
            {displayRun.status === "waiting" && (
              <div className="review-banner" role="alert">
                <AlertCircle size={16} />
                <div>
                  <strong>验收未通过</strong>
                  <span>{displayRun.nodes[displayRun.waitingNodeId]?.error?.message ?? "验收节点要求返工"}</span>
                </div>
                <button className="secondary-button" onClick={rework}><RotateCcw size={13} />返工并重试</button>
                <button className="primary-button" onClick={confirmReview}><CheckCircle2 size={13} />人工确认通过</button>
              </div>
            )}
            <ChainCanvas
              nodes={chain.nodes}
              run={displayRun}
              selectedNodeId={selectedNode?.id}
              onSelectNode={(nodeId) => {
                if (connectionSource && connectionSource !== nodeId) connectNodes(connectionSource, nodeId);
                else setSelectedNodeId(nodeId);
              }}
              onRetryNode={retryNode}
              onAddNode={() => setDialog("add")}
              follow={follow}
              onToggleFollow={() => setFollow((value) => !value)}
              connectionSource={connectionSource}
              onStartConnection={setConnectionSource}
              onCompleteConnection={connectNodes}
              canvasRef={canvasRef}
            />
          </section>

          {inspectorOpen && selectedNode && (
            <Inspector
              node={selectedNode}
              nodes={chain.nodes}
              run={displayRun.nodes[selectedNode.id]}
              onClose={() => setInspectorOpen(false)}
              onSave={saveNode}
              onDelete={deleteNode}
              onRunNode={retryNode}
              onSimulateReject={simulateReject}
            />
          )}
        </div>

        <RunStatusBar nodes={chain.nodes} run={displayRun} />
      </main>

      {dialog === "new" && <NewChainDialog onClose={() => setDialog(null)} onCreate={(value) => generateChain(value, true)} />}
      {dialog === "add" && <AddNodeDialog nodes={chain.nodes} onClose={() => setDialog(null)} onAdd={addNode} />}
      {toast && <div className="toast" role="status"><CheckCircle2 size={15} />{toast}</div>}
    </div>
  );
}
