import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  ExternalLink,
  FlaskConical,
  GitCompareArrows,
  ListChecks,
  LoaderCircle,
  Play,
  ShieldAlert,
  UserCheck,
  XCircle,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import {
  normalizeChainTestReport,
  type ChainDraft,
  type ChainTestCase,
  type ChainTestCaseReport,
  type ChainTestReport,
  type ChainValidationIssue,
} from "@/lib/chain-types";
import {
  ChainBadge,
  ChainDialog,
  ChainEmptyState,
  ChainNodeIcon,
  ChainStatusIcon,
  formatCost,
  formatDuration,
} from "./chain-ui";
import { cn } from "@/lib/utils";

const GATE_LABELS = {
  structure: { title: "结构校验", description: "节点、依赖、契约、权限与循环合法" },
  contracts: { title: "契约校验", description: "上下游输入输出可以正确解析" },
  realRun: { title: "样例试跑", description: "真实执行器端到端运行，无阻塞错误" },
  standardCases: { title: "标准用例验收", description: "标准输入达到产物与质量阈值" },
} as const;

type GateKey = keyof typeof GATE_LABELS;

function percent(value: number): string {
  const normalized = value <= 1 ? value * 100 : value;
  return `${Number.isFinite(normalized) ? normalized.toFixed(1) : "0.0"}%`;
}

function jsonText(value: unknown): string {
  if (value === undefined) return "未提供";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseInput(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`测试输入不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("测试输入必须是 JSON 对象，不能是数组、 null 或基础类型。");
  }
  return parsed as Record<string, unknown>;
}

function MockNotice({ compact = false }: { compact?: boolean }) {
  return (
    <div className={cn("flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200", compact ? "px-2.5 py-2" : "px-3 py-2.5")} role="note">
      <FlaskConical className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p className={cn("leading-relaxed", compact ? "text-[10.5px]" : "text-[11.5px]")}>
        <span className="font-semibold">Mock 不能作为固定依据。</span>
        {compact ? "仅可用于结构演示。" : " Mock 只能用于结构演示；固定必须使用真实执行器的试跑和标准用例证据。"}
      </p>
    </div>
  );
}

export function TestPanel() {
  const draft = useChains((state) => state.library.drafts.find((item) => item.id === state.selectedDraftId) ?? null);
  const runTests = useChains((state) => state.runTests);
  const fixDraft = useChains((state) => state.fixDraft);
  const openRun = useChains((state) => state.openRun);
  const selectNode = useChains((state) => state.selectNode);
  const setInspectorOpen = useChains((state) => state.setInspectorOpen);
  const setStage = useChains((state) => state.setStage);
  const storeError = useChains((state) => state.error);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [fullRegression, setFullRegression] = useState(false);
  const [selectedCaseIds, setSelectedCaseIds] = useState<string[]>([]);
  const [inputJson, setInputJson] = useState("{}");
  const [inputError, setInputError] = useState<string | null>(null);

  const enabledTests = useMemo(
    () => draft?.definition.tests.filter((test) => test.enabled !== false) ?? [],
    [draft],
  );
  const report = draft?.testReports[0] ? normalizeChainTestReport(draft.testReports[0]) : null;
  const error = localError ?? storeError;

  useEffect(() => {
    if (!draft) return;
    setSelectedCaseIds(draft.definition.tests.filter((test) => test.enabled !== false).map((test) => test.id));
  }, [draft?.id, draft?.definition.tests]);

  useEffect(() => {
    if (!draft) return;
    const firstTest = draft.definition.tests.find((test) => test.enabled !== false);
    setInputJson(JSON.stringify(firstTest?.input ?? {}, null, 2));
    setInputError(null);
  }, [draft?.id]);

  const locateNode = (nodeId: string) => {
    selectNode(nodeId);
    setInspectorOpen(true);
    setStage("design");
  };

  const executeTests = async () => {
    if (!draft || running || repairing) return;
    if (enabledTests.length > 0 && selectedCaseIds.length === 0) {
      setInputError("请至少选择一个标准用例。");
      return;
    }
    let input: Record<string, unknown>;
    try {
      input = parseInput(inputJson);
      setInputError(null);
    } catch (caught) {
      setInputError(caught instanceof Error ? caught.message : String(caught));
      return;
    }

    setRunning(true);
    setLocalError(null);
    try {
      await runTests(draft.id, {
        testCaseIds: fullRegression ? undefined : selectedCaseIds.length > 0 ? selectedCaseIds : undefined,
        fullRegression,
        input,
      });
      setDrawerOpen(false);
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunning(false);
    }
  };

  const repairAndRetest = async () => {
    if (!draft || running || repairing) return;
    setRepairing(true);
    setLocalError(null);
    try {
      await fixDraft(draft.id, { fullRegression: true });
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRepairing(false);
    }
  };

  if (!draft) {
    return (
      <section className="flex h-full min-h-0 flex-1 items-center justify-center p-6" aria-label="测试面板">
        <ChainEmptyState
          icon={FlaskConical}
          title="还没有可测试的草稿"
          description="请先从链路库创建或打开一条临时链路。测试报告只会使用该草稿的真实定义和运行证据。"
        />
      </section>
    );
  }

  return (
    <section className="flex h-full min-h-0 flex-1 flex-col bg-background" aria-labelledby="test-panel-title">
      <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <FlaskConical className="size-4 text-violet-600 dark:text-violet-400" aria-hidden="true" />
            <h2 id="test-panel-title" className="truncate text-[14px] font-semibold">测试与验收</h2>
            {report && (
              <ChainBadge tone={report.eligibleToFix ? "success" : "danger"}>
                {report.eligibleToFix ? "全部通过" : "未通过"}
              </ChainBadge>
            )}
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">四层门槛通过后，仍需你确认固定。</p>
        </div>
        <fieldset className="flex items-center gap-1 rounded-md border border-violet-500/25 bg-violet-500/5 p-0.5">
          <legend className="sr-only">回归范围</legend>
          <label className={cn("cursor-pointer rounded px-2 py-1 text-[10.5px] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-violet-500", !fullRegression ? "bg-violet-600 text-white" : "text-violet-800 dark:text-violet-200")}>
            <input
              type="radio"
              name="regression-scope"
              checked={!fullRegression}
              onChange={() => setFullRegression(false)}
              className="sr-only"
            />
            受影响用例
          </label>
          <label className={cn("cursor-pointer rounded px-2 py-1 text-[10.5px] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-violet-500", fullRegression ? "bg-violet-600 text-white" : "text-violet-800 dark:text-violet-200")}>
            <input
              type="radio"
              name="regression-scope"
              checked={fullRegression}
              onChange={() => {
                setFullRegression(true);
                setSelectedCaseIds(enabledTests.map((test) => test.id));
              }}
              className="sr-only"
            />
            完整回归
          </label>
        </fieldset>
        <button
          type="button"
          onClick={() => {
            setLocalError(null);
            setDrawerOpen(true);
          }}
          disabled={running}
          className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-3 py-1.5 text-[11.5px] font-medium text-white transition-colors hover:bg-violet-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 disabled:opacity-45"
        >
          {running ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
          {running ? "测试运行中" : report ? "配置并重跑" : "配置测试输入"}
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-5xl space-y-4">
          <MockNotice />
          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/5 px-3 py-2 text-[11.5px] leading-relaxed text-red-700 dark:text-red-300" role="alert">
              <XCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {error}
            </div>
          )}
          {running && (
            <div className="flex items-center gap-2 rounded-lg border border-violet-500/25 bg-violet-500/5 px-3 py-2.5 text-[11.5px] text-violet-800 dark:text-violet-200" role="status" aria-live="polite">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              正在执行真实测试，等待运行器返回结果；不显示估算进度。
            </div>
          )}

          {!report ? (
            <ChainEmptyState
              icon={ClipboardCheck}
              title="还没有验收报告"
              description="配置入口输入并运行测试。报告将展示结构、契约、真实试跑和标准用例四层结果，以及每次运行的成本、耗时和问题。"
              action={
                <button
                  type="button"
                  onClick={() => setDrawerOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-violet-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500"
                >
                  <Play className="size-3.5" aria-hidden="true" />
                  开始测试
                </button>
              }
            />
          ) : (
            <TestReportView
              draft={draft}
              report={report}
              repairing={repairing}
              onRepair={() => void repairAndRetest()}
              onLocateNode={locateNode}
              onOpenRun={(id) => void openRun(id)}
            />
          )}
        </div>
      </div>

      {drawerOpen && (
        <TestInputDrawer
          draft={draft}
          tests={enabledTests}
          selectedCaseIds={selectedCaseIds}
          onSelectedCaseIdsChange={setSelectedCaseIds}
          inputJson={inputJson}
          onInputJsonChange={(value) => {
            setInputJson(value);
            setInputError(null);
          }}
          inputError={inputError}
          fullRegression={fullRegression}
          running={running}
          onClose={() => {
            if (!running) setDrawerOpen(false);
          }}
          onRun={() => void executeTests()}
        />
      )}
    </section>
  );
}

function TestReportView({
  draft,
  report,
  repairing,
  onRepair,
  onLocateNode,
  onOpenRun,
}: {
  draft: ChainDraft;
  report: ChainTestReport;
  repairing: boolean;
  onRepair: () => void;
  onLocateNode: (nodeId: string) => void;
  onOpenRun: (runId: string) => void;
}) {
  const caseById = new Map(draft.definition.tests.map((test) => [test.id, test]));
  const scores = report.cases.flatMap((item) => item.runs.map((run) => run.score).filter((score): score is number => score !== undefined));
  const averageScore = scores.length > 0 ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null;
  const humanCases = report.cases.filter((item) => item.requiresHumanReview);
  const approvedCases = humanCases.filter((item) => item.humanApproved);
  const createdAt = Date.parse(report.createdAt);
  const reportTime = Number.isFinite(createdAt) ? new Date(createdAt).toLocaleString("zh-CN") : "报告时间未知";

  return (
    <>
      <section className={cn("rounded-lg border px-3.5 py-3", report.eligibleToFix ? "border-emerald-600/35 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5")} aria-live="polite">
        <div className="flex items-start gap-2.5">
          {report.eligibleToFix
            ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            : <XCircle className="mt-0.5 size-5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />}
          <div className="min-w-0 flex-1">
            <h3 className={cn("text-[13px] font-semibold", report.eligibleToFix ? "text-emerald-800 dark:text-emerald-300" : "text-red-800 dark:text-red-300")}>
              {report.eligibleToFix ? "通过固定门槛" : "尚未通过固定门槛"}
            </h3>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
              {report.fullRegression ? "本次为完整回归" : "本次为受影响用例回归"} · 报告 {reportTime}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <ChainBadge tone={report.eligibleToFix ? "success" : "danger"}>
              {report.eligibleToFix ? <CheckCircle2 className="mr-1 size-3" aria-hidden="true" /> : <XCircle className="mr-1 size-3" aria-hidden="true" />}
              {report.eligibleToFix ? "可进入固定" : "需要修复"}
            </ChainBadge>
            {!report.eligibleToFix && (
              <button type="button" onClick={onRepair} disabled={repairing} className="inline-flex h-8 items-center gap-1.5 rounded-md bg-brand px-2.5 text-[10.5px] font-medium text-brand-foreground hover:bg-brand/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">
                {repairing ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <FlaskConical aria-hidden="true" className="size-3.5" />}
                {repairing ? "修复并回归中…" : "让架构师修复并完整回归"}
              </button>
            )}
          </div>
        </div>
      </section>

      <section aria-labelledby="gate-results-title">
        <div className="mb-2 flex items-center justify-between">
          <h3 id="gate-results-title" className="text-[12.5px] font-semibold">四层门槛</h3>
          <span className="text-[10.5px] text-muted-foreground">期望：四层全部通过</span>
        </div>
        <div className="grid gap-2 md:grid-cols-2">
          {(Object.keys(GATE_LABELS) as GateKey[]).map((key) => (
            <GateCard
              key={key}
              title={GATE_LABELS[key].title}
              description={GATE_LABELS[key].description}
              gate={report.gates[key]}
              onLocateNode={onLocateNode}
            />
          ))}
        </div>
      </section>

      <section className="overflow-hidden rounded-lg border border-border" aria-labelledby="threshold-results-title">
        <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
          <ListChecks className="size-3.5 text-violet-600" aria-hidden="true" />
          <h3 id="threshold-results-title" className="text-[12.5px] font-semibold">期望阈值与实际值</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-left text-[11px]">
            <thead className="bg-muted/20 text-[10.5px] text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">验收项</th>
                <th className="px-3 py-2 font-medium">期望阈值</th>
                <th className="px-3 py-2 font-medium">实际值</th>
                <th className="px-3 py-2 font-medium">结果</th>
              </tr>
            </thead>
            <tbody>
              <ThresholdRow
                label="质量评分"
                expected={`≥ ${draft.definition.acceptance.minQualityScore}`}
                actual={averageScore === null ? "未提供评分（不阻断）" : averageScore.toFixed(2)}
                passed={averageScore === null || averageScore >= draft.definition.acceptance.minQualityScore}
              />
              <ThresholdRow
                label="用例通过率"
                expected="每个用例达到各自最低通过率"
                actual={percent(report.passRate)}
                passed={report.cases.every((item) => item.passRate >= item.minPassRate)}
              />
              <ThresholdRow
                label="平均成本"
                expected={draft.definition.acceptance.maxCostUsd === undefined ? "未设置上限" : `≤ ${formatCost(draft.definition.acceptance.maxCostUsd)}`}
                actual={formatCost(report.averageCostUsd)}
                passed={draft.definition.acceptance.maxCostUsd === undefined || report.averageCostUsd <= draft.definition.acceptance.maxCostUsd}
              />
              <ThresholdRow
                label="最差耗时"
                expected={draft.definition.acceptance.maxDurationMs === undefined ? "未设置上限" : `≤ ${formatDuration(draft.definition.acceptance.maxDurationMs)}`}
                actual={formatDuration(report.worstDurationMs)}
                passed={draft.definition.acceptance.maxDurationMs === undefined || report.worstDurationMs <= draft.definition.acceptance.maxDurationMs}
              />
              <ThresholdRow
                label="人工抽检"
                expected={draft.definition.acceptance.requireHumanReview ? "全部需要人工批准" : "未要求人工抽检"}
                actual={humanCases.length > 0 ? `${approvedCases.length} / ${humanCases.length} 已批准` : draft.definition.acceptance.requireHumanReview ? "无可用抽检记录" : "不适用"}
                passed={humanCases.length > 0 ? approvedCases.length === humanCases.length : !draft.definition.acceptance.requireHumanReview}
              />
            </tbody>
          </table>
        </div>
      </section>

      {!!report.affectedNodeIds.length && (
        <section className="rounded-lg border border-violet-500/25 bg-violet-500/5 px-3 py-2.5" aria-labelledby="affected-nodes-title">
          <h3 id="affected-nodes-title" className="flex items-center gap-1.5 text-[11.5px] font-medium text-violet-800 dark:text-violet-200">
            <GitCompareArrows className="size-3.5" aria-hidden="true" />
            受影响节点
          </h3>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {report.affectedNodeIds.map((nodeId) => {
              const node = draft.definition.nodes.find((item) => item.id === nodeId);
              return (
                <button
                  key={nodeId}
                  type="button"
                  onClick={() => onLocateNode(nodeId)}
                  className="inline-flex items-center gap-1 rounded border border-violet-500/30 bg-background px-2 py-1 text-[10.5px] text-violet-800 hover:bg-violet-500/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 dark:text-violet-200"
                >
                  {node && <ChainNodeIcon type={node.type} className="size-3" />}
                  {node?.name ?? nodeId}
                  <ChevronRight className="size-3" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </section>
      )}

      {report.permissionRisks.length > 0 && (
        <section className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2.5" aria-labelledby="permission-risks-title">
          <h3 id="permission-risks-title" className="flex items-center gap-1.5 text-[11.5px] font-semibold text-amber-800 dark:text-amber-200">
            <ShieldAlert className="size-3.5" aria-hidden="true" />
            权限与脚本风险
          </h3>
          <ul className="mt-1.5 space-y-1 text-[11px] leading-relaxed text-amber-900/90 dark:text-amber-200/90">
            {report.permissionRisks.map((risk, index) => <li key={`${risk}-${index}`} className="flex gap-1.5"><span aria-hidden="true">•</span><span>{risk}</span></li>)}
          </ul>
        </section>
      )}

      <section aria-labelledby="case-results-title">
        <div className="mb-2 flex items-center justify-between">
          <h3 id="case-results-title" className="text-[12.5px] font-semibold">标准用例与重复运行</h3>
          <span className="text-[10.5px] text-muted-foreground">{report.cases.length} 个用例</span>
        </div>
        {report.cases.length === 0 ? (
          <ChainEmptyState icon={ListChecks} title="没有标准用例证据" description="至少配置一组标准输入，并运行真实执行器后才能进入固定阶段。" />
        ) : (
          <div className="space-y-3">
            {report.cases.map((caseReport) => (
              <CaseReportCard
                key={caseReport.testCaseId}
                caseReport={caseReport}
                testCase={caseById.get(caseReport.testCaseId)}
                onLocateNode={onLocateNode}
                onOpenRun={onOpenRun}
              />
            ))}
          </div>
        )}
      </section>
    </>
  );
}

function GateCard({
  title,
  description,
  gate,
  onLocateNode,
}: {
  title: string;
  description: string;
  gate: ChainTestReport["gates"][GateKey];
  onLocateNode: (nodeId: string) => void;
}) {
  return (
    <article className={cn("rounded-lg border p-3", gate.passed ? "border-emerald-600/30 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5")}>
      <div className="flex items-start gap-2">
        <ChainStatusIcon status={gate.passed ? "succeeded" : "failed"} className="mt-0.5 size-4" />
        <div className="min-w-0 flex-1">
          <h4 className={cn("text-[12px] font-semibold", gate.passed ? "text-emerald-800 dark:text-emerald-300" : "text-red-800 dark:text-red-300")}>
            {title} · {gate.passed ? "通过" : "未通过"}
          </h4>
          <p className="mt-0.5 text-[10.5px] leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>
      <IssueList issues={gate.issues} onLocateNode={onLocateNode} />
    </article>
  );
}

function ThresholdRow({ label, expected, actual, passed }: { label: string; expected: string; actual: string; passed: boolean }) {
  return (
    <tr className="border-t border-border">
      <td className="px-3 py-2 font-medium">{label}</td>
      <td className="px-3 py-2 text-muted-foreground">{expected}</td>
      <td className="px-3 py-2 font-mono text-[10.5px]">{actual}</td>
      <td className="px-3 py-2">
        <span className={cn("inline-flex items-center gap-1 text-[10.5px] font-medium", passed ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300")}>
          {passed ? <CheckCircle2 className="size-3" aria-hidden="true" /> : <XCircle className="size-3" aria-hidden="true" />}
          {passed ? "通过" : "未通过"}
        </span>
      </td>
    </tr>
  );
}

function IssueList({ issues, onLocateNode }: { issues: ChainValidationIssue[]; onLocateNode: (nodeId: string) => void }) {
  if (issues.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1.5">
      {issues.map((issue, index) => (
        <li key={`${issue.code}-${issue.nodeId ?? "global"}-${index}`} className="rounded border border-border bg-background px-2 py-1.5 text-[10.5px] leading-relaxed">
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 size-3 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
            <span className="min-w-0 flex-1">{issue.message}</span>
          </div>
          <div className="mt-1 flex items-center gap-2 pl-4">
            <code className="text-[9.5px] text-muted-foreground">{issue.code}</code>
            {issue.nodeId && (
              <button type="button" onClick={() => onLocateNode(issue.nodeId!)} className="inline-flex items-center gap-0.5 text-[10px] font-medium text-brand hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
                定位节点 <ArrowRight className="size-2.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function CaseReportCard({
  caseReport,
  testCase,
  onLocateNode,
  onOpenRun,
}: {
  caseReport: ChainTestCaseReport;
  testCase?: ChainTestCase;
  onLocateNode: (nodeId: string) => void;
  onOpenRun: (runId: string) => void;
}) {
  const passedRuns = caseReport.runs.filter((run) => run.passed).length;
  return (
    <article className={cn("overflow-hidden rounded-lg border", caseReport.passed ? "border-emerald-600/30" : "border-red-500/30")}>
      <div className="flex flex-wrap items-start gap-2 px-3 py-2.5">
        <ChainStatusIcon status={caseReport.passed ? "succeeded" : "failed"} className="mt-0.5 size-4" />
        <div className="min-w-0 flex-1">
          <h4 className="truncate text-[12px] font-semibold">{caseReport.name}</h4>
          <p className="mt-0.5 font-mono text-[9.5px] text-muted-foreground">{caseReport.testCaseId}</p>
        </div>
        <ChainBadge tone={caseReport.passed ? "success" : "danger"}>
          {caseReport.passed ? "通过" : "未通过"}
        </ChainBadge>
        {caseReport.requiresHumanReview && (
          <ChainBadge tone={caseReport.humanApproved ? "success" : "warning"}>
            <UserCheck className="mr-1 size-3" aria-hidden="true" />
            {caseReport.humanApproved ? "人工已批准" : "待人工抽检"}
          </ChainBadge>
        )}
      </div>

      <div className="grid grid-cols-2 gap-px border-y border-border bg-border sm:grid-cols-4">
        <Metric label="通过率" value={percent(caseReport.passRate)} detail={`期望 ≥ ${percent(caseReport.minPassRate)}`} />
        <Metric label="重复运行" value={`${passedRuns} / ${caseReport.repeatRuns}`} detail="通过次数 / 总次数" />
        <Metric label="平均成本" value={formatCost(caseReport.averageCostUsd)} detail="每次运行均值" />
        <Metric label="最差耗时" value={formatDuration(caseReport.worstDurationMs)} detail="单次最慢" />
      </div>

      <div className="space-y-2 p-3">
        {testCase && (
          <details className="rounded border border-border bg-muted/20">
            <summary className="cursor-pointer px-2 py-1.5 text-[10.5px] font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">用例输入与期望</summary>
            <div className="grid gap-3 border-t border-border p-2 md:grid-cols-2">
              <JsonBlock title="输入" value={testCase.input} />
              <JsonBlock title="期望产物" value={testCase.expected} />
            </div>
          </details>
        )}

        {caseReport.runs.length > 0 && (
          <div className="overflow-x-auto rounded border border-border">
            <table className="w-full min-w-[520px] border-collapse text-left text-[10.5px]">
              <thead className="bg-muted/40 text-[10px] text-muted-foreground">
                <tr>
                  <th className="px-2 py-1.5 font-medium">运行</th>
                  <th className="px-2 py-1.5 font-medium">结果</th>
                  <th className="px-2 py-1.5 font-medium">评分</th>
                  <th className="px-2 py-1.5 font-medium">成本</th>
                  <th className="px-2 py-1.5 font-medium">耗时</th>
                  <th className="px-2 py-1.5 font-medium">证据</th>
                </tr>
              </thead>
              <tbody>
                {caseReport.runs.map((run, index) => (
                  <tr key={run.runId} className="border-t border-border">
                    <td className="px-2 py-1.5 font-mono text-[9.5px]">#{index + 1}</td>
                    <td className="px-2 py-1.5">
                      <span className={cn("inline-flex items-center gap-1", run.passed ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300")}>
                        {run.passed ? <CheckCircle2 className="size-3" aria-hidden="true" /> : <XCircle className="size-3" aria-hidden="true" />}
                        {run.passed ? "通过" : "失败"}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 font-mono">{run.score === undefined ? "—" : run.score.toFixed(2)}</td>
                    <td className="px-2 py-1.5 font-mono">{formatCost(run.costUsd)}</td>
                    <td className="px-2 py-1.5">{formatDuration(run.durationMs)}</td>
                    <td className="px-2 py-1.5">
                      <button type="button" onClick={() => onOpenRun(run.runId)} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-brand hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand" aria-label={`打开第 ${index + 1} 次运行 ${run.runId}`}>
                        查看运行 <ExternalLink className="size-2.5" aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {caseReport.runs.map((run) => run.output !== undefined && (
          <details key={`output-${run.runId}`} className="rounded border border-border">
            <summary className="cursor-pointer px-2 py-1.5 text-[10.5px] text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">运行 {run.runId} 的输出</summary>
            <pre className="max-h-52 overflow-auto border-t border-border bg-muted/20 p-2 text-[10px] leading-relaxed">{jsonText(run.output)}</pre>
          </details>
        ))}

        <IssueList issues={caseReport.issues} onLocateNode={onLocateNode} />
        {caseReport.runs.flatMap((run) => run.issues).length > 0 && (
          <div className="space-y-1.5">
            {caseReport.runs.map((run) => run.issues.length > 0 && (
              <div key={`issues-${run.runId}`}>
                <p className="mb-1 text-[10px] text-muted-foreground">运行 {run.runId} 的问题</p>
                <IssueList issues={run.issues} onLocateNode={onLocateNode} />
              </div>
            ))}
          </div>
        )}

        {caseReport.requiresHumanReview && !caseReport.humanApproved && (
          <HumanReviewActions caseReport={caseReport} />
        )}
      </div>
    </article>
  );
}

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="bg-background px-2.5 py-2">
      <p className="text-[9.5px] text-muted-foreground">{label}</p>
      <p className="mt-0.5 font-mono text-[11px] font-medium">{value}</p>
      <p className="mt-0.5 text-[9px] text-muted-foreground">{detail}</p>
    </div>
  );
}

function JsonBlock({ title, value }: { title: string; value: unknown }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-[10px] font-medium text-muted-foreground">{title}</p>
      <pre className="max-h-48 overflow-auto rounded border border-border bg-background p-2 text-[10px] leading-relaxed">{jsonText(value)}</pre>
    </div>
  );
}

function HumanReviewActions({ caseReport }: { caseReport: ChainTestCaseReport }) {
  const draftId = useChains((state) => state.selectedDraftId);
  const reviewTest = useChains((state) => state.reviewTest);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const review = async (approved: boolean) => {
    if (!draftId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await reviewTest(draftId, caseReport.testCaseId, approved);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="rounded border border-violet-500/30 bg-violet-500/5 p-2.5" aria-labelledby={`human-review-${caseReport.testCaseId}`}>
      <h5 id={`human-review-${caseReport.testCaseId}`} className="flex items-center gap-1.5 text-[11px] font-semibold text-violet-800 dark:text-violet-200">
        <UserCheck className="size-3.5" aria-hidden="true" />
        人工抽检
      </h5>
      <p className="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">
        主观结果需要独立人工判断。批准或拒绝后会重新运行完整验收，并把决定写入报告。
      </p>
      <div className="mt-2 flex gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void review(true)}
          className="inline-flex items-center gap-1 rounded-md bg-emerald-700 px-2.5 py-1.5 text-[10.5px] font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 disabled:opacity-45"
        >
          {busy ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="size-3" aria-hidden="true" />}
          批准抽检
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void review(false)}
          className="inline-flex items-center gap-1 rounded-md border border-red-500/40 px-2.5 py-1.5 text-[10.5px] font-medium text-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500 disabled:opacity-45 dark:text-red-300"
        >
          <XCircle className="size-3" aria-hidden="true" />
          拒绝抽检
        </button>
      </div>
      {error && <p role="alert" className="mt-2 rounded border border-red-500/30 bg-red-500/5 px-2 py-1.5 text-[10.5px] text-red-700 dark:text-red-300">{error}</p>}
    </section>
  );
}

function TestInputDrawer({
  draft,
  tests,
  selectedCaseIds,
  onSelectedCaseIdsChange,
  inputJson,
  onInputJsonChange,
  inputError,
  fullRegression,
  running,
  onClose,
  onRun,
}: {
  draft: ChainDraft;
  tests: ChainTestCase[];
  selectedCaseIds: string[];
  onSelectedCaseIdsChange: (ids: string[]) => void;
  inputJson: string;
  onInputJsonChange: (value: string) => void;
  inputError: string | null;
  fullRegression: boolean;
  running: boolean;
  onClose: () => void;
  onRun: () => void;
}) {
  const toggleTest = (testId: string) => {
    onSelectedCaseIdsChange(selectedCaseIds.includes(testId)
      ? selectedCaseIds.filter((id) => id !== testId)
      : [...selectedCaseIds, testId]);
  };

  return (
    <ChainDialog
      title="配置测试输入"
      description="入口 Schema 用于说明契约；测试输入会原样交给真实运行器。"
      onClose={onClose}
      className="max-w-3xl"
    >
      <div className="space-y-4">
        <MockNotice compact />
        <div className="grid gap-4 md:grid-cols-[0.9fr_1.1fr]">
          <div className="space-y-3">
            <section>
              <h3 className="mb-1.5 text-[11.5px] font-semibold">入口 Schema</h3>
              <pre className="max-h-52 overflow-auto rounded-md border border-border bg-muted/30 p-2.5 text-[10px] leading-relaxed">{jsonText(draft.definition.inputSchema)}</pre>
            </section>
            <section>
              <div className="mb-1.5 flex items-center justify-between">
                <h3 className="text-[11.5px] font-semibold">标准用例与示例</h3>
                <span className="text-[10px] text-muted-foreground">已选 {selectedCaseIds.length} / {tests.length}</span>
              </div>
              {tests.length === 0 ? (
                <p className="rounded-md border border-dashed border-border px-2.5 py-3 text-[10.5px] leading-relaxed text-muted-foreground">尚未配置标准用例。仍可试跑入口输入，但无法满足标准用例验收门槛。</p>
              ) : (
                <div className="space-y-1.5">
                  {tests.map((test) => (
                    <div key={test.id} className="rounded-md border border-border p-2">
                      <label className="flex cursor-pointer items-start gap-2">
                        <input type="checkbox" checked={selectedCaseIds.includes(test.id)} onChange={() => toggleTest(test.id)} className="mt-0.5 size-3.5 accent-violet-600" />
                        <span className="min-w-0 flex-1 text-[10.5px] font-medium leading-relaxed">{test.name}</span>
                        {test.requiresHumanReview && <ChainBadge tone="warning">需人工</ChainBadge>}
                      </label>
                      <button
                        type="button"
                        onClick={() => onInputJsonChange(JSON.stringify(test.input, null, 2))}
                        className="ml-5 mt-1 inline-flex items-center gap-1 text-[10px] text-violet-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 dark:text-violet-300"
                      >
                        使用此示例 <ArrowRight className="size-2.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="flex min-h-0 flex-col">
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="test-input-json" className="text-[11.5px] font-semibold">测试输入 JSON</label>
              <button
                type="button"
                onClick={() => {
                  try {
                    onInputJsonChange(JSON.stringify(JSON.parse(inputJson), null, 2));
                  } catch {
                    onInputJsonChange(inputJson);
                  }
                }}
                className="text-[10px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              >
                格式化
              </button>
            </div>
            <textarea
              id="test-input-json"
              data-autofocus
              value={inputJson}
              onChange={(event) => onInputJsonChange(event.target.value)}
              spellCheck={false}
              disabled={running}
              className="min-h-72 flex-1 resize-y rounded-md border border-border bg-terminal p-3 font-mono text-[11px] leading-relaxed text-terminal-foreground outline-none focus:border-violet-500 disabled:opacity-60"
              aria-describedby={inputError ? "test-input-error" : undefined}
              aria-invalid={!!inputError}
            />
            <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">仅接受 JSON 对象。示例只帮助填写，不会替代真实执行。</p>
          </section>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <p className="text-[10.5px] text-muted-foreground">
            本次将执行{fullRegression ? "完整回归" : "受影响用例回归"} · {selectedCaseIds.length} 个标准用例
          </p>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} disabled={running} className="rounded-md border border-border px-3 py-1.5 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-45">取消</button>
            <button
              type="button"
              onClick={onRun}
              disabled={running || (tests.length > 0 && selectedCaseIds.length === 0)}
              className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-violet-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 disabled:opacity-45"
            >
              {running ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
              {running ? "等待测试结果" : "开始真实测试"}
            </button>
          </div>
        </div>
        {inputError && <p id="test-input-error" className="rounded border border-red-500/25 bg-red-500/5 px-2.5 py-2 text-[10.5px] text-red-700 dark:text-red-300" role="alert">{inputError}</p>}
      </div>
    </ChainDialog>
  );
}
