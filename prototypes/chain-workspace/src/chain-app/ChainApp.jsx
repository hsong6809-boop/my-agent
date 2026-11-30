import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, GitBranch, Moon, Sun } from "lucide-react";
import { ChainLibrary } from "./ChainLibrary";
import { DesignWorkspace } from "./DesignWorkspace";
import { UseWorkspace } from "./UseWorkspace";
import { CreateChainDialog, SedimentChainDialog } from "./ChainDialogs";
import { createBrowserStorage, getParentBridge } from "./storage";
import { createLocalDefinition, generateDefinition, modifyDefinition, sedimentDefinition } from "./architect";
import { createExecutorRegistry } from "./executors";
import { ChainRegistry } from "../runtime/chain-registry";
import { ChainEngine } from "../runtime/chain-engine";
import { ChainTestRunner } from "../runtime/test-runner";
import { createChainNode } from "../core/chain-model";
import { validateChainDefinition } from "../core/chain-validation";
import "./chain.css";

const MVP_TYPES = new Set(["agent", "script", "processor", "human", "validator"]);

function seedRegistry(registry) {
  const definition = createLocalDefinition("制作一个对标漫剧剧本的链路");
  const asset = registry.createAsset({ name: definition.name, description: definition.description, status: "draft", tags: ["漫剧", "创作"] });
  const draft = registry.createDraft(asset.id, { definition });
  const validation = registry.validateDraft(draft.id);
  const report = {
    id: "sample-report",
    name: "标准漫剧用例",
    passed: true,
    canFix: true,
    passRate: 1,
    passedRuns: 3,
    totalRuns: 3,
    executionMode: "real",
    averageCostUsd: 0.12,
    worstDurationMs: 260000,
    issues: [],
    createdAt: new Date().toISOString(),
  };
  const version = registry.fixDraft(draft.id, {
    fixedBy: "示例用户",
    confirmed: true,
    testReports: [report],
    validationReport: validation,
    pinnedDependencies: { modelVersions: { default: "main-program" }, skillVersions: {}, scriptVersions: {}, toolVersions: {}, executorVersions: { chain: "1" } },
  });

  const run = registry.createRun(version.id, { goal: "制作一集3分钟的赛博修仙悬疑漫剧剧本" }, { executionMode: "test" });
  run.status = "succeeded";
  run.output = { summary: "已完成角色小传、故事圣经、分场大纲和完整剧本。", artifacts: ["story-bible.md", "episode-01.md", "review.md"] };
  run.startedAt = new Date(Date.now() - 260000).toISOString();
  run.finishedAt = new Date().toISOString();
  run.usage = { tokens: 18420, costUsd: 0.12, toolCalls: 6, elapsedMs: 260000 };
  for (const nodeRun of Object.values(run.nodeRuns)) {
    nodeRun.status = "succeeded";
    nodeRun.progress = 100;
    nodeRun.details = { progress: 100 };
    nodeRun.output = { summary: `${nodeRun.nodeId} 已完成` };
  }
  registry.saveRun(run);

  const productDefinition = createLocalDefinition("为一款新的AI笔记应用制定发布计划");
  const productAsset = registry.createAsset({ name: "产品发布筹备", description: productDefinition.description, status: "draft", tags: ["产品", "发布"] });
  registry.createDraft(productAsset.id, { definition: productDefinition });
}

function boot() {
  try {
    const storage = createBrowserStorage();
    const registry = new ChainRegistry();
    const document = storage.load();
    if (document.assets.length) registry.loadState(document);
    else {
      seedRegistry(registry);
      storage.save(registry.exportState());
    }
    return { registry, storage, bridge: getParentBridge() };
  } catch (error) {
    return { error };
  }
}

function formatDuration(ms) {
  const seconds = Math.round((ms ?? 0) / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function defaultNode(type) {
  const base = { id: `node-${Date.now()}`, type, name: "新节点", dependsOn: [], timeout: 180000, retries: 0, permissions: [], inputSchema: { type: "object" }, outputSchema: { type: "object" } };
  const configs = {
    agent: { name: "智能任务", config: { prompt: "根据输入完成任务并输出结构化结果。", model: "default", skills: [] } },
    script: { name: "脚本处理", config: { scriptRef: "builtin:json-transform", runtime: "builtin", params: {} } },
    processor: { name: "结构化处理", config: { operation: "map", rules: {} } },
    human: { name: "人工确认", config: { description: "请确认当前结果。", fields: [{ name: "decision", label: "确认结果", type: "text", required: true }] } },
    validator: { name: "结果验收", config: { schema: { type: "object" }, threshold: 80, reworkNode: "" } },
    tool: { name: "工具调用", config: { toolName: "builtin:noop", params: {} } },
    retrieval: { name: "知识检索", config: { source: "project", topK: 5 } },
    input: { name: "补充输入", config: { fields: [{ name: "detail", label: "补充信息", type: "text", required: true }] } },
    subchain: { name: "子链路", config: { chainVersionId: "", inputMapping: {}, outputMapping: {} } },
    map: { name: "批量展开", config: { listSource: "items", maxItems: 10, concurrency: 2, timeout: 180000, failurePolicy: "collect", mergeRule: "array", subflow: { nodeIds: [] } } },
  };
  return createChainNode({ ...base, ...configs[type] });
}

export default function ChainApp() {
  const [bootState] = useState(boot);
  const registry = bootState.registry;
  const storage = bootState.storage;
  const bridge = bootState.bridge;
  const [assets, setAssets] = useState(() => registry?.listAssets() ?? []);
  const [drafts, setDrafts] = useState(() => registry?.listDrafts() ?? []);
  const [versions, setVersions] = useState(() => registry?.listVersions() ?? []);
  const [runs, setRuns] = useState(() => registry?.listRuns() ?? []);
  const [section, setSection] = useState("library");
  const [activeAssetId, setActiveAssetId] = useState(null);
  const [activeDraftId, setActiveDraftId] = useState(null);
  const [activeVersionId, setActiveVersionId] = useState(null);
  const [activeRun, setActiveRun] = useState(null);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [phase, setPhase] = useState("design");
  const [messages, setMessages] = useState([]);
  const [architectBusy, setArchitectBusy] = useState(false);
  const [budget, setBudget] = useState({ used: 0, limit: 60, repairs: 0 });
  const [testInput, setTestInput] = useState("制作一集 3 分钟的赛博修仙悬疑漫剧剧本，包含角色小传、分场大纲和完整台词。");
  const [testReport, setTestReport] = useState(null);
  const [testing, setTesting] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [versionName, setVersionName] = useState("");
  const [input, setInput] = useState("");
  const [dialog, setDialog] = useState(null);
  const [toast, setToast] = useState(null);
  const [theme, setTheme] = useState("light");
  const architectController = useRef(null);
  const engineRef = useRef(null);

  if (registry && !engineRef.current) {
    engineRef.current = new ChainEngine({ registry, executors: createExecutorRegistry(bridge), maxParallel: 4, executionMode: "use" });
  }

  const activeAsset = assets.find((asset) => asset.id === activeAssetId) ?? null;
  const activeDraft = drafts.find((draft) => draft.id === activeDraftId) ?? null;
  const activeVersion = versions.find((version) => version.id === activeVersionId) ?? null;
  const definition = activeDraft?.definition ?? activeVersion?.definition ?? null;
  const validation = useMemo(() => definition ? validateChainDefinition(definition, { maxParallel: 4 }) : { valid: false, errors: [], warnings: [] }, [definition]);

  const sync = useCallback(() => {
    if (!registry || !storage) return;
    setAssets(registry.listAssets());
    setDrafts(registry.listDrafts());
    setVersions(registry.listVersions());
    setRuns(registry.listRuns());
    storage.save(registry.exportState());
  }, [registry, storage]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!engineRef.current || !registry || !storage) return undefined;
    return engineRef.current.subscribe((event) => {
      if (!event.run) return;
      const current = registry.getRun(event.run.id);
      if (event.run.executionMode === "use") setActiveRun(current);
      setRuns(registry.listRuns());
      storage.save(registry.exportState());
    });
  }, [registry, storage]);

  function notify(message) {
    setToast(message);
  }

  function openDraft(draft) {
    setActiveDraftId(draft.id);
    setActiveAssetId(draft.chainId);
    setActiveVersionId(null);
    setActiveRun(null);
    setSelectedNodeId(draft.definition.nodes[0]?.id ?? null);
    setPhase("design");
    setTestReport(draft.testReports?.at(-1) ?? null);
    setVersionName(`v${registry.listVersions(draft.chainId).length + 1} · ${draft.definition.name}`);
    setMessages([{ id: "welcome", role: "assistant", content: "我已加载这条临时链路。你可以直接修改节点，或用自然语言告诉我想怎么调整。" }]);
    setSection("design");
  }

  function openAsset(asset, runId = null) {
    const stored = registry.getAsset(asset.id);
    if (!stored) return;
    const version = registry.getVersion(stored.defaultVersionId);
    if (!version) {
      const draft = registry.getDraft(stored.currentDraftId);
      if (draft) openDraft(draft);
      return;
    }
    setActiveAssetId(stored.id);
    setActiveVersionId(version.id);
    setActiveDraftId(null);
    setActiveRun(runId ? registry.getRun(runId) : null);
    setInput("");
    setSection("use");
  }

  function createDraftFromDefinition(nextDefinition, sourceAgentSessionId = null) {
    const asset = registry.createAsset({ name: nextDefinition.name, description: nextDefinition.description, status: "draft", tags: [] });
    const draft = registry.createDraft(asset.id, { definition: nextDefinition, sourceAgentSessionId });
    registry.validateDraft(draft.id);
    sync();
    openDraft(draft);
    return draft;
  }

  async function createChain(goal) {
    setDialog(null);
    setArchitectBusy(true);
    architectController.current = new AbortController();
    try {
      const result = await generateDefinition(goal, { bridge, signal: architectController.current.signal });
      createDraftFromDefinition(result.definition);
      setMessages([
        { id: "user-goal", role: "user", content: goal },
        { id: "architect-result", role: "assistant", content: `我已根据目标生成 ${result.definition.nodes.length} 个节点，并建立依赖、输出契约和测试用例。你可以继续调整。`, changes: result.changes },
      ]);
      setBudget({ used: 18, limit: 60, repairs: 0 });
      notify("临时链路已生成");
    } catch (error) {
      notify(error.message);
    } finally {
      setArchitectBusy(false);
    }
  }

  async function sedimentChain(goal, transcript) {
    setDialog(null);
    setArchitectBusy(true);
    const messages = transcript.split("\n").filter(Boolean).map((content, index) => ({ id: `sediment-${index}`, role: index % 2 === 0 ? "user" : "assistant", content }));
    try {
      const result = await sedimentDefinition(messages, goal, { bridge });
      createDraftFromDefinition(result.definition);
      setMessages([...messages, { id: "sediment-result", role: "assistant", content: "我已从会话中提取流程，生成临时链路。接下来需要试跑验证。", changes: result.changes }]);
      notify("会话已沉淀为临时链路");
    } catch (error) {
      notify(error.message);
    } finally {
      setArchitectBusy(false);
    }
  }

  async function sendArchitect(text) {
    if (!activeDraft) return;
    setMessages((current) => [...current, { id: `user-${Date.now()}`, role: "user", content: text }]);
    setArchitectBusy(true);
    architectController.current = new AbortController();
    try {
      const result = await modifyDefinition(activeDraft.definition, text, { bridge, signal: architectController.current.signal });
      registry.updateDraft(activeDraft.id, { definition: result.definition, testReports: [] });
      sync();
      setTestReport(null);
      setMessages((current) => [...current, { id: `architect-${Date.now()}`, role: "assistant", content: "修改已应用，结构校验已更新。", changes: result.changes }]);
      setBudget((current) => ({ ...current, used: Math.min(current.limit, current.used + 8), repairs: current.repairs + 1 }));
      notify("架构师已修改链路");
    } catch (error) {
      notify(error.message);
    } finally {
      setArchitectBusy(false);
    }
  }

  function stopArchitect() {
    architectController.current?.abort();
    setArchitectBusy(false);
    notify("已停止架构师，当前草稿已保留");
  }

  function changeNode(nextNode) {
    if (!activeDraft) return;
    const definition = { ...activeDraft.definition, nodes: activeDraft.definition.nodes.map((node) => node.id === nextNode.id ? nextNode : node) };
    registry.updateDraft(activeDraft.id, { definition, testReports: [] });
    setTestReport(null);
    sync();
  }

  function addNode(type) {
    if (!MVP_TYPES.has(type)) return;
    const node = defaultNode(type);
    const definition = { ...activeDraft.definition, nodes: [...activeDraft.definition.nodes, node] };
    registry.updateDraft(activeDraft.id, { definition, testReports: [] });
    setSelectedNodeId(node.id);
    setTestReport(null);
    sync();
    notify("节点已添加");
  }

  function deleteNode(nodeId) {
    const nodes = activeDraft.definition.nodes.filter((node) => node.id !== nodeId).map((node) => ({ ...node, dependsOn: node.dependsOn.filter((id) => id !== nodeId) }));
    registry.updateDraft(activeDraft.id, { definition: { ...activeDraft.definition, nodes }, testReports: [] });
    setSelectedNodeId(nodes[0]?.id ?? null);
    setTestReport(null);
    sync();
    notify("节点已删除");
  }

  function duplicateNode(nodeId) {
    const source = activeDraft.definition.nodes.find((node) => node.id === nodeId);
    const copy = { ...structuredClone(source), id: `node-${Date.now()}`, name: `${source.name} 副本` };
    const definition = { ...activeDraft.definition, nodes: [...activeDraft.definition.nodes, copy] };
    registry.updateDraft(activeDraft.id, { definition, testReports: [] });
    setSelectedNodeId(copy.id);
    setTestReport(null);
    sync();
    notify("节点已复制");
  }

  function connectNodes(sourceId, targetId) {
    if (!targetId || sourceId === targetId) return;
    const target = activeDraft.definition.nodes.find((node) => node.id === targetId);
    if (target.dependsOn.includes(sourceId)) {
      notify("这两个节点已经存在依赖");
      return;
    }
    const definition = {
      ...activeDraft.definition,
      nodes: activeDraft.definition.nodes.map((node) => node.id === targetId ? { ...node, dependsOn: [...node.dependsOn, sourceId] } : node),
    };
    const checked = validateChainDefinition(definition, { maxParallel: 4 });
    if (!checked.valid) {
      notify(checked.errors[0]?.message ?? "依赖不合法");
      return;
    }
    registry.updateDraft(activeDraft.id, { definition, testReports: [] });
    setTestReport(null);
    sync();
    notify("依赖已建立");
  }

  async function runTest() {
    if (!activeDraft || !testInput.trim()) return;
    setTesting(true);
    setTestReport(null);
    try {
      const testCase = activeDraft.definition.tests?.[0] ?? { id: "standard", name: "标准用例", input: { goal: testInput }, repeatRuns: 3, minPassRate: 0.67, requiresHumanReview: false };
      const runner = new ChainTestRunner({ engine: engineRef.current, repeatRuns: 3, minPassRate: 0.67 });
      const report = await runner.runTestCase(testCase, {
        definition: activeDraft.definition,
        input: { goal: testInput },
        executionMode: bridge ? "real" : "mock",
        draftId: activeDraft.id,
      });
      setTestReport(report);
      sync();
      notify(report.canFix ? "测试通过，可以进入固定检查" : "测试尚未通过，请返回设计修复");
    } catch (error) {
      notify(error.message);
    } finally {
      setTesting(false);
    }
  }

  function fixChain() {
    if (!activeDraft || !testReport?.canFix) return;
    setFixing(true);
    try {
      const version = registry.fixDraft(activeDraft.id, {
        fixedBy: "本地用户",
        confirmed: true,
        testReports: [testReport],
        validationReport: validation,
        pinnedDependencies: { modelVersions: { default: "main-program" }, skillVersions: {}, scriptVersions: {}, toolVersions: {}, executorVersions: { chain: "1" } },
      });
      sync();
      setActiveAssetId(version.chainId);
      setActiveVersionId(version.id);
      setActiveDraftId(null);
      setActiveRun(null);
      setSection("use");
      notify(`已固定为 v${version.versionNo}`);
    } catch (error) {
      notify(error.message);
    } finally {
      setFixing(false);
    }
  }

  function modifyFixed() {
    if (!activeVersion) return;
    const draft = registry.createDraft(activeVersion.chainId, { definition: activeVersion.definition, parentVersionId: activeVersion.id });
    sync();
    openDraft(draft);
    notify("已创建修改草稿，原固定版本不受影响");
  }

  function startUse() {
    if (!activeVersion || !input.trim()) return;
    const run = engineRef.current.startRun(activeVersion.id, { goal: input.trim() }, { executionMode: "use" });
    setActiveRun(run);
    notify("链路已启动");
  }

  function pauseUse() {
    if (activeRun) setActiveRun(engineRef.current.pauseRun(activeRun.id));
  }

  function resumeUse() {
    if (activeRun) setActiveRun(engineRef.current.resumeRun(activeRun.id));
  }

  function cancelUse() {
    if (activeRun) setActiveRun(engineRef.current.cancelRun(activeRun.id));
  }

  function retryUse(nodeId) {
    if (!activeRun) return;
    try { setActiveRun(engineRef.current.retryNode(activeRun.id, nodeId)); } catch (error) { notify(error.message); }
  }

  function submitInput(nodeId, value) {
    if (!activeRun) return;
    try { setActiveRun(engineRef.current.submitInput(activeRun.id, nodeId, value)); } catch (error) { notify(error.message); }
  }

  const uiAssets = assets.map((asset) => ({
    ...asset,
    defaultVersion: registry.getVersion(asset.defaultVersionId),
    runCount: runs.filter((run) => run.chainId === asset.id).length,
  }));
  const uiRuns = runs.map((run) => ({
    ...run,
    chainName: registry.getAsset(run.chainId)?.name ?? "已删除链路",
    inputSummary: run.input?.goal?.slice(0, 42) ?? "无输入摘要",
    createdAtLabel: new Date(run.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
  }));
  const uiRun = activeRun ? {
    ...activeRun,
    nodeRuns: Object.values(activeRun.nodeRuns).map((nodeRun) => ({
      ...nodeRun,
      progress: nodeRun.details?.progress ?? (nodeRun.status === "succeeded" ? 100 : 0),
      currentAction: nodeRun.details?.currentAction,
      elapsedLabel: formatDuration(nodeRun.usage?.elapsedMs),
      mapCompleted: nodeRun.details?.succeeded,
      mapTotal: nodeRun.details?.total,
    })),
    inputSummary: activeRun.input?.goal?.slice(0, 48) ?? "",
    elapsedLabel: formatDuration(activeRun.usage?.elapsedMs),
    tokens: activeRun.usage?.tokens ?? 0,
    cost: activeRun.usage?.costUsd ?? 0,
    retries: Object.values(activeRun.nodeRuns).reduce((total, node) => total + Math.max(0, (node.attempt ?? 1) - 1), 0),
    currentAction: Object.values(activeRun.nodeRuns).find((node) => node.status === "running")?.details?.currentAction ?? "等待节点开始",
    artifacts: (activeRun.artifacts ?? []).map((item, index) => ({ id: `${item.nodeId}-${index}`, name: item.artifact?.name ?? `${item.nodeId}.json` })),
  } : null;

  if (bootState.error) {
    return (
      <main className="boot-error">
        <AlertCircle size={26} />
        <h1>本地链路数据无法读取</h1>
        <p>{bootState.error.message}</p>
        <button className="button primary" onClick={() => { window.localStorage.removeItem("chain-mode:v1"); window.location.reload(); }}>重置本地数据</button>
      </main>
    );
  }

  return (
    <div className={`chain-app ${theme === "dark" ? "dark" : ""}`}>
      {section === "library" && (
        <ChainLibrary
          assets={uiAssets}
          drafts={drafts}
          runs={uiRuns}
          onOpenAsset={openAsset}
          onOpenDraft={openDraft}
          onNew={() => setDialog("create")}
          onSediment={() => setDialog("sediment")}
        />
      )}

      {section === "design" && activeDraft && (
        <DesignWorkspace
          definition={activeDraft.definition}
          selectedNodeId={selectedNodeId}
          onSelectNode={setSelectedNodeId}
          onChangeNode={changeNode}
          onAddNode={addNode}
          onDeleteNode={deleteNode}
          onDuplicateNode={duplicateNode}
          onConnect={connectNodes}
          phase={phase}
          onPhaseChange={setPhase}
          validation={validation}
          testInput={testInput}
          setTestInput={setTestInput}
          onRunTest={runTest}
          testReport={testReport}
          testing={testing}
          versionName={versionName}
          setVersionName={setVersionName}
          onFixChain={fixChain}
          canFix={Boolean(testReport?.canFix)}
          fixing={fixing}
          messages={messages}
          onSendArchitect={sendArchitect}
          architectBusy={architectBusy}
          onStopArchitect={stopArchitect}
          budget={budget}
        />
      )}

      {section === "use" && activeAsset && activeVersion && (
        <UseWorkspace
          asset={activeAsset}
          version={activeVersion}
          run={uiRun}
          input={input}
          setInput={setInput}
          onStart={startUse}
          onBack={() => setSection("library")}
          onModify={modifyFixed}
          onVersionHistory={() => setDialog("versions")}
          onPause={pauseUse}
          onResume={resumeUse}
          onCancel={cancelUse}
          onRetry={retryUse}
          onSubmitInput={submitInput}
        />
      )}

      {dialog === "create" && <CreateChainDialog onClose={() => setDialog(null)} onCreate={createChain} />}
      {dialog === "sediment" && <SedimentChainDialog onClose={() => setDialog(null)} onSediment={sedimentChain} />}
      {dialog === "versions" && (
        <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setDialog(null); }}>
          <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="version-title">
            <header className="dialog-header"><div className="asset-icon"><GitBranch size={18} /></div><div><h2 id="version-title">版本历史</h2><p>固定版本不可原地修改，可随时创建草稿。</p></div><button className="icon-button" onClick={() => setDialog(null)} aria-label="关闭版本历史">×</button></header>
            <div className="dialog-body version-list">
              {registry.listVersions(activeAsset.id).map((version) => (
                <button key={version.id} onClick={() => { setActiveVersionId(version.id); setActiveRun(null); setDialog(null); }}><GitBranch size={14} /><span><strong>v{version.versionNo}</strong><small>{new Date(version.fixedAt).toLocaleString("zh-CN")}</small></span>{version.id === activeAsset.defaultVersionId && <Check size={14} />}</button>
              ))}
            </div>
          </section>
        </div>
      )}
      {toast && <div className="toast" role="status"><Check size={14} />{toast}</div>}
      <button className="theme-float" onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")} aria-label="切换主题">{theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}</button>
    </div>
  );
}
