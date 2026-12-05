import { useMemo, useState } from "react";
import { CheckCircle2, Plus, Search, X } from "lucide-react";
import { useChains } from "@/store/chain-store";
import {
  CHAIN_NODE_GROUPS,
  CHAIN_NODE_LABELS,
  type ChainDraft,
  type ChainNode,
  type ChainNodeConfig,
  type ChainPermissions,
  type ChainNodeType,
} from "@/lib/chain-types";
import { ChainNodeIcon } from "./chain-ui";

const MVP_NODE_TYPES = new Set<ChainNodeType>([
  "agent",
  "script",
  "processor",
  "human",
  "validator",
  "tool",
  "retrieval",
  "input",
  "subchain",
  "map",
]);

const GROUP_LABELS = {
  intelligent: "智能节点",
  deterministic: "确定性节点",
  collaboration: "协作节点",
} as const;

const NODE_DESCRIPTIONS: Record<ChainNodeType, string> = {
  agent: "让 Agent 基于上下文完成一个明确职责",
  script: "运行受控 JavaScript，处理确定性逻辑",
  processor: "映射、过滤、合并或格式化数据",
  tool: "调用 Tool / MCP，并继承凭证与审批机制",
  retrieval: "检索知识片段，支持 TopK 与引用",
  map: "展开列表并并发执行子流程",
  input: "收集链路运行所需的输入字段",
  human: "等待人工审核、补充信息或作出决定",
  subchain: "调用已固定链路及其指定版本",
  validator: "按 Schema、规则和质量阈值验收结果",
};

const DEFAULT_TIMEOUT: Record<ChainNodeType, number> = {
  agent: 120_000,
  script: 30_000,
  processor: 30_000,
  tool: 60_000,
  retrieval: 60_000,
  map: 300_000,
  input: 300_000,
  human: 300_000,
  subchain: 300_000,
  validator: 60_000,
};

function objectSchema(description: string) {
  return {
    type: "object",
    description,
    properties: {},
    additionalProperties: true,
  };
}

function defaultConfig(type: ChainNodeType): ChainNodeConfig {
  switch (type) {
    case "agent":
      return {
        role: "",
        prompt: "",
        tools: [],
        skills: [],
        contextScope: "dependencies",
        memory: false,
      };
    case "script":
      return { runtime: "javascript", script: "", scriptRef: "", fieldMap: {} };
    case "processor":
      return { operation: "map", rule: {}, fieldMap: {} };
    case "tool":
      return { toolName: "", toolArgs: {}, credentialRef: "", requireApproval: true, outputMap: {} };
    case "retrieval":
      return { dataSource: "", filters: {}, topK: 5, requireCitations: true };
    case "map":
      return {
        itemsFrom: "items",
        maxItems: 20,
        concurrency: 3,
        itemTimeoutMs: 30_000,
        failureStrategy: "fail",
        mergeRule: "array",
        subflow: [],
      };
    case "input":
      return {
        instructions: "",
        fields: [{ name: "input", label: "输入内容", type: "textarea", required: true }],
      };
    case "human":
      return {
        instructions: "",
        assignee: "",
        requireHumanReview: true,
        fields: [
          {
            name: "decision",
            label: "审核结论",
            type: "select",
            required: true,
            options: [
              { label: "批准", value: "approved" },
              { label: "拒绝并返工", value: "rejected" },
            ],
          },
        ],
      };
    case "subchain":
      return { chainId: "", versionId: "", inputMap: {}, outputMap: {}, maxDepth: 3 };
    case "validator":
      return {
        schema: { type: "object" },
        rules: [],
        minScore: 0.8,
        reworkTarget: "",
        requireHumanReview: false,
      };
  }
}

function defaultPermissions(type: ChainNodeType): ChainPermissions {
  return {
    network: false,
    environment: false,
    fileRead: false,
    fileWrite: false,
    projectWrite: false,
    mcp: type === "tool",
    tools: type === "agent" ? [] : undefined,
  };
}

function nextPosition(nodes: ChainNode[]) {
  for (let index = 0; index < 200; index += 1) {
    const position = { x: 64 + (index % 4) * 272, y: 64 + Math.floor(index / 4) * 152 };
    const occupied = nodes.some((node) =>
      Math.abs(node.position.x - position.x) < 236 && Math.abs(node.position.y - position.y) < 128,
    );
    if (!occupied) return position;
  }
  return { x: 64, y: 64 + nodes.length * 152 };
}

export function createChainNode(draft: ChainDraft, type: ChainNodeType): ChainNode {
  const typeCount = draft.definition.nodes.filter((node) => node.type === type).length;
  return {
    id: `node-${globalThis.crypto.randomUUID()}`,
    name: `${CHAIN_NODE_LABELS[type]} ${typeCount + 1}`,
    type,
    config: defaultConfig(type),
    inputSchema: objectSchema(`${CHAIN_NODE_LABELS[type]} 输入`),
    outputSchema: objectSchema(`${CHAIN_NODE_LABELS[type]} 输出`),
    dependsOn: [],
    timeout: DEFAULT_TIMEOUT[type],
    retries: type === "agent" ? 2 : 1,
    permissions: defaultPermissions(type),
    position: nextPosition(draft.definition.nodes),
  };
}

interface NodePaletteProps {
  draft: ChainDraft;
  onClose: () => void;
  onAdded?: () => void;
}

export function NodePalette({ draft, onClose, onAdded }: NodePaletteProps) {
  const updateDefinition = useChains((state) => state.updateDefinition);
  const validateDraft = useChains((state) => state.validateDraft);
  const selectNode = useChains((state) => state.selectNode);
  const [query, setQuery] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return (Object.keys(CHAIN_NODE_GROUPS) as Array<keyof typeof CHAIN_NODE_GROUPS>)
      .map((group) => ({
        group,
        types: CHAIN_NODE_GROUPS[group].filter((type) => {
          const text = `${CHAIN_NODE_LABELS[type]} ${NODE_DESCRIPTIONS[type]}`.toLocaleLowerCase();
          return text.includes(normalized);
        }),
      }))
      .filter((entry) => entry.types.length > 0);
  }, [query]);

  const addNode = async (type: ChainNodeType) => {
    if (!MVP_NODE_TYPES.has(type)) return;
    const node = createChainNode(draft, type);
    setSaveState("saving");
    setError(null);
    try {
      await updateDefinition(draft.id, {
        ...draft.definition,
        nodes: [...draft.definition.nodes, node],
      });
      await validateDraft(draft.id);
      selectNode(node.id);
      setSaveState("saved");
      onAdded?.();
    } catch (cause) {
      setSaveState("error");
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <section
      aria-label="添加节点"
      className="flex h-full min-h-0 flex-col border-l border-border bg-card text-card-foreground"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold">添加节点</h2>
          <p className="text-[10.5px] text-muted-foreground">当前支持 10 类执行器</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭节点面板"
          className="rounded-md p-1.5 text-muted-foreground motion-reduce:transition-none transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          <X className="size-4" />
        </button>
      </header>

      <div className="shrink-0 border-b border-border p-3">
        <label className="relative block">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索节点"
            aria-label="搜索节点"
            className="h-9 w-full rounded-md border border-input bg-background pr-2 pl-8 text-[12px] outline-none focus:border-brand/60"
          />
        </label>
        <div aria-live="polite" className="mt-2 min-h-4 text-[10.5px] text-muted-foreground">
          {saveState === "saving" && "正在保存节点…"}
          {saveState === "saved" && (
            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="size-3" />已自动保存到临时草稿
            </span>
          )}
          {saveState === "error" && <span className="text-destructive">{error}</span>}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {groups.map(({ group, types }) => (
          <section key={group} className="mb-5 last:mb-0">
            <h3 className="mb-2 flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
              <span>{GROUP_LABELS[group]}</span>
              <span className="font-normal">{types.length}</span>
            </h3>
            <div className="space-y-2">
              {types.map((type) => {
                const available = MVP_NODE_TYPES.has(type);
                return (
                  <button
                    key={type}
                    type="button"
                    disabled={!available || saveState === "saving"}
                    onClick={() => void addNode(type)}
                    aria-label={available ? `添加${CHAIN_NODE_LABELS[type]}节点` : `${CHAIN_NODE_LABELS[type]}即将支持`}
                    className="group flex w-full items-start gap-2.5 rounded-lg border border-border bg-background p-2.5 text-left motion-reduce:transition-none transition-colors hover:border-brand/40 hover:bg-brand-soft/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:border-border disabled:hover:bg-background"
                  >
                    <span className="mt-0.5 shrink-0">
                      <ChainNodeIcon type={type} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="text-[12px] font-medium">{CHAIN_NODE_LABELS[type]}</span>
                        {!available && (
                          <span className="rounded border border-dashed border-border px-1.5 py-0.5 text-[9.5px] text-muted-foreground">
                            即将支持
                          </span>
                        )}
                      </span>
                      <span className="mt-1 block text-[10.5px] leading-relaxed text-muted-foreground">
                        {NODE_DESCRIPTIONS[type]}
                      </span>
                    </span>
                    {available && <Plus className="mt-1 size-3.5 shrink-0 text-muted-foreground group-hover:text-brand" />}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
        {groups.length === 0 && (
          <p className="px-2 py-8 text-center text-[12px] text-muted-foreground">没有匹配的节点类型。</p>
        )}
      </div>
    </section>
  );
}
