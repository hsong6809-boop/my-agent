import { useMemo } from "react";
import { GitBranch, Split } from "lucide-react";
import type { ChainNode, ChainNodeRun, ChainRun } from "@/lib/chain-types";
import { ChainEmptyState } from "./chain-ui";
import { NodeRunCard, branchReasonText, edgeRunsOf, nodeRunsOf } from "./NodeRunCard";

const PENDING_RUN: ChainNodeRun = {
  nodeId: "",
  status: "pending",
  attempt: 0,
  iteration: 1,
  input: null,
  output: null,
  logs: [],
  usage: { tokens: 0, costUsd: 0, durationMs: 0 },
  error: null,
};

interface RunTimelineProps {
  run: ChainRun;
  selectedNodeId?: string | null;
  now?: number;
  onSelectNode?: (nodeId: string) => void;
  onLocateNode?: (nodeId: string) => void;
}

function topologicalLayers(nodes: ChainNode[], edges: ChainRun["definitionSnapshot"]["edges"]): ChainNode[][] {
  const ids = new Set(nodes.map((node) => node.id));
  const prerequisites = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  for (const node of nodes) {
    for (const dependency of node.dependsOn ?? []) {
      if (ids.has(dependency)) prerequisites.get(node.id)?.add(dependency);
    }
  }
  for (const edge of edges) {
    if (edge.kind === "loop" || !ids.has(edge.from) || !ids.has(edge.to)) continue;
    prerequisites.get(edge.to)?.add(edge.from);
  }

  const remaining = new Set(ids);
  const completed = new Set<string>();
  const layers: ChainNode[][] = [];
  while (remaining.size) {
    const layer = nodes.filter((node) => remaining.has(node.id)
      && [...(prerequisites.get(node.id) ?? [])].every((id) => completed.has(id)));
    if (!layer.length) {
      layers.push(nodes.filter((node) => remaining.has(node.id)));
      break;
    }
    layers.push(layer);
    for (const node of layer) {
      remaining.delete(node.id);
      completed.add(node.id);
    }
  }
  return layers;
}

function skipReason(nodeRun: ChainNodeRun): string | undefined {
  if (nodeRun.status !== "skipped") return undefined;
  if (typeof nodeRun.error === "string") {
    const labels: Record<string, string> = {
      CONDITION_NOT_MET: "条件不满足，未进入此分支",
      DEPENDENCY_FAILED: "上游节点失败，跳过此节点",
      DEPENDENCY_SKIPPED: "上游分支已跳过",
      CONDITION_SOURCE_FAILED: "条件来源节点失败",
    };
    return labels[nodeRun.error] ?? nodeRun.error;
  }
  if (nodeRun.error?.message) return nodeRun.error.message;
  return "当前分支未进入此节点";
}

export function RunTimeline({ run, selectedNodeId, now, onSelectNode, onLocateNode }: RunTimelineProps) {
  const layers = useMemo(
    () => topologicalLayers(run.definitionSnapshot.nodes, run.definitionSnapshot.edges),
    [run.definitionSnapshot.edges, run.definitionSnapshot.nodes],
  );
  const nodeRuns = useMemo(() => nodeRunsOf(run), [run]);
  const edgeRuns = useMemo(() => edgeRunsOf(run), [run]);
  const runsByNode = useMemo(() => new Map(nodeRuns.map((nodeRun) => [nodeRun.nodeId, nodeRun])), [nodeRuns]);
  const edgesByNode = useMemo(() => {
    const map = new Map<string, typeof run.definitionSnapshot.edges>();
    for (const edge of run.definitionSnapshot.edges) {
      if (edge.kind !== "condition") continue;
      map.set(edge.to, [...(map.get(edge.to) ?? []), edge]);
    }
    return map;
  }, [run.definitionSnapshot.edges]);

  if (!layers.length) {
    return (
      <ChainEmptyState
        icon={GitBranch}
        title="暂无可展示的节点"
        description="这次运行的链路快照没有节点，请返回运行记录检查链路定义。"
      />
    );
  }

  return (
    <ol aria-label="运行时间线" className="space-y-3">
      {layers.map((layer, layerIndex) => {
        const parallel = layer.length > 1;
        return (
          <li key={`${layer.map((node) => node.id).join("-")}-${layerIndex}`} className="relative pl-6 before:absolute before:top-7 before:bottom-[-12px] before:left-[7px] before:border-l before:border-border last:before:hidden">
            <span aria-hidden="true" className="absolute top-2 left-0 z-10 grid size-4 place-items-center rounded-full border border-border bg-background font-mono text-[8.5px] text-muted-foreground">{layerIndex + 1}</span>
            <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium text-muted-foreground">
              {parallel ? <Split aria-hidden="true" className="size-3 text-brand" /> : <GitBranch aria-hidden="true" className="size-3" />}
              <span>阶段 {layerIndex + 1}</span>
              <span className="font-normal">{parallel ? `· ${layer.length} 个节点并行` : "· 顺序执行"}</span>
            </div>
            <div className="flex flex-col gap-3 lg:flex-row lg:items-stretch lg:overflow-x-auto lg:pb-1">
              {layer.map((node) => {
                const nodeRun = runsByNode.get(node.id) ?? { ...PENDING_RUN, nodeId: node.id };
                const incoming = edgesByNode.get(node.id) ?? [];
                const reasons = incoming.flatMap((edge) => {
                  const edgeRun = edgeRuns.find((item) => item.edgeId === edge.id);
                  const taken = edgeRun?.taken === true;
                  const skipped = edgeRun?.taken === false || edgeRun?.status === "skipped";
                  if (!taken && !skipped && nodeRun.status !== "pending") return [];
                  return [branchReasonText(edge, edgeRun)];
                });
                const branchReason = reasons.length
                  ? reasons.join("；")
                  : skipReason(nodeRun);
                return (
                  <div key={node.id} className="min-w-0 flex-1 lg:min-w-[260px]">
                    <NodeRunCard
                      node={node}
                      nodeRun={nodeRun}
                      runId={run.id}
                      branchReason={branchReason}
                      selected={selectedNodeId === node.id}
                      now={now}
                      onSelect={onSelectNode}
                      onLocate={onLocateNode}
                    />
                  </div>
                );
              })}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
