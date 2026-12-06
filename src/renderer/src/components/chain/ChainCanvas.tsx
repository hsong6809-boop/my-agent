import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  AlertCircle,
  Check,
  Copy,
  Focus,
  GitBranch,
  List,
  Maximize2,
  Minus,
  MousePointer2,
  Plus,
  Redo2,
  Trash2,
  Undo2,
  Workflow,
  X,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import {
  CHAIN_NODE_LABELS,
  type ChainCondition,
  type ChainDefinition,
  type ChainDraft,
  type ChainEdge,
  type ChainEdgeKind,
  type ChainNode,
} from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { ChainNodeIcon } from "./chain-ui";
import { NodePalette } from "./NodePalette";

const NODE_WIDTH = 224;
const NODE_HEIGHT = 108;
const MIN_SCALE = 0.25;
const MAX_SCALE = 1.75;

type Camera = { x: number; y: number; scale: number };
type Point = { x: number; y: number };
type CanvasView = "graph" | "list";

type Gesture =
  | { type: "pan"; pointerId: number; start: Point; camera: Camera }
  | { type: "node"; pointerId: number; nodeId: string; start: Point; position: Point; moved: boolean };

type Connection = { sourceId: string; cursor: Point; moved: boolean };

interface ChainCanvasProps {
  draft: ChainDraft;
  view: CanvasView;
  onViewChange: (view: CanvasView) => void;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function withDependencies(definition: ChainDefinition, edges: ChainEdge[]): ChainDefinition {
  const dependencies = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind === "loop") continue;
    const current = dependencies.get(edge.to) ?? [];
    if (!current.includes(edge.from)) current.push(edge.from);
    dependencies.set(edge.to, current);
  }
  return {
    ...definition,
    edges,
    nodes: definition.nodes.map((node) => ({ ...node, dependsOn: dependencies.get(node.id) ?? [] })),
  };
}

function createsOrdinaryCycle(definition: ChainDefinition, from: string, to: string) {
  const adjacency = new Map<string, string[]>();
  for (const edge of definition.edges) {
    if (edge.kind === "loop") continue;
    const targets = adjacency.get(edge.from) ?? [];
    targets.push(edge.to);
    adjacency.set(edge.from, targets);
  }
  adjacency.set(from, [...(adjacency.get(from) ?? []), to]);

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (nodeId: string): boolean => {
    if (visiting.has(nodeId)) return true;
    if (visited.has(nodeId)) return false;
    visiting.add(nodeId);
    for (const target of adjacency.get(nodeId) ?? []) {
      if (visit(target)) return true;
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return false;
  };
  return visit(to);
}

function edgePath(from: ChainNode, to: ChainNode) {
  const start = { x: from.position.x + NODE_WIDTH, y: from.position.y + NODE_HEIGHT / 2 };
  const end = { x: to.position.x, y: to.position.y + NODE_HEIGHT / 2 };
  const bend = Math.max(72, Math.abs(end.x - start.x) * 0.45);
  return {
    path: `M ${start.x} ${start.y} C ${start.x + bend} ${start.y}, ${end.x - bend} ${end.y}, ${end.x} ${end.y}`,
    start,
    end,
  };
}

function conditionText(condition?: ChainCondition) {
  if (!condition) return "未设置条件";
  const value = condition.value === undefined ? "" : ` ${JSON.stringify(condition.value)}`;
  return `${condition.field || "字段"} ${condition.op}${value}`;
}

function edgeLabel(edge: ChainEdge) {
  if (edge.kind === "loop") return `Loop · 最多 ${edge.maxIterations ?? "?"} 次 · ${conditionText(edge.condition)}`;
  if (edge.kind === "condition") return `条件 · ${conditionText(edge.condition)}`;
  return edge.label || "依赖";
}

function nodeSummary(node: ChainNode) {
  switch (node.type) {
    case "agent":
      return node.config.role || node.config.prompt || "设置角色与提示词";
    case "script":
      return node.config.scriptRef || (node.config.script ? "已配置受控脚本" : "设置脚本或脚本引用");
    case "processor":
      return node.config.operation ? `操作：${node.config.operation}` : "设置数据处理操作";
    case "tool":
      return node.config.toolName || "选择 Tool / MCP";
    case "retrieval":
      return node.config.dataSource || "选择检索数据源";
    case "map":
      return `展开 ${node.config.itemsFrom || "列表字段"} · 并发 ${node.config.concurrency ?? 1}`;
    case "input":
      return `${node.config.fields?.length ?? 0} 个输入字段`;
    case "human":
      return node.config.assignee || "等待人工处理";
    case "subchain":
      return node.config.versionId || node.config.chainId || "选择固定链路与版本";
    case "validator":
      return `最低阈值 ${node.config.minScore ?? 0.8}`;
  }
}

function graphBounds(nodes: ChainNode[]) {
  if (nodes.length === 0) return { minX: 0, minY: 0, maxX: 640, maxY: 360 };
  return {
    minX: Math.min(...nodes.map((node) => node.position.x)),
    minY: Math.min(...nodes.map((node) => node.position.y)),
    maxX: Math.max(...nodes.map((node) => node.position.x + NODE_WIDTH)),
    maxY: Math.max(...nodes.map((node) => node.position.y + NODE_HEIGHT)),
  };
}

export function ChainCanvas({ draft, view, onViewChange }: ChainCanvasProps) {
  const selectedNodeId = useChains((state) => state.selectedNodeId);
  const selectNode = useChains((state) => state.selectNode);
  const updateDefinition = useChains((state) => state.updateDefinition);
  const validateDraft = useChains((state) => state.validateDraft);
  const [camera, setCamera] = useState<Camera>({ x: 0, y: 0, scale: 1 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [connectionKind, setConnectionKind] = useState<ChainEdgeKind>("depends");
  const [connection, setConnection] = useState<Connection | null>(null);
  const [dragPositions, setDragPositions] = useState<Record<string, Point>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<ChainDefinition[]>([]);
  const [redoStack, setRedoStack] = useState<ChainDefinition[]>([]);
  const [showAllValidation, setShowAllValidation] = useState(false);
  const [recentChangedIds, setRecentChangedIds] = useState<Set<string>>(new Set());

  const viewportRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef(camera);
  const connectionRef = useRef<Connection | null>(null);
  const connectionKindRef = useRef(connectionKind);
  const [pendingDeleteNode, setPendingDeleteNode] = useState<ChainNode | null>(null);
  const draftRef = useRef(draft);
  const gestureRef = useRef<Gesture | null>(null);
  const suppressClickRef = useRef(false);
  const fittedDraftIdRef = useRef<string | null>(null);
  const markerPrefix = useId().replace(/:/g, "");

  cameraRef.current = camera;
  connectionKindRef.current = connectionKind;
  draftRef.current = draft;

  useEffect(() => {
    setUndoStack([]);
    setRedoStack([]);
  }, [draft.id]);

  const nodes = useMemo(
    () => draft.definition.nodes.map((node) => ({ ...node, position: dragPositions[node.id] ?? node.position })),
    [draft.definition.nodes, dragPositions],
  );
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const selectedEdge = draft.definition.edges.find((edge) => edge.id === selectedEdgeId) ?? null;
  const validationErrors = draft.validationReport?.errors ?? [];

  const changeSignature = useMemo(
    () => [...draft.messages].reverse().find((message) => message.changedNodeIds?.length)?.id ?? "",
    [draft.messages],
  );
  const changedNodeIds = useMemo(
    () => new Set([...draft.messages].reverse().find((message) => message.changedNodeIds?.length)?.changedNodeIds ?? []),
    [draft.messages],
  );

  useEffect(() => {
    if (!changeSignature) return;
    setRecentChangedIds(new Set(changedNodeIds));
    const timeout = window.setTimeout(() => setRecentChangedIds(new Set()), 1_800);
    return () => window.clearTimeout(timeout);
  }, [changeSignature, changedNodeIds]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const updateSize = () => {
      const rect = element.getBoundingClientRect();
      setViewport({ width: rect.width, height: rect.height });
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [view]);

  const fitView = useCallback(() => {
    const width = viewportRef.current?.clientWidth ?? 0;
    const height = viewportRef.current?.clientHeight ?? 0;
    if (!width || !height) return;
    const bounds = graphBounds(draftRef.current.definition.nodes);
    const contentWidth = bounds.maxX - bounds.minX;
    const contentHeight = bounds.maxY - bounds.minY;
    const scale = clamp(Math.min((width - 96) / contentWidth, (height - 96) / contentHeight), MIN_SCALE, 1.15);
    setCamera({
      scale,
      x: width / 2 - (bounds.minX + contentWidth / 2) * scale,
      y: height / 2 - (bounds.minY + contentHeight / 2) * scale,
    });
  }, []);

  useEffect(() => {
    if (view !== "graph" || !viewport.width || !viewport.height) return;
    if (fittedDraftIdRef.current === draft.id) return;
    fittedDraftIdRef.current = draft.id;
    fitView();
  }, [draft.id, fitView, view, viewport.height, viewport.width]);

  useEffect(() => {
    fittedDraftIdRef.current = null;
    setSelectedEdgeId(null);
    setConnection(null);
    connectionRef.current = null;
  }, [draft.id]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element || view !== "graph") return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const local = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const current = cameraRef.current;
      const nextScale = clamp(current.scale * Math.exp(-event.deltaY * 0.0015), MIN_SCALE, MAX_SCALE);
      const world = { x: (local.x - current.x) / current.scale, y: (local.y - current.y) / current.scale };
      setCamera({
        scale: nextScale,
        x: local.x - world.x * nextScale,
        y: local.y - world.y * nextScale,
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [view]);

  const zoomBy = (factor: number) => {
    const width = viewportRef.current?.clientWidth ?? 0;
    const height = viewportRef.current?.clientHeight ?? 0;
    setCamera((current) => {
      const scale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE);
      const center = { x: width / 2, y: height / 2 };
      const world = { x: (center.x - current.x) / current.scale, y: (center.y - current.y) / current.scale };
      return { scale, x: center.x - world.x * scale, y: center.y - world.y * scale };
    });
  };

  const persistDefinition = useCallback(async (definition: ChainDefinition, validate = true, record = true) => {
    const activeDraft = draftRef.current;
    if (record && JSON.stringify(activeDraft.definition) !== JSON.stringify(definition)) {
      setUndoStack((current) => [...current.slice(-49), activeDraft.definition]);
      setRedoStack([]);
    }
    setActionError(null);
    try {
      await updateDefinition(activeDraft.id, definition);
      if (validate) await validateDraft(activeDraft.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [updateDefinition, validateDraft]);

  const undo = useCallback(() => {
    const previous = undoStack.at(-1);
    if (!previous) return;
    setUndoStack((current) => current.slice(0, -1));
    setRedoStack((current) => [...current.slice(-49), draftRef.current.definition]);
    void persistDefinition(previous, true, false);
  }, [persistDefinition, undoStack]);

  const redo = useCallback(() => {
    const next = redoStack.at(-1);
    if (!next) return;
    setRedoStack((current) => current.slice(0, -1));
    setUndoStack((current) => [...current.slice(-49), draftRef.current.definition]);
    void persistDefinition(next, true, false);
  }, [persistDefinition, redoStack]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      event.preventDefault();
      if (key === "y" || (key === "z" && event.shiftKey)) redo();
      else undo();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [redo, undo]);

  const addEdge = useCallback(async (sourceId: string, targetId: string) => {
    const definition = draftRef.current.definition;
    const source = definition.nodes.find((node) => node.id === sourceId);
    const target = definition.nodes.find((node) => node.id === targetId);
    if (!source || !target) return;
    if (sourceId === targetId) {
      setActionError(`不能创建自依赖：${source.name} 不能依赖自己。`);
      return;
    }
    if (definition.edges.some((edge) => edge.from === sourceId && edge.to === targetId)) {
      setActionError(`重复依赖：${source.name} 已连接到 ${target.name}。`);
      return;
    }
    const kind = connectionKindRef.current;
    if (kind !== "loop" && createsOrdinaryCycle(definition, sourceId, targetId)) {
      setActionError(`普通环已被拒绝：${source.name} → ${target.name} 会形成循环。受控循环请选择 Loop。`);
      return;
    }
    const condition = kind === "depends" ? undefined : {
      field: kind === "loop" ? "continue" : "result",
      op: "truthy" as const,
    };
    const edge: ChainEdge = {
      id: `edge-${globalThis.crypto.randomUUID()}`,
      from: sourceId,
      to: targetId,
      kind,
      condition,
      maxIterations: kind === "loop" ? 3 : undefined,
      label: kind === "loop" ? "受控循环" : kind === "condition" ? "条件分支" : undefined,
    };
    setConnection(null);
    connectionRef.current = null;
    setSelectedEdgeId(edge.id);
    await persistDefinition(withDependencies(definition, [...definition.edges, edge]));
  }, [persistDefinition]);

  const activateNode = (nodeId: string) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (connectionRef.current && connectionRef.current.sourceId !== nodeId) {
      void addEdge(connectionRef.current.sourceId, nodeId);
      return;
    }
    selectNode(nodeId);
    setSelectedEdgeId(null);
  };

  const updateEdge = (edgeId: string, patch: Partial<ChainEdge>) => {
    const definition = draftRef.current.definition;
    const edges = definition.edges.map((edge) => edge.id === edgeId ? { ...edge, ...patch } : edge);
    void persistDefinition(withDependencies(definition, edges));
  };

  const changeEdgeKind = (kind: ChainEdgeKind) => {
    if (!selectedEdge) return;
    const patch: Partial<ChainEdge> = { kind, label: kind === "loop" ? "受控循环" : kind === "condition" ? "条件分支" : undefined };
    if (kind === "depends") {
      patch.condition = undefined;
      patch.maxIterations = undefined;
    } else {
      patch.condition = selectedEdge.condition ?? { field: kind === "loop" ? "continue" : "result", op: "truthy" };
      if (kind === "loop") patch.maxIterations = selectedEdge.maxIterations ?? 3;
    }
    updateEdge(selectedEdge.id, patch);
  };

  const deleteEdge = () => {
    if (!selectedEdge) return;
    const definition = draftRef.current.definition;
    void persistDefinition(withDependencies(definition, definition.edges.filter((edge) => edge.id !== selectedEdge.id)));
    setSelectedEdgeId(null);
  };

  const deleteNode = (node: ChainNode) => {
    setPendingDeleteNode(node);
    };

    const performDeleteNode = (node: ChainNode) => {
    const definition = draftRef.current.definition;
    const next = withDependencies(
      { ...definition, nodes: definition.nodes.filter((item) => item.id !== node.id) },
      definition.edges.filter((edge) => edge.from !== node.id && edge.to !== node.id),
    );
    selectNode(null);
    setSelectedEdgeId(null);
    void persistDefinition(next);
  };

  const duplicateNode = (node: ChainNode) => {
    const definition = draftRef.current.definition;
    const copy: ChainNode = {
      ...structuredClone(node),
      id: `node-${globalThis.crypto.randomUUID()}`,
      name: `${node.name} 副本`,
      position: { x: node.position.x + 32, y: node.position.y + 32 },
      dependsOn: [],
    };
    selectNode(copy.id);
    void persistDefinition(withDependencies({ ...definition, nodes: [...definition.nodes, copy] }, definition.edges));
  };

  const moveNodeBy = (node: ChainNode, dx: number, dy: number) => {
    const definition = draftRef.current.definition;
    void persistDefinition({
      ...definition,
      nodes: definition.nodes.map((item) => item.id === node.id
        ? { ...item, position: { x: item.position.x + dx, y: item.position.y + dy } }
        : item),
    }, false);
  };

  const toWorld = (clientX: number, clientY: number): Point => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const current = cameraRef.current;
    return {
      x: (clientX - (rect?.left ?? 0) - current.x) / current.scale,
      y: (clientY - (rect?.top ?? 0) - current.y) / current.scale,
    };
  };

  const startConnection = (event: ReactPointerEvent<HTMLButtonElement>, sourceId: string) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const next = { sourceId, cursor: toWorld(event.clientX, event.clientY), moved: false };
    connectionRef.current = next;
    setConnection(next);
    setSelectedEdgeId(null);
    setActionError(null);
  };

  const moveConnection = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = connectionRef.current;
    if (!current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const next = { ...current, cursor: toWorld(event.clientX, event.clientY), moved: true };
    connectionRef.current = next;
    setConnection(next);
  };

  const endConnection = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = connectionRef.current;
    if (!current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-node-id]");
    const targetId = target?.dataset.nodeId;
    if (targetId && targetId !== current.sourceId) {
      void addEdge(current.sourceId, targetId);
    } else if (current.moved) {
      setConnection(null);
      connectionRef.current = null;
    }
  };

  const startGesture = (event: ReactPointerEvent<HTMLElement>, node?: ChainNode) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (!node && target.closest("[data-node-id], [data-edge-id]")) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (node) {
      gestureRef.current = {
        type: "node",
        pointerId: event.pointerId,
        nodeId: node.id,
        start: { x: event.clientX, y: event.clientY },
        position: node.position,
        moved: false,
      };
    } else {
      gestureRef.current = {
        type: "pan",
        pointerId: event.pointerId,
        start: { x: event.clientX, y: event.clientY },
        camera: cameraRef.current,
      };
    }
  };

  const moveGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.start.x;
    const dy = event.clientY - gesture.start.y;
    if (gesture.type === "pan") {
      setCamera({ ...gesture.camera, x: gesture.camera.x + dx, y: gesture.camera.y + dy });
      return;
    }
    if (Math.abs(dx) + Math.abs(dy) < 3 && !gesture.moved) return;
    gesture.moved = true;
    setDragPositions((current) => ({
      ...current,
      [gesture.nodeId]: {
        x: gesture.position.x + dx / cameraRef.current.scale,
        y: gesture.position.y + dy / cameraRef.current.scale,
      },
    }));
  };

  const endGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    gestureRef.current = null;
    if (gesture.type === "pan") return;
    suppressClickRef.current = gesture.moved;
    if (!gesture.moved) return;
    const position = dragPositions[gesture.nodeId];
    if (!position) return;
    const definition = draftRef.current.definition;
    void persistDefinition({
      ...definition,
      nodes: definition.nodes.map((node) => node.id === gesture.nodeId ? { ...node, position } : node),
    }, false).finally(() => setDragPositions({}));
  };

  const handleCanvasKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      setConnection(null);
      connectionRef.current = null;
      setSelectedEdgeId(null);
      setPaletteOpen(false);
      return;
    }
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomBy(1.15);
    } else if (event.key === "-") {
      event.preventDefault();
      zoomBy(1 / 1.15);
    } else if (event.key === "0") {
      event.preventDefault();
      fitView();
    } else if (event.key.startsWith("Arrow")) {
      event.preventDefault();
      const delta = event.shiftKey ? 48 : 24;
      setCamera((current) => ({
        ...current,
        x: current.x + (event.key === "ArrowLeft" ? delta : event.key === "ArrowRight" ? -delta : 0),
        y: current.y + (event.key === "ArrowUp" ? delta : event.key === "ArrowDown" ? -delta : 0),
      }));
    }
  };

  const handleNodeKey = (event: ReactKeyboardEvent<HTMLButtonElement>, node: ChainNode) => {
    if (event.key.startsWith("Arrow")) {
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? 1 : 10;
      moveNodeBy(node, event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0,
        event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0);
    } else if (event.key === "Delete") {
      event.preventDefault();
      deleteNode(node);
    }
  };

  const bounds = graphBounds(nodes);
  const miniWidth = 168;
  const miniHeight = 104;
  const miniScale = Math.min((miniWidth - 16) / (bounds.maxX - bounds.minX), (miniHeight - 16) / (bounds.maxY - bounds.minY));
  const miniOffset = {
    x: 8 + (miniWidth - 16 - (bounds.maxX - bounds.minX) * miniScale) / 2,
    y: 8 + (miniHeight - 16 - (bounds.maxY - bounds.minY) * miniScale) / 2,
  };
  const miniPoint = (point: Point) => ({
    x: miniOffset.x + (point.x - bounds.minX) * miniScale,
    y: miniOffset.y + (point.y - bounds.minY) * miniScale,
  });
  const miniViewport = miniPoint({ x: -camera.x / camera.scale, y: -camera.y / camera.scale });

  const locateFromMinimap = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const world = {
      x: (event.clientX - rect.left - miniOffset.x) / miniScale + bounds.minX,
      y: (event.clientY - rect.top - miniOffset.y) / miniScale + bounds.minY,
    };
    const width = viewportRef.current?.clientWidth ?? 0;
    const height = viewportRef.current?.clientHeight ?? 0;
    setCamera((current) => ({ ...current, x: width / 2 - world.x * current.scale, y: height / 2 - world.y * current.scale }));
  };

  const selectedNode = draft.definition.nodes.find((node) => node.id === selectedNodeId) ?? null;

  return (
    <section aria-label="链路设计画布" className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border bg-card px-2">
        <button
          type="button"
          onClick={() => setPaletteOpen((open) => !open)}
          aria-expanded={paletteOpen}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-caption font-medium hover:border-brand/40 hover:text-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          <Plus className="size-3.5" />添加节点
        </button>
        <div className="mx-1 h-4 w-px bg-border" />
        <div className="flex rounded-md border border-border bg-background p-0.5" aria-label="画布视图">
          <button
            type="button"
            aria-pressed={view === "graph"}
            onClick={() => onViewChange("graph")}
            className={cn("inline-flex h-6 items-center gap-1 rounded px-2 text-meta focus-visible:outline-2 focus-visible:outline-brand", view === "graph" ? "bg-accent font-medium text-foreground" : "text-muted-foreground")}
          >
            <Workflow className="size-3" />画布
          </button>
          <button
            type="button"
            aria-pressed={view === "list"}
            onClick={() => onViewChange("list")}
            className={cn("inline-flex h-6 items-center gap-1 rounded px-2 text-meta focus-visible:outline-2 focus-visible:outline-brand", view === "list" ? "bg-accent font-medium text-foreground" : "text-muted-foreground")}
          >
            <List className="size-3" />列表
          </button>
        </div>
        <div className="flex-1" />
        <div className="flex items-center gap-0.5">
          <button type="button" onClick={undo} disabled={undoStack.length === 0} title="撤销（Ctrl+Z）" aria-label="撤销上一步链路修改" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-35">
            <Undo2 className="size-3.5" />
          </button>
          <button type="button" onClick={redo} disabled={redoStack.length === 0} title="重做（Ctrl+Shift+Z / Ctrl+Y）" aria-label="重做链路修改" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-35">
            <Redo2 className="size-3.5" />
          </button>
        </div>
        {selectedNode && (
          <div className="flex items-center gap-0.5">
            <button type="button" onClick={() => duplicateNode(selectedNode)} title="复制节点" aria-label="复制选中节点" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand">
              <Copy className="size-3.5" />
            </button>
            <button type="button" onClick={() => deleteNode(selectedNode)} title="删除节点" aria-label="删除选中节点" className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-brand">
              <Trash2 className="size-3.5" />
            </button>
          </div>
        )}
        {view === "graph" && (
          <div className="flex items-center gap-0.5">
            <button type="button" onClick={() => zoomBy(1 / 1.15)} aria-label="缩小画布" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand">
              <Minus className="size-3.5" />
            </button>
            <span aria-live="polite" className="w-10 text-center font-mono text-meta text-muted-foreground">{Math.round(camera.scale * 100)}%</span>
            <button type="button" onClick={() => zoomBy(1.15)} aria-label="放大画布" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand">
              <Plus className="size-3.5" />
            </button>
            <button type="button" onClick={fitView} aria-label="适应视图" title="适应视图（0）" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand">
              <Maximize2 className="size-3.5" />
            </button>
          </div>
        )}
      </header>

      {(actionError || validationErrors.length > 0) && (
        <div role="alert" className="flex shrink-0 items-start gap-2 border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-caption text-destructive">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <p>{actionError ?? validationErrors[0]?.message}</p>
            {!actionError && validationErrors.length > 1 && (
              <button type="button" onClick={() => setShowAllValidation((show) => !show)} className="mt-1 underline underline-offset-2">
                {showAllValidation ? "收起" : `查看全部 ${validationErrors.length} 项`}
              </button>
            )}
            {showAllValidation && !actionError && (
              <ul className="mt-1.5 list-disc space-y-1 pl-4">
                {validationErrors.map((issue, index) => <li key={`${issue.code}-${issue.nodeId ?? issue.edgeId ?? index}`}>{issue.message}</li>)}
              </ul>
            )}
          </div>
        </div>
      )}

      {view === "list" ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {nodes.length === 0 ? (
            <div className="flex h-full min-h-48 flex-col items-center justify-center text-center">
              <Workflow className="mb-3 size-8 text-muted-2" />
              <p className="text-body font-medium">还没有节点</p>
              <p className="mt-1 text-caption text-muted-foreground">从节点面板添加第一类执行器。</p>
            </div>
          ) : (
            <ul aria-label="链路节点列表" className="space-y-2">
              {nodes.map((node) => {
                const errorCount = validationErrors.filter((issue) => issue.nodeId === node.id).length;
                return (
                  <li key={node.id}>
                    <button
                      type="button"
                      onClick={() => activateNode(node.id)}
                      aria-pressed={selectedNodeId === node.id}
                      className={cn(
                        "flex w-full items-start gap-3 rounded-lg border bg-card p-3 text-left motion-reduce:transition-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                        selectedNodeId === node.id ? "border-brand bg-brand-soft/40" : "border-border hover:bg-accent/50",
                      )}
                    >
                      <ChainNodeIcon type={node.type} />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-body font-medium">{node.name}</span>
                          <span className="text-meta text-muted-foreground">{CHAIN_NODE_LABELS[node.type]}</span>
                          {errorCount > 0 && <span className="inline-flex items-center gap-1 text-meta text-destructive"><AlertCircle className="size-3" />{errorCount} 项错误</span>}
                        </span>
                        <span className="mt-1 block truncate text-caption text-muted-foreground">{nodeSummary(node)}</span>
                        <span className="mt-1.5 block text-meta text-muted-foreground">
                          依赖 {node.dependsOn.length} 个节点 · 超时 {Math.round(node.timeout / 1000)} 秒
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <div
          ref={viewportRef}
          role="region"
          tabIndex={0}
          aria-label="链路画布。方向键平移，加减键缩放，0 适应视图。节点和端口也可使用 Tab 聚焦。"
          onKeyDown={handleCanvasKey}
          onPointerDown={(event) => startGesture(event)}
          onPointerMove={moveGesture}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          className="relative min-h-0 flex-1 touch-none overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/50"
          style={{
            backgroundImage: "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24'%3E%3Ccircle cx='1' cy='1' r='1' fill='%23a1a1aa' fill-opacity='.38'/%3E%3C/svg%3E\")",
            backgroundPosition: `${camera.x}px ${camera.y}px`,
            backgroundSize: `${24 * camera.scale}px ${24 * camera.scale}px`,
          }}
        >
          <div
            className="pointer-events-none absolute top-0 left-0 origin-top-left"
            style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}
          >
            <svg className="absolute top-0 left-0 overflow-visible" width="1" height="1" aria-label="节点依赖关系">
              <defs>
                <marker id={`${markerPrefix}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--muted-foreground)" />
                </marker>
              </defs>
              {draft.definition.edges.map((edge) => {
                const from = nodeById.get(edge.from);
                const to = nodeById.get(edge.to);
                if (!from || !to) return null;
                const geometry = edgePath(from, to);
                const selected = selectedEdgeId === edge.id;
                const color = edge.kind === "loop" ? "var(--chart-loop, #7c3aed)" : edge.kind === "condition" ? "var(--chart-condition, #b45309)" : "var(--muted-foreground)";
                const middle = { x: (geometry.start.x + geometry.end.x) / 2, y: (geometry.start.y + geometry.end.y) / 2 };
                return (
                  <g key={edge.id} data-edge-id={edge.id} className="pointer-events-auto">
                    <path
                      d={geometry.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth="16"
                      className="cursor-pointer"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={() => { setSelectedEdgeId(edge.id); setConnection(null); connectionRef.current = null; }}
                    />
                    <path
                      d={geometry.path}
                      fill="none"
                      stroke={color}
                      strokeWidth={selected ? 3 : 1.75}
                      strokeDasharray={edge.kind === "condition" ? "6 4" : edge.kind === "loop" ? "3 4" : undefined}
                      markerEnd={`url(#${markerPrefix}-arrow)`}
                      className="pointer-events-none"
                    />
                    <text
                      x={middle.x}
                      y={middle.y - 7}
                      textAnchor="middle"
                      fill="var(--muted-foreground)"
                      stroke="var(--background)"
                      strokeWidth="5"
                      paintOrder="stroke"
                      className="pointer-events-none text-meta"
                    >
                      {edgeLabel(edge)}
                    </text>
                    <path
                      d={geometry.path}
                      fill="none"
                      stroke="transparent"
                      tabIndex={0}
                      role="button"
                      aria-label={`${edgeLabel(edge)}，从 ${from.name} 到 ${to.name}。按回车编辑。`}
                      aria-pressed={selected}
                      className="cursor-pointer outline-none focus-visible:stroke-brand/60"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={() => setSelectedEdgeId(edge.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setSelectedEdgeId(edge.id);
                        }
                      }}
                    />
                  </g>
                );
              })}
              {connection && (() => {
                const source = nodeById.get(connection.sourceId);
                if (!source) return null;
                const start = { x: source.position.x + NODE_WIDTH, y: source.position.y + NODE_HEIGHT / 2 };
                const bend = Math.max(64, Math.abs(connection.cursor.x - start.x) * 0.4);
                return (
                  <path
                    d={`M ${start.x} ${start.y} C ${start.x + bend} ${start.y}, ${connection.cursor.x - bend} ${connection.cursor.y}, ${connection.cursor.x} ${connection.cursor.y}`}
                    fill="none"
                    stroke="var(--brand)"
                    strokeWidth="2"
                    strokeDasharray="5 4"
                    className="pointer-events-none"
                  />
                );
              })()}
            </svg>

            {nodes.map((node) => {
              const selected = selectedNodeId === node.id;
              const changed = recentChangedIds.has(node.id);
              const errorCount = validationErrors.filter((issue) => issue.nodeId === node.id).length;
              return (
                <div
                  key={node.id}
                  data-node-id={node.id}
                  className="pointer-events-auto absolute top-0 left-0"
                  style={{ width: NODE_WIDTH, height: NODE_HEIGHT, transform: `translate(${node.position.x}px, ${node.position.y}px)` }}
                  onPointerDown={(event) => startGesture(event, node)}
                  onPointerMove={moveGesture}
                  onPointerUp={endGesture}
                  onPointerCancel={endGesture}
                >
                  <button
                    type="button"
                    onClick={() => activateNode(node.id)}
                    onKeyDown={(event) => handleNodeKey(event, node)}
                    aria-label={`${node.name}，${CHAIN_NODE_LABELS[node.type]}节点${errorCount ? `，${errorCount} 项校验错误` : ""}`}
                    aria-pressed={selected}
                    className={cn(
                      "absolute inset-0 flex cursor-grab flex-col rounded-lg border bg-card p-3 text-left shadow-sm motion-reduce:transition-none transition-colors active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                      selected ? "border-brand ring-1 ring-brand/30" : "border-border hover:border-muted-foreground/40",
                      changed && "bg-brand-soft ring-2 ring-brand/50",
                      errorCount > 0 && "border-destructive/60",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ChainNodeIcon type={node.type} />
                      <span className="min-w-0 flex-1 truncate text-body font-semibold">{node.name}</span>
                      {errorCount > 0 ? <AlertCircle className="size-3.5 shrink-0 text-destructive" /> : changed ? <Check className="size-3.5 shrink-0 text-brand" /> : null}
                    </span>
                    <span className="mt-2 truncate text-meta text-muted-foreground">{nodeSummary(node)}</span>
                    <span className="mt-auto flex items-center gap-1.5 text-meta text-muted-foreground">
                      <GitBranch className="size-3" />
                      {node.dependsOn.length > 0 ? `${node.dependsOn.length} 个依赖` : "起始节点"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`连接到 ${node.name} 输入端口`}
                    title="输入端口"
                    onClick={(event) => { event.stopPropagation(); activateNode(node.id); }}
                    className="absolute top-1/2 left-[-7px] size-3.5 -translate-y-1/2 rounded-full border-2 border-background bg-muted-foreground/60 hover:bg-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                  />
                  <button
                    type="button"
                    aria-label={`从 ${node.name} 输出端口创建依赖`}
                    aria-pressed={connection?.sourceId === node.id}
                    title="输出端口：拖到目标，或点击后选择目标"
                    onPointerDown={(event) => startConnection(event, node.id)}
                    onPointerMove={moveConnection}
                    onPointerUp={endConnection}
                    onPointerCancel={endConnection}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (event.detail === 0) {
                        const next = { sourceId: node.id, cursor: { x: node.position.x + NODE_WIDTH, y: node.position.y + NODE_HEIGHT / 2 }, moved: false };
                        connectionRef.current = next;
                        setConnection(next);
                      }
                    }}
                    className={cn(
                      "absolute top-1/2 right-[-7px] size-3.5 -translate-y-1/2 rounded-full border-2 border-background bg-muted-foreground/60 hover:bg-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                      connection?.sourceId === node.id && "bg-brand ring-2 ring-brand/30",
                    )}
                  />
                </div>
              );
            })}
          </div>

          {nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
              <MousePointer2 className="mb-3 size-8 text-muted-2" />
              <p className="text-body font-medium">从第一个节点开始</p>
              <p className="mt-1 text-caption text-muted-foreground">从节点面板选择合适的执行器。</p>
              <button type="button" onClick={() => setPaletteOpen(true)} className="pointer-events-auto mt-3 rounded-md bg-primary px-3 py-1.5 text-caption text-primary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
                添加节点
              </button>
            </div>
          )}

          {connection && (
            <div role="status" className="pointer-events-none absolute top-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-md border border-brand/30 bg-card px-3 py-1.5 text-meta shadow-sm">
              <span>点击目标节点完成{connectionKind === "loop" ? " Loop" : connectionKind === "condition" ? "条件" : "依赖"}连接</span>
              <span className="text-muted-foreground">Esc 取消</span>
            </div>
          )}

          <div className="absolute right-3 bottom-3 w-[168px] overflow-hidden rounded-md border border-border bg-card/95">
            <div className="flex items-center justify-between border-b border-border px-2 py-1 text-meta text-muted-foreground">
              <span>小地图</span><Focus className="size-3" />
            </div>
            <button
              type="button"
              onClick={locateFromMinimap}
              onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fitView(); } }}
              aria-label="小地图。点击定位，或按回车适应视图。"
              className="block h-[104px] w-full cursor-crosshair focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-brand"
            >
              <svg width={miniWidth} height={miniHeight} aria-hidden="true">
                {nodes.map((node) => {
                  const point = miniPoint(node.position);
                  return <rect key={node.id} x={point.x} y={point.y} width={NODE_WIDTH * miniScale} height={NODE_HEIGHT * miniScale} rx="1.5" fill={selectedNodeId === node.id ? "var(--brand)" : "var(--muted-foreground)"} opacity={selectedNodeId === node.id ? 1 : 0.55} />;
                })}
                <rect x={miniViewport.x} y={miniViewport.y} width={viewport.width / camera.scale * miniScale} height={viewport.height / camera.scale * miniScale} fill="var(--brand)" fillOpacity="0.08" stroke="var(--brand)" strokeWidth="1" />
              </svg>
            </button>
          </div>

          {selectedEdge && (
            <section aria-label="编辑依赖边" className="absolute bottom-3 left-3 z-20 w-[304px] max-w-[calc(100%-210px)] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-caption font-semibold">编辑连接</h3>
                <button type="button" onClick={() => setSelectedEdgeId(null)} aria-label="关闭连接编辑" className="rounded p-1 text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-brand"><X className="size-3.5" /></button>
              </div>
              <label className="block text-meta text-muted-foreground">
                边类型
                <select value={selectedEdge.kind} onChange={(event) => changeEdgeKind(event.target.value as ChainEdgeKind)} className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-caption text-foreground outline-none focus:border-brand/60">
                  <option value="depends">Depends · 普通依赖</option>
                  <option value="condition">Condition · 条件分支</option>
                  <option value="loop">Loop · 受控循环</option>
                </select>
              </label>
              {selectedEdge.kind !== "depends" && (
                <div className="mt-2 grid grid-cols-[1fr_92px] gap-2">
                  <label className="block text-meta text-muted-foreground">
                    条件字段
                    <input value={selectedEdge.condition?.field ?? ""} onChange={(event) => updateEdge(selectedEdge.id, { condition: { ...(selectedEdge.condition ?? { op: "truthy" }), field: event.target.value } })} className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 font-mono text-caption text-foreground outline-none focus:border-brand/60" />
                  </label>
                  <label className="block text-meta text-muted-foreground">
                    运算符
                    <select value={selectedEdge.condition?.op ?? "truthy"} onChange={(event) => updateEdge(selectedEdge.id, { condition: { ...(selectedEdge.condition ?? { field: "" }), op: event.target.value as ChainCondition["op"] } })} className="mt-1 h-8 w-full rounded-md border border-input bg-background px-1.5 text-caption text-foreground outline-none focus:border-brand/60">
                      {["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "exists", "truthy"].map((op) => <option key={op} value={op}>{op}</option>)}
                    </select>
                  </label>
                </div>
              )}
              {selectedEdge.kind !== "depends" && selectedEdge.condition?.op !== "truthy" && selectedEdge.condition?.op !== "exists" && (
                <label className="mt-2 block text-meta text-muted-foreground">
                  条件值（JSON）
                  <input defaultValue={JSON.stringify(selectedEdge.condition?.value) ?? ""} key={`${selectedEdge.id}-${JSON.stringify(selectedEdge.condition?.value)}`} onBlur={(event) => {
                    try { updateEdge(selectedEdge.id, { condition: { ...selectedEdge.condition!, value: JSON.parse(event.target.value) } }); }
                    catch { setActionError("条件值必须是有效 JSON。"); }
                  }} className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 font-mono text-caption text-foreground outline-none focus:border-brand/60" />
                </label>
              )}
              {selectedEdge.kind === "loop" && (
                <label className="mt-2 block text-meta text-muted-foreground">
                  最大迭代次数
                  <input type="number" min={1} value={selectedEdge.maxIterations ?? ""} onChange={(event) => updateEdge(selectedEdge.id, { maxIterations: event.target.value === "" ? 0 : Number(event.target.value) })} className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-caption text-foreground outline-none focus:border-brand/60" />
                </label>
              )}
              <div className="mt-3 flex items-center justify-between border-t border-border pt-2">
                <span className="text-meta text-muted-foreground">保存后自动校验拓扑</span>
                <button type="button" onClick={deleteEdge} className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-meta text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-brand"><Trash2 className="size-3" />删除连接</button>
              </div>
            </section>
          )}
        </div>
      )}

      <div className="flex h-8 shrink-0 items-center gap-2 border-t border-border bg-card px-3 text-meta text-muted-foreground">
        <span>{draft.definition.nodes.length} 个节点</span>
        <span>·</span>
        <span>{draft.definition.edges.length} 条连接</span>
        <span className="flex-1" />
        <label className="flex items-center gap-1.5">
          新连接
          <select value={connectionKind} onChange={(event) => setConnectionKind(event.target.value as ChainEdgeKind)} aria-label="新连接类型" className="h-6 rounded border border-input bg-background px-1 text-meta outline-none focus:border-brand/60">
            <option value="depends">Depends</option>
            <option value="condition">Condition</option>
            <option value="loop">Loop</option>
          </select>
        </label>
      </div>

      {paletteOpen && (
        <div className="absolute inset-y-0 left-0 z-30 w-[288px] max-w-[88vw] shadow-xl">
          <NodePalette draft={draft} onClose={() => setPaletteOpen(false)} onAdded={() => setPaletteOpen(false)} />
        </div>
      )}
      <ConfirmDialog
        open={pendingDeleteNode !== null}
        title={`删除节点“${pendingDeleteNode?.name ?? ""}”？`}
        description="与它相连的分支也会一并移除，固定版本不受影响。"
        confirmLabel="删除节点"
        tone="danger"
        onCancel={() => setPendingDeleteNode(null)}
        onConfirm={() => {
          const target = pendingDeleteNode;
          setPendingDeleteNode(null);
          if (target) performDeleteNode(target);
        }}
      />
    </section>
  );
}
