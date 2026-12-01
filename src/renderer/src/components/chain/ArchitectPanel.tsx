import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Clock3,
  GitBranch,
  Info,
  LoaderCircle,
  MessageSquareText,
  ShieldCheck,
  SquarePen,
  User,
  X,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import { CHAIN_NODE_LABELS, normalizeArchitectState, permissionCountOf, type ArchitectMessage, type ChainNode } from "@/lib/chain-types";
import { ChainNodeIcon, formatCost, formatDuration } from "./chain-ui";
import { cn } from "@/lib/utils";

const EXAMPLES = [
  "制作对标漫剧剧本的链路，先拆人物与章节，再生成正文并做一致性检查",
  "把项目资料整理成可追溯的研究报告，包含检索、分析、引用校验和人工审核",
  "制作短视频选题到成片文案的链路，自动检查平台规则并给出发布清单",
];

function MessageIcon({ message }: { message: ArchitectMessage }) {
  if (message.role === "user") return <User className="size-3.5" aria-hidden="true" />;
  if (message.role === "architect") return <Bot className="size-3.5" aria-hidden="true" />;
  return <Info className="size-3.5" aria-hidden="true" />;
}

function BudgetRow({
  icon: Icon,
  label,
  value,
  limit,
}: {
  icon: typeof Clock3;
  label: string;
  value: string;
  limit?: string;
}) {
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="text-muted-foreground">{label}</span>
      <span className="ml-auto font-mono text-foreground">{value}</span>
      {limit && <span className="font-mono text-[10px] text-muted-foreground">/ {limit}</span>}
    </div>
  );
}

export function ArchitectPanel() {
  const draft = useChains((state) => state.library.drafts.find((item) => item.id === state.selectedDraftId) ?? null);
  const stage = useChains((state) => state.stage);
  const selectedNodeId = useChains((state) => state.selectedNodeId);
  const sendArchitectMessage = useChains((state) => state.sendArchitectMessage);
  const confirmChange = useChains((state) => state.confirmChange);
  const selectNode = useChains((state) => state.selectNode);
  const storeError = useChains((state) => state.error);
  const [collapsed, setCollapsed] = useState(false);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setCollapsed(stage !== "design");
  }, [stage]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
    });
    return () => cancelAnimationFrame(frame);
  }, [draft?.messages.length, sending]);

  const selectedNode = useMemo(
    () => draft?.definition.nodes.find((node) => node.id === selectedNodeId) ?? null,
    [draft, selectedNodeId],
  );

  const nodeById = useMemo(
    () => new Map(draft?.definition.nodes.map((node) => [node.id, node]) ?? []),
    [draft],
  );

  const latestMessage = draft?.messages.at(-1);
  const pendingMessage = latestMessage?.pendingConfirmation ? latestMessage : null;
  const error = localError ?? storeError;
  const architect = normalizeArchitectState(draft?.architect);

  const send = async (message: string) => {
    const content = message.trim();
    if (!draft || !content || sending) return;
    setSending(true);
    setLocalError(null);
    setInput("");
    try {
      await sendArchitectMessage(draft.id, content);
    } catch (caught) {
      setInput(content);
      setLocalError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  const applyPending = async (approved: boolean) => {
    if (!draft || sending) return;
    setSending(true);
    setLocalError(null);
    try {
      await confirmChange(draft.id, approved);
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!pendingMessage) void send(input);
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!pendingMessage) void send(input);
    }
  };

  const locateNode = (nodeId: string) => {
    selectNode(nodeId);
  };

  if (!draft) {
    return (
      <aside className="flex h-full w-[300px] shrink-0 flex-col border-r border-border bg-sidebar" aria-label="架构师对话">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <Bot className="size-4 text-brand" aria-hidden="true" />
          <h2 className="text-[13px] font-semibold">架构师对话</h2>
        </div>
        <div className="flex flex-1 items-center px-5 text-center text-[12.5px] leading-relaxed text-muted-foreground">
          请先创建或选择一条临时链路，再向架构师描述你要制作的工作流。
        </div>
      </aside>
    );
  }

  if (collapsed) {
    return (
      <aside className="flex h-full w-11 shrink-0 flex-col items-center border-r border-border bg-sidebar py-2" aria-label="架构师对话已收起">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="flex min-h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          aria-label="展开架构师对话"
          aria-expanded="false"
          title="展开架构师对话"
        >
          <MessageSquareText className="size-4" aria-hidden="true" />
          <ChevronRight className="size-3" aria-hidden="true" />
        </button>
        {latestMessage?.pendingConfirmation && (
          <span className="mt-3 flex size-6 items-center justify-center rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300" title="有待确认变更">
            <AlertTriangle className="size-3.5" aria-hidden="true" />
          </span>
        )}
      </aside>
    );
  }

  return (
    <aside className="flex h-full min-h-0 w-[300px] shrink-0 flex-col border-r border-border bg-sidebar" aria-label="架构师对话">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <Bot className="size-4 text-brand" aria-hidden="true" />
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">架构师对话</h2>
        <span className="rounded border border-dashed border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">草稿</span>
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          aria-label="收起架构师对话"
          aria-expanded="true"
          title="收起架构师对话"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {draft.messages.length === 0 ? (
          <div className="flex min-h-full flex-col justify-center py-4">
            <div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-border bg-background text-brand">
              <SquarePen className="size-4" aria-hidden="true" />
            </div>
            <h3 className="text-[14px] font-semibold">告诉我想制作什么链路</h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
              描述目标产物、使用场景和验收标准。架构师会先拆分职能，再生成可编辑、可测试的节点图。
            </p>
            <div className="mt-4 space-y-2" aria-label="示例需求">
              {EXAMPLES.map((example, index) => (
                <button
                  key={example}
                  type="button"
                  onClick={() => {
                    setInput(example);
                    requestAnimationFrame(() => inputRef.current?.focus());
                  }}
                  className="group flex w-full items-start gap-2 rounded-lg border border-border bg-background px-2.5 py-2 text-left text-[11.5px] leading-relaxed transition-colors hover:border-brand/40 hover:bg-brand-soft/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                >
                  <span className="mt-0.5 font-mono text-[10px] text-muted-foreground">0{index + 1}</span>
                  <span className="flex-1">{example}</span>
                  <ArrowUp className="mt-0.5 size-3 shrink-0 rotate-45 text-muted-foreground group-hover:text-brand" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          <ol className="space-y-3" aria-label="架构师消息">
            {draft.messages.map((message) => (
              <li
                key={message.id}
                className={cn(
                  "rounded-lg border px-2.5 py-2",
                  message.role === "user"
                    ? "ml-5 border-brand/25 bg-brand-soft/40"
                    : message.role === "system"
                      ? "border-border bg-muted/50"
                      : "border-border bg-background",
                )}
              >
                <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground">
                  <MessageIcon message={message} />
                  <span>{message.role === "user" ? "你" : message.role === "architect" ? "链路架构师" : "系统"}</span>
                  <time className="ml-auto text-[9.5px] font-normal" dateTime={message.createdAt}>
                    {new Date(message.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
                  </time>
                </div>
                <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-foreground">{message.content}</p>
                {message.changeSummary && (
                  <div className="mt-2 rounded-md border border-brand/20 bg-brand-soft/30 px-2 py-1.5">
                    <div className="mb-0.5 flex items-center gap-1 text-[10.5px] font-medium text-brand">
                      <GitBranch className="size-3" aria-hidden="true" />
                      变更摘要
                    </div>
                    <p className="text-[11px] leading-relaxed text-foreground">{message.changeSummary}</p>
                  </div>
                )}
                {!!message.changedNodeIds?.length && (
                  <div className="mt-2">
                    <p className="mb-1 text-[10px] text-muted-foreground">本次变更节点</p>
                    <div className="flex flex-wrap gap-1">
                      {message.changedNodeIds.map((nodeId) => {
                        const node = nodeById.get(nodeId);
                        return (
                          <button
                            key={nodeId}
                            type="button"
                            onClick={() => locateNode(nodeId)}
                            className={cn(
                              "inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-1 text-left text-[10px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                              selectedNodeId === nodeId
                                ? "border-brand bg-brand-soft text-brand"
                                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                            )}
                            aria-label={`定位节点 ${node?.name ?? nodeId}`}
                          >
                            {node && <ChainNodeIcon type={node.type} className="size-3 shrink-0" />}
                            <span className="truncate">{node?.name ?? nodeId}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}

        {sending && (
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-2 text-[11.5px] text-muted-foreground" role="status" aria-live="polite">
            <LoaderCircle className="size-3.5 animate-spin text-brand" aria-hidden="true" />
            架构师正在处理，等待真实响应…
          </div>
        )}

        {selectedNode && <NodeReference node={selectedNode} nodeById={nodeById} />}
      </div>

      {pendingMessage && !sending && (
        <section className="shrink-0 border-t border-amber-500/30 bg-amber-500/10 px-3 py-2.5" aria-labelledby="architect-confirmation-title">
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-amber-800 dark:text-amber-200">
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            <span id="architect-confirmation-title">敏感变更等待确认</span>
          </div>
          <p className="mt-1 text-[10.5px] leading-relaxed text-amber-900/80 dark:text-amber-200/80">
            可能涉及权限提升、脚本运行或删除节点。未确认前不会视为已批准。
          </p>
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              onClick={() => void applyPending(true)}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-amber-700 px-2 py-1.5 text-[10.5px] font-medium text-white transition-colors hover:bg-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
            >
              <Check className="size-3" aria-hidden="true" />
              确认变更
            </button>
            <button
              type="button"
              onClick={() => void applyPending(false)}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-amber-500/40 px-2 py-1.5 text-[10.5px] font-medium text-amber-900 transition-colors hover:bg-amber-500/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 dark:text-amber-200"
            >
              <X className="size-3" aria-hidden="true" />
              拒绝并调整
            </button>
          </div>
        </section>
      )}

      <section className="shrink-0 border-t border-border px-3 py-2" aria-label="架构师修复预算">
        <div className="mb-1.5 flex items-center justify-between text-[10.5px]">
          <span className="font-medium text-muted-foreground">修复轮次</span>
          <span className="font-mono">{architect.repairRounds} / {architect.maxRepairRounds}</span>
        </div>
        <div className="space-y-1">
          <BudgetRow
            icon={MessageSquareText}
            label="Token"
            value={architect.usage.tokens.toLocaleString()}
            limit={architect.budget.maxTokens?.toLocaleString()}
          />
          <BudgetRow
            icon={CircleDollarSign}
            label="费用"
            value={formatCost(architect.usage.costUsd)}
            limit={architect.budget.maxCostUsd === undefined ? undefined : formatCost(architect.budget.maxCostUsd)}
          />
          <BudgetRow
            icon={Clock3}
            label="用时"
            value={formatDuration(architect.usage.durationMs)}
            limit={architect.budget.maxDurationMs === undefined ? undefined : formatDuration(architect.budget.maxDurationMs)}
          />
        </div>
        {architect.noImprovementRounds > 0 && (
          <p className="mt-1.5 text-[10px] text-muted-foreground">连续无改善 {architect.noImprovementRounds} 轮</p>
        )}
        {architect.stopReason && (
          <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-red-500/25 bg-red-500/5 px-2 py-1.5 text-[10.5px] leading-relaxed text-red-700 dark:text-red-300" role="status">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
            <span>已停止：{architect.stopReason}</span>
          </div>
        )}
      </section>

      {error && (
        <div className="shrink-0 border-t border-red-500/20 bg-red-500/5 px-3 py-2 text-[10.5px] leading-relaxed text-red-700 dark:text-red-300" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={submit} className="shrink-0 border-t border-border p-2.5">
        <label htmlFor="architect-message" className="sr-only">给架构师发送消息</label>
        <div className="rounded-lg border border-border bg-background focus-within:border-brand/50">
          <textarea
            ref={inputRef}
            id="architect-message"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onInputKeyDown}
            rows={3}
            disabled={sending || !!pendingMessage}
            placeholder={pendingMessage ? "请先确认或拒绝上方敏感变更…" : "继续描述需求或要求调整…"}
            className="block max-h-32 min-h-16 w-full resize-none bg-transparent px-2.5 py-2 text-[12px] leading-relaxed outline-none disabled:opacity-60"
          />
          <div className="flex items-center justify-between px-2 pb-1.5">
            <span className="text-[9.5px] text-muted-foreground">{pendingMessage ? "敏感变更需要明确确认" : "Enter 发送 · Shift+Enter 换行"}</span>
            <button
              type="submit"
              disabled={!input.trim() || sending || !!pendingMessage}
              className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              aria-label="发送消息"
              title="发送消息"
            >
              {sending ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-3.5" aria-hidden="true" />}
            </button>
          </div>
        </div>
      </form>
    </aside>
  );
}

function NodeReference({ node, nodeById }: { node: ChainNode; nodeById: Map<string, ChainNode> }) {
  const dependencyNames = node.dependsOn.map((id) => nodeById.get(id)?.name ?? id);
  const permissionCount = permissionCountOf(node.permissions);

  return (
    <section className="mt-3 rounded-lg border border-brand/30 bg-brand-soft/25 px-2.5 py-2" aria-label="当前节点上下文引用">
      <div className="flex items-center gap-1.5 text-[10.5px] font-medium text-brand">
        <ChainNodeIcon type={node.type} className="size-3.5" />
        <span className="min-w-0 truncate">上下文：{node.name}</span>
      </div>
      <p className="mt-1 text-[10px] text-muted-foreground">{CHAIN_NODE_LABELS[node.type]} · 依赖 {dependencyNames.length ? dependencyNames.join("、") : "无"}</p>
      {(node.config.role || node.config.prompt) && (
        <p className="mt-1 line-clamp-3 text-[10.5px] leading-relaxed text-foreground">
          {node.config.role ? `${node.config.role}：` : ""}{node.config.prompt ?? "已设置角色，未填写提示词"}
        </p>
      )}
      {permissionCount > 0 && (
        <p className="mt-1 flex items-center gap-1 text-[10px] text-amber-700 dark:text-amber-300">
          <AlertTriangle className="size-3" aria-hidden="true" />
          该节点配置了 {permissionCount} 项权限
        </p>
      )}
    </section>
  );
}
