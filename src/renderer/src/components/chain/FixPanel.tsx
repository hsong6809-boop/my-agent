import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BadgeCheck,
  CheckCircle2,
  CircleDashed,
  Code2,
  Coins,
  FileCheck2,
  FlaskConical,
  GitBranch,
  ListChecks,
  LoaderCircle,
  LockKeyhole,
  ShieldAlert,
  Timer,
  XCircle,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import { normalizeChainTestReport, normalizePermissions, type ChainNode, type ChainPermissions } from "@/lib/chain-types";
import {
  ChainBadge,
  ChainDialog,
  ChainEmptyState,
  ChainNodeIcon,
  formatCost,
  formatDuration,
  summarizeNodeTypes,
} from "./chain-ui";
import { cn } from "@/lib/utils";

const PERMISSION_LABELS: Record<Exclude<keyof ChainPermissions, "tools">, string> = {
  network: "网络访问",
  environment: "环境变量读取",
  fileRead: "文件读取",
  fileWrite: "文件写入",
  projectWrite: "项目目录写入",
  mcp: "MCP / 外部工具调用",
};

function permissionSummary(value: unknown): string[] {
  const permissions = normalizePermissions(value);
  const labels = (Object.keys(PERMISSION_LABELS) as Array<Exclude<keyof ChainPermissions, "tools">>)
    .filter((key) => permissions[key] === true)
    .map((key) => PERMISSION_LABELS[key]);
  if (permissions.tools?.length) labels.push(`工具：${permissions.tools.join("、")}`);
  return labels;
}

function nodePermissionText(node: ChainNode): string | null {
  const labels = permissionSummary(node.permissions);
  return labels.length > 0 ? `节点“${node.name}”：${labels.join("、")}` : null;
}

function ChecklistItem({ label, detail, passed, pending = false }: { label: string; detail: string; passed: boolean; pending?: boolean }) {
  return (
    <li className="flex items-start gap-2.5 rounded-md border border-border bg-background px-3 py-2.5">
      {pending
        ? <CircleDashed className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        : passed
          ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          : <XCircle className="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-[11.5px] font-medium">{label}</p>
          <span className={cn("text-[10px] font-medium", pending ? "text-muted-foreground" : passed ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300")}>
            {pending ? "待验证" : passed ? "通过" : "未通过"}
          </span>
        </div>
        <p className="mt-0.5 text-[10.5px] leading-relaxed text-muted-foreground">{detail}</p>
      </div>
    </li>
  );
}

export function FixPanel() {
  const draft = useChains((state) => state.library.drafts.find((item) => item.id === state.selectedDraftId) ?? null);
  const versions = useChains((state) => state.library.versions);
  const confirmFix = useChains((state) => state.confirmFix);
  const setStage = useChains((state) => state.setStage);
  const storeError = useChains((state) => state.error);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [riskReviewed, setRiskReviewed] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setRiskReviewed(false);
    setConfirmOpen(false);
    setLocalError(null);
  }, [draft?.id]);

  const report = draft?.testReports[0] ? normalizeChainTestReport(draft.testReports[0]) : null;
  const chainVersions = useMemo(
    () => draft ? versions.filter((version) => version.chainId === draft.chainId) : [],
    [draft, versions],
  );
  const nextVersionNo = chainVersions.reduce((highest, version) => Math.max(highest, version.versionNo), 0) + 1;
  const parentVersion = draft?.parentVersionId ? chainVersions.find((version) => version.id === draft.parentVersionId) : null;
  const latestMessage = draft?.messages.at(-1);
  const pendingConfirmation = latestMessage?.pendingConfirmation === true;

  const risks = useMemo(() => {
    if (!draft) return [];
    const items = new Set<string>(report?.permissionRisks ?? []);
    for (const label of permissionSummary(draft.definition.permissions)) items.add(`链路级权限：${label}`);
    for (const node of draft.definition.nodes) {
      const text = nodePermissionText(node);
      if (text) items.add(text);
    }
    const scriptNodes = draft.definition.nodes.filter((node) => node.type === "script");
    if (scriptNodes.length > 0) {
      items.add(`包含 ${scriptNodes.length} 个 Script 节点，需在受限环境执行并锁定脚本版本。`);
    }
    for (const node of scriptNodes) {
      if (node.config.scriptRef) items.add(`脚本节点“${node.name}”引用 ${node.config.scriptRef}。`);
      else if (node.config.script) items.add(`脚本节点“${node.name}”包含内联脚本。`);
    }
    return [...items];
  }, [draft, report]);

  if (!draft) {
    return (
      <section className="flex h-full min-h-0 flex-1 items-center justify-center p-6" aria-label="固定面板">
        <ChainEmptyState icon={LockKeyhole} title="还没有可固定的草稿" description="请先创建链路并完成真实测试。未通过验收的临时链路不能固定。" />
      </section>
    );
  }

  const humanCases = report?.cases.filter((item) => item.requiresHumanReview) ?? [];
  const humanPassed = humanCases.length > 0 && humanCases.every((item) => item.humanApproved);
  const humanRequired = draft.definition.acceptance.requireHumanReview || humanCases.length > 0;
  const coreChecksPassed = !!report
    && report.gates.structure.passed
    && report.gates.contracts.passed
    && report.gates.realRun.passed
    && report.gates.standardCases.passed
    && (!humanRequired || humanPassed)
    && !pendingConfirmation;
  const canConfirm = !!report?.eligibleToFix && coreChecksPassed && riskReviewed && !confirming;
  const passedCases = report?.cases.filter((item) => item.passed) ?? [];
  const scriptCount = draft.definition.nodes.filter((node) => node.type === "script").length;
  const error = localError ?? storeError;

  const submitFix = async () => {
    // 固定是发布动作：只能在二次确认弹层里触发，且必须已勾选风险确认。
    if (!confirmOpen || !canConfirm) return;
    setConfirming(true);
    setLocalError(null);
    try {
      await confirmFix(draft.id);
      setConfirmOpen(false);
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setConfirming(false);
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-1 flex-col bg-background" aria-labelledby="fix-panel-title">
      <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <LockKeyhole className="size-4 text-brand" aria-hidden="true" />
            <h2 id="fix-panel-title" className="truncate text-[14px] font-semibold">固定链路</h2>
            <ChainBadge tone="fixed">v{nextVersionNo}</ChainBadge>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">{draft.definition.name} · 固定前最后确认</p>
        </div>
        <button
          type="button"
          onClick={() => setStage("design")}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          返回修改
        </button>
        <button
          type="button"
          onClick={() => {
            setLocalError(null);
            setConfirmOpen(true);
          }}
          disabled={!canConfirm}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-35"
          title={!report?.eligibleToFix ? "测试未通过，不能固定" : !riskReviewed ? "请先确认权限与脚本风险" : "固定链路"}
        >
          <LockKeyhole className="size-3.5" aria-hidden="true" />
          固定为链路
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-5xl space-y-4">
          {!report ? (
            <ChainEmptyState
              icon={FlaskConical}
              title="缺少测试证据，不能固定"
              description="先运行真实测试并生成四层验收报告。Mock 结果不能作为固定依据。"
              action={
                <button type="button" onClick={() => setStage("test")} className="rounded-md bg-violet-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-violet-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500">前往测试</button>
              }
            />
          ) : (
            <>
              <section className={cn("rounded-lg border px-3.5 py-3", report.eligibleToFix && coreChecksPassed ? "border-emerald-600/35 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5")} aria-live="polite">
                <div className="flex items-start gap-2.5">
                  {report.eligibleToFix && coreChecksPassed
                    ? <BadgeCheck className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    : <XCircle className="mt-0.5 size-5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />}
                  <div className="min-w-0 flex-1">
                    <h3 className={cn("text-[13px] font-semibold", report.eligibleToFix && coreChecksPassed ? "text-emerald-800 dark:text-emerald-300" : "text-red-800 dark:text-red-300")}>
                      {report.eligibleToFix && coreChecksPassed ? "验收证据齐全，等待你的最终确认" : "当前不满足固定条件"}
                    </h3>
                    <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
                      {pendingConfirmation ? "架构师仍有敏感变更等待确认。" : !report.eligibleToFix ? "存在未通过门槛，请返回测试或设计阶段修复。" : "固定操作不会由架构师自动执行。"}
                    </p>
                  </div>
                  <ChainBadge tone={report.eligibleToFix && coreChecksPassed ? "success" : "danger"}>
                    {report.eligibleToFix && coreChecksPassed ? "可确认固定" : "禁止固定"}
                  </ChainBadge>
                </div>
              </section>

              <section className="grid gap-3 lg:grid-cols-[1.15fr_0.85fr]" aria-labelledby="fix-checklist-title">
                <div className="rounded-lg border border-border">
                  <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
                    <ListChecks className="size-3.5 text-brand" aria-hidden="true" />
                    <h3 id="fix-checklist-title" className="text-[12.5px] font-semibold">固定检查清单</h3>
                  </div>
                  <ul className="space-y-2 p-3">
                    <ChecklistItem label="结构校验" detail="节点、依赖、权限和拓扑合法" passed={report.gates.structure.passed} />
                    <ChecklistItem label="契约校验" detail="上下游 Schema 可以正确衔接" passed={report.gates.contracts.passed} />
                    <ChecklistItem label="真实样例试跑" detail="Mock 不作为固定依据" passed={report.gates.realRun.passed} />
                    <ChecklistItem label="标准用例验收" detail={`${passedCases.length} / ${report.cases.length} 个用例通过`} passed={report.gates.standardCases.passed} />
                    <ChecklistItem
                      label="人工抽检"
                      detail={humanRequired ? `${humanCases.filter((item) => item.humanApproved).length} / ${humanCases.length} 个需人工用例已批准` : "本条链路未要求人工抽检"}
                      passed={!humanRequired || humanPassed}
                      pending={humanRequired && humanCases.length === 0}
                    />
                    <ChecklistItem label="敏感变更确认" detail={pendingConfirmation ? "仍有 pendingConfirmation 等待处理" : "没有待确认的权限、脚本或删除变更"} passed={!pendingConfirmation} />
                  </ul>
                </div>

                <div className="space-y-3">
                  <section className="rounded-lg border border-border p-3" aria-labelledby="version-summary-title">
                    <h3 id="version-summary-title" className="flex items-center gap-1.5 text-[12px] font-semibold"><GitBranch className="size-3.5 text-brand" aria-hidden="true" />版本确认</h3>
                    <dl className="mt-2 space-y-1.5 text-[10.5px]">
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">固定后版本</dt><dd className="font-mono font-medium">v{nextVersionNo}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">来源版本</dt><dd>{parentVersion ? `v${parentVersion.versionNo}` : "新链路"}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">草稿 ID</dt><dd className="truncate font-mono text-[9.5px]" title={draft.id}>{draft.id}</dd></div>
                    </dl>
                    <p className="mt-2 rounded border border-border bg-muted/30 px-2 py-1.5 text-[10px] leading-relaxed text-muted-foreground">固定时记录模型、Skill、脚本、工具与执行器版本，便于复现。</p>
                  </section>

                  <section className="rounded-lg border border-border p-3" aria-labelledby="node-summary-title">
                    <h3 id="node-summary-title" className="flex items-center gap-1.5 text-[12px] font-semibold"><FileCheck2 className="size-3.5 text-brand" aria-hidden="true" />节点统计</h3>
                    <p className="mt-2 font-mono text-[18px] font-semibold">{draft.definition.nodes.length}<span className="ml-1 text-[10px] font-normal text-muted-foreground">个节点</span></p>
                    <p className="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">{summarizeNodeTypes(draft.definition.nodes)}</p>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {draft.definition.nodes.map((node) => (
                        <span key={node.id} className="inline-flex max-w-full items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[9.5px]" title={node.name}>
                          <ChainNodeIcon type={node.type} className="size-3" />
                          <span className="truncate">{node.name}</span>
                        </span>
                      ))}
                    </div>
                  </section>

                  <section className="rounded-lg border border-border p-3" aria-labelledby="estimate-summary-title">
                    <h3 id="estimate-summary-title" className="text-[12px] font-semibold">预计成本与耗时</h3>
                    <p className="mt-1 text-[10px] text-muted-foreground">基于最近一次真实验收，不是虚构估算。</p>
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <div className="rounded border border-border px-2 py-1.5"><Coins className="size-3.5 text-muted-foreground" aria-hidden="true" /><p className="mt-1 font-mono text-[12px] font-medium">{formatCost(report.averageCostUsd)}</p><p className="text-[9px] text-muted-foreground">平均成本</p></div>
                      <div className="rounded border border-border px-2 py-1.5"><Timer className="size-3.5 text-muted-foreground" aria-hidden="true" /><p className="mt-1 font-mono text-[12px] font-medium">{formatDuration(report.worstDurationMs)}</p><p className="text-[9px] text-muted-foreground">最差耗时</p></div>
                    </div>
                  </section>
                </div>
              </section>

              <section className="rounded-lg border border-border" aria-labelledby="passed-cases-title">
                <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
                  <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden="true" />
                  <h3 id="passed-cases-title" className="text-[12.5px] font-semibold">已通过用例</h3>
                  <span className="ml-auto text-[10px] text-muted-foreground">{passedCases.length} 个</span>
                </div>
                {passedCases.length === 0 ? (
                  <p className="px-3 py-4 text-[11px] text-muted-foreground">没有已通过的标准用例。</p>
                ) : (
                  <ul className="divide-y divide-border">
                    {passedCases.map((item) => (
                      <li key={item.testCaseId} className="flex flex-wrap items-center gap-2 px-3 py-2">
                        <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{item.name}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">通过率 {(item.passRate <= 1 ? item.passRate * 100 : item.passRate).toFixed(1)}%</span>
                        {item.requiresHumanReview && <ChainBadge tone="success">人工已批准</ChainBadge>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="rounded-lg border border-amber-500/30 bg-amber-500/5" aria-labelledby="fix-risks-title">
                <div className="flex items-center gap-2 px-3 py-2">
                  <ShieldAlert className="size-4 text-amber-700 dark:text-amber-300" aria-hidden="true" />
                  <h3 id="fix-risks-title" className="text-[12.5px] font-semibold text-amber-900 dark:text-amber-200">权限与脚本风险</h3>
                  {scriptCount > 0 && <ChainBadge tone="warning"><Code2 className="mr-1 size-3" aria-hidden="true" />Script × {scriptCount}</ChainBadge>}
                </div>
                <div className="px-3 pb-3">
                  {risks.length === 0 ? (
                    <p className="text-[10.5px] leading-relaxed text-muted-foreground">当前定义未声明额外网络、文件、环境、项目写入或脚本风险。</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {risks.map((risk, index) => (
                        <li key={`${risk}-${index}`} className="flex items-start gap-1.5 text-[10.5px] leading-relaxed text-amber-900/90 dark:text-amber-200/90">
                          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                          <span>{risk}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <label className="mt-3 flex cursor-pointer items-start gap-2 rounded border border-amber-500/30 bg-background px-2.5 py-2">
                    <input type="checkbox" checked={riskReviewed} onChange={(event) => setRiskReviewed(event.target.checked)} className="mt-0.5 size-3.5 accent-amber-700" />
                    <span className="text-[10.5px] leading-relaxed">我已查看以上权限与脚本风险，并确认将它们纳入固定版本。</span>
                  </label>
                </div>
              </section>

              <section className="flex items-start gap-2.5 rounded-lg border border-brand/25 bg-brand-soft/30 px-3 py-2.5">
                <GitBranch className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
                <div>
                  <p className="text-[11.5px] font-semibold">固定后修改将创建新草稿</p>
                  <p className="mt-0.5 text-[10.5px] leading-relaxed text-muted-foreground">已固定版本不会被原地改写；后续调整、测试和重新固定都在新草稿中进行，旧版本继续可用。</p>
                </div>
              </section>

              {error && <p className="rounded border border-red-500/25 bg-red-500/5 px-3 py-2 text-[10.5px] text-red-700 dark:text-red-300" role="alert">{error}</p>}
            </>
          )}
        </div>
      </div>

      {confirmOpen && (
        <ChainDialog
          title={`确认固定为 v${nextVersionNo}`}
          description="这是发布动作。架构师不能代替你确认，固定后旧版本仍会保留。"
          onClose={() => {
            if (!confirming) setConfirmOpen(false);
          }}
        >
          <div className="space-y-4">
            <section className="rounded-lg border border-border bg-muted/20 p-3">
              <h3 className="text-[12px] font-semibold">{draft.definition.name}</h3>
              <p className="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">{draft.definition.description || "未填写链路说明"}</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <ChainBadge tone="fixed">版本 v{nextVersionNo}</ChainBadge>
                <ChainBadge tone="neutral">{draft.definition.nodes.length} 个节点</ChainBadge>
                <ChainBadge tone="success">{passedCases.length} 个用例通过</ChainBadge>
                {scriptCount > 0 && <ChainBadge tone="warning">Script × {scriptCount}</ChainBadge>}
              </div>
            </section>

            <dl className="grid grid-cols-2 gap-2 text-[10.5px]">
              <div className="rounded border border-border p-2"><dt className="text-muted-foreground">平均成本</dt><dd className="mt-1 font-mono font-medium">{formatCost(report?.averageCostUsd)}</dd></div>
              <div className="rounded border border-border p-2"><dt className="text-muted-foreground">最差耗时</dt><dd className="mt-1 font-mono font-medium">{formatDuration(report?.worstDurationMs)}</dd></div>
            </dl>

            <section>
              <h3 className="text-[11.5px] font-semibold">节点与风险确认</h3>
              <p className="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">{summarizeNodeTypes(draft.definition.nodes)}</p>
              {risks.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {risks.map((risk, index) => <li key={`${risk}-${index}`} className="flex gap-1.5 text-[10.5px] leading-relaxed text-amber-800 dark:text-amber-200"><AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" /><span>{risk}</span></li>)}
                </ul>
              )}
            </section>

            <p className="rounded border border-brand/25 bg-brand-soft/30 px-3 py-2 text-[10.5px] leading-relaxed"><strong>固定后修改将创建新草稿。</strong> 本次固定不会覆盖历史版本，也不会自动开始业务运行。</p>
            {error && <p className="rounded border border-red-500/25 bg-red-500/5 px-3 py-2 text-[10.5px] text-red-700 dark:text-red-300" role="alert">{error}</p>}

            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <button type="button" data-autofocus onClick={() => setConfirmOpen(false)} disabled={confirming} className="rounded-md border border-border px-3 py-1.5 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-45">返回修改</button>
              <button
                type="button"
                onClick={() => void submitFix()}
                disabled={!canConfirm}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-35"
              >
                {confirming ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <LockKeyhole className="size-3.5" aria-hidden="true" />}
                {confirming ? "正在固定" : `确认固定为 v${nextVersionNo}`}
              </button>
            </div>
          </div>
        </ChainDialog>
      )}
    </section>
  );
}
