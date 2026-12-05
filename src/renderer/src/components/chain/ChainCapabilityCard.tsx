import { useEffect, useId, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Clock3,
  Coins,
  FileInput,
  FileOutput,
  FlaskConical,
  GitBranch,
  History,
  LoaderCircle,
  Play,
  RefreshCw,
  Sparkles,
  Target,
  UserRoundCheck,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import {
  CHAIN_NODE_LABELS,
  CHAIN_STATUS_LABELS,
  type ChainNodeType,
  type ChainRun,
  type ChainTestCase,
  type ChainVersion,
} from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import {
  ChainBadge,
  ChainEmptyState,
  ChainNodeIcon,
  ChainStatusIcon,
  formatCost,
  formatDuration,
} from "./chain-ui";
import { VersionPanel } from "./VersionPanel";

const buttonClass = "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-45";
const ghostButtonClass = cn(buttonClass, "border border-border bg-background text-foreground hover:bg-accent");
const primaryButtonClass = cn(buttonClass, "bg-brand text-brand-foreground hover:bg-brand/90");
const fieldClass = "w-full rounded-md border border-border bg-background px-3 py-2 text-[12.5px] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

type InputField = {
  name: string;
  label: string;
  type: "text" | "textarea" | "number" | "boolean" | "select" | "json";
  required: boolean;
  description?: string;
  defaultValue?: unknown;
  options?: Array<{ label: string; value: string }>;
};

type FieldValue = string | boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function schemaFields(schema: Record<string, unknown>): InputField[] {
  const properties = schema.properties;
  const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [];
  if (!isRecord(properties)) return [];
  return Object.entries(properties).map(([name, raw]) => {
    const definition = isRecord(raw) ? raw : {};
    const declared = typeof definition.type === "string" ? definition.type : "";
    const type: InputField["type"] = Array.isArray(definition.enum)
      ? "select"
      : declared === "number" || declared === "integer"
        ? "number"
        : declared === "boolean"
          ? "boolean"
          : declared === "array" || declared === "object"
            ? "json"
            : declared === "textarea" || definition.format === "textarea"
              ? "textarea"
              : "text";
    return {
      name,
      label: typeof definition.title === "string" ? definition.title : name,
      type,
      required: required.includes(name),
      description: typeof definition.description === "string" ? definition.description : undefined,
      defaultValue: definition.default,
      options: Array.isArray(definition.enum) ? definition.enum.map((value) => ({ label: String(value), value: String(value) })) : undefined,
    };
  });
}

function primaryFieldName(version: ChainVersion): string {
  const preferred = ["requirement", "request", "prompt", "input", "text", "topic"];
  const names = schemaFields(version.definition.inputSchema).map((field) => field.name);
  return preferred.find((name) => names.includes(name)) ?? names[0] ?? "requirement";
}

function printable(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function fieldValue(value: unknown): FieldValue {
  if (typeof value === "boolean") return value;
  if (value == null) return "";
  return typeof value === "object" ? printable(value) : String(value);
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function runDuration(run: ChainRun): number {
  if (run.finishedAt) {
    const duration = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
    if (Number.isFinite(duration) && duration >= 0) return duration;
  }
  return run.usage.durationMs;
}

function RunSummary({ run, onOpen }: { run: ChainRun; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} aria-label={`打开最近一次运行：${CHAIN_STATUS_LABELS[run.status]}`} className="flex w-full items-center gap-3 rounded-md border border-border px-3 py-2.5 text-left hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
      <ChainStatusIcon status={run.status} />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2 text-[11.5px]"><span className="font-medium">{CHAIN_STATUS_LABELS[run.status]}</span><span className="text-muted-foreground">{formatDateTime(run.startedAt)}</span></span>
        <span className="mt-0.5 block text-[10.5px] text-muted-foreground">耗时 {formatDuration(runDuration(run))} · 成本 {formatCost(run.usage.costUsd)}</span>
      </span>
      <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
}

export function ChainCapabilityCard({
  chainId,
  versionId,
  onBack,
}: {
  chainId: string;
  versionId?: string;
  onBack?: () => void;
}) {
  const fieldPrefix = useId().replace(/:/g, "");
  const asset = useChains((state) => state.library.assets.find((item) => item.id === chainId));
  const versions = useChains((state) => state.library.versions);
  const runs = useChains((state) => state.library.runs);
  const loading = useChains((state) => state.loading);
  const error = useChains((state) => state.error);
  const loadLibrary = useChains((state) => state.loadLibrary);
  const startRun = useChains((state) => state.startRun);
  const createDraftFromVersion = useChains((state) => state.createDraftFromVersion);
  const openRun = useChains((state) => state.openRun);
  const showLibrary = useChains((state) => state.showLibrary);
  const chainVersions = useMemo(
    () => versions.filter((version) => version.chainId === chainId).sort((a, b) => b.versionNo - a.versionNo),
    [chainId, versions],
  );
  const version = chainVersions.find((item) => item.id === versionId)
    ?? chainVersions.find((item) => item.id === asset?.defaultVersionId)
    ?? chainVersions[0];
  const chainRuns = useMemo(
    () => runs.filter((run) => run.chainId === chainId && run.mode === "use").sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()),
    [chainId, runs],
  );
  const [prompt, setPrompt] = useState("");
  const [parameters, setParameters] = useState<Record<string, FieldValue>>({});
  const [running, setRunning] = useState(false);
  const [creatingDraft, setCreatingDraft] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [versionPanelOpen, setVersionPanelOpen] = useState(false);

  const inputFields = useMemo(() => version ? schemaFields(version.definition.inputSchema) : [], [version]);
  const outputFields = useMemo(() => version ? schemaFields(version.definition.outputSchema) : [], [version]);
  const primaryName = version ? primaryFieldName(version) : "requirement";
  const optionalFields = inputFields.filter((field) => field.name !== primaryName);

  useEffect(() => {
    setPrompt("");
    setParameters({});
    setActionError(null);
    setVersionPanelOpen(false);
  }, [version?.id]);

  const recentUseRuns = chainRuns.slice(0, 20);
  const judgedRuns = recentUseRuns.filter((run) => run.status === "succeeded" || run.status === "failed");
  const successfulRuns = judgedRuns.filter((run) => run.status === "succeeded").length;
  const successRate = judgedRuns.length ? Math.round(successfulRuns / judgedRuns.length * 100) : null;
  const latestRun = chainRuns[0];
  const estimateRuns = chainRuns.filter((run) => run.finishedAt && run.usage.durationMs >= 0).slice(0, 10);
  const averageDuration = estimateRuns.length
    ? estimateRuns.reduce((total, run) => total + runDuration(run), 0) / estimateRuns.length
    : null;
  const averageCost = estimateRuns.length
    ? estimateRuns.reduce((total, run) => total + run.usage.costUsd, 0) / estimateRuns.length
    : null;
  const humanSteps = version?.definition.nodes.filter((node) => node.type === "human").length ?? 0;
  const inputSteps = version?.definition.nodes.filter((node) => node.type === "input").length ?? 0;
  const nodeTypes = version
    ? (Object.keys(CHAIN_NODE_LABELS) as ChainNodeType[]).filter((type) => version.definition.nodes.some((node) => node.type === type))
    : [];

  const fillExample = (test: ChainTestCase) => {
    const examplePrompt = test.input[primaryName] ?? test.input.requirement ?? test.input;
    setPrompt(typeof examplePrompt === "string" ? examplePrompt : printable(examplePrompt));
    const next: Record<string, FieldValue> = {};
    for (const field of optionalFields) next[field.name] = fieldValue(test.input[field.name]);
    setParameters(next);
    setActionError(null);
  };

  const submit = async () => {
    if (!version || !prompt.trim() || running || asset?.status === "archived") return;
    setRunning(true);
    setActionError(null);
    try {
      const missing = optionalFields.filter((field) => {
        const value = parameters[field.name] ?? fieldValue(field.defaultValue);
        return field.required && (value === "" || value === undefined);
      });
      if (missing.length > 0) {
        setActionError(`请填写必填参数：${missing.map((field) => field.label).join("、")}`);
        setRunning(false);
        return;
      }
      const input: Record<string, unknown> = {};
      for (const field of optionalFields) {
        const value = parameters[field.name] ?? fieldValue(field.defaultValue);
        if (value === undefined || value === "") continue;
        if (field.type === "number") {
          const number = Number(value);
          if (!Number.isFinite(number)) {
            setActionError(`参数“${field.label}”必须是数字`);
            setRunning(false);
            return;
          }
          input[field.name] = number;
        } else if (field.type === "json") {
          try {
            input[field.name] = JSON.parse(String(value));
          } catch {
            setActionError(`参数“${field.label}”必须是合法 JSON`);
            setRunning(false);
            return;
          }
        } else {
          input[field.name] = value;
        }
      }
      input[primaryName] = prompt.trim();
      await startRun(version.id, input);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      setRunning(false);
    }
  };

  const makeDraft = async () => {
    if (!version || creatingDraft || asset?.status === "archived") return;
    setCreatingDraft(true);
    setActionError(null);
    try {
      await createDraftFromVersion(version.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      setCreatingDraft(false);
    }
  };

  if (loading && !version) {
    return <div className="p-8" role="status" aria-label="正在加载链路"><LoaderCircle aria-hidden="true" className="size-5 animate-spin text-brand" /></div>;
  }

  if (!asset || !version) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-background p-6">
        <ChainEmptyState icon={GitBranch} title={error ? "链路加载失败" : "固定链路不可用"} description={error ?? "这条链路还没有可使用的固定版本，请返回链路库查看草稿。"} action={<div className="flex flex-wrap justify-center gap-2"><button type="button" onClick={onBack ?? showLibrary} aria-label="返回链路库" className={ghostButtonClass}><ArrowLeft aria-hidden="true" className="size-3.5" />返回链路库</button>{error && <button type="button" onClick={() => void loadLibrary()} aria-label="重新加载链路" className={ghostButtonClass}><RefreshCw aria-hidden="true" className="size-3.5" />重试</button>}</div>} />
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background text-foreground">
      <div className="mx-auto w-full max-w-6xl px-4 py-5 sm:px-6 lg:px-8">
        <button type="button" onClick={onBack ?? showLibrary} aria-label="返回链路库" className="mb-4 inline-flex items-center gap-1.5 rounded-md text-[11.5px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
          <ArrowLeft aria-hidden="true" className="size-3.5" />链路库
        </button>

        <header className="flex flex-col gap-4 border-b border-border pb-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-[20px] font-semibold tracking-tight">{asset.name}</h1>
              <ChainBadge tone="fixed"><CheckCircle2 aria-hidden="true" className="mr-1 size-3" />固定链路</ChainBadge>
              <ChainBadge tone="brand">v{version.versionNo}</ChainBadge>
              {asset.defaultVersionId === version.id && <ChainBadge tone="neutral">默认版本</ChainBadge>}
              {asset.status === "archived" && <ChainBadge tone="warning">已归档</ChainBadge>}
            </div>
            <p className="mt-2 max-w-3xl text-[12.5px] leading-relaxed text-muted-foreground">{version.definition.description || asset.description || "这条链路已通过验证，可以针对具体需求反复运行。"}</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button type="button" onClick={() => setVersionPanelOpen(true)} aria-label="查看版本历史" className={ghostButtonClass}><History aria-hidden="true" className="size-3.5" />版本历史</button>
            <button type="button" onClick={() => void makeDraft()} disabled={creatingDraft || asset.status === "archived"} aria-label="创建链路修改草稿" className={ghostButtonClass}>
              {creatingDraft ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <FlaskConical aria-hidden="true" className="size-3.5" />}{asset.status === "archived" ? "归档版本不可修改" : "创建修改草稿"}
            </button>
          </div>
        </header>

        <div className="mt-5 flex items-start gap-3 rounded-md border border-brand/40 bg-brand-soft/40 px-4 py-3" role="note">
          <Play aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-brand" />
          <div>
            <p className="text-[12.5px] font-medium">这是使用链路的地方</p>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">固定定义不可直接修改。输入本次需求即可运行；需要调整流程时，请创建修改草稿。</p>
          </div>
        </div>

        {(error || actionError) && (
          <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[12px] text-destructive" role="alert">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span>{actionError ?? error}</span>
          </div>
        )}
        {asset.status === "archived" && (
          <div className="mt-4 flex items-center gap-2 rounded-md border border-amber-600/40 bg-amber-600/5 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300" role="status">
            <AlertTriangle aria-hidden="true" className="size-3.5" />链路已归档，历史信息仍可查看，但不能发起新运行。
          </div>
        )}

        <div className="mt-5 grid gap-5 2xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0 space-y-5">
            <section aria-labelledby="run-estimate-heading">
              <h2 id="run-estimate-heading" className="mb-2 text-[12px] font-semibold">运行预期</h2>
              <div className="grid grid-cols-2 gap-2 2xl:grid-cols-4">
                <div className="rounded-md border border-border p-3"><Clock3 aria-hidden="true" className="size-4 text-muted-foreground" /><p className="mt-2 text-[10.5px] text-muted-foreground">预计耗时</p><p className="mt-0.5 text-[12px] font-medium">{averageDuration !== null ? formatDuration(averageDuration) : version.definition.acceptance.maxDurationMs ? `≤ ${formatDuration(version.definition.acceptance.maxDurationMs)}` : "运行后可知"}</p></div>
                <div className="rounded-md border border-border p-3"><Coins aria-hidden="true" className="size-4 text-muted-foreground" /><p className="mt-2 text-[10.5px] text-muted-foreground">预计成本</p><p className="mt-0.5 text-[12px] font-medium">{averageCost !== null ? formatCost(averageCost) : version.definition.acceptance.maxCostUsd != null ? `≤ ${formatCost(version.definition.acceptance.maxCostUsd)}` : "运行后可知"}</p></div>
                <div className="rounded-md border border-border p-3"><UserRoundCheck aria-hidden="true" className="size-4 text-muted-foreground" /><p className="mt-2 text-[10.5px] text-muted-foreground">人工步骤</p><p className="mt-0.5 text-[12px] font-medium">{humanSteps > 0 ? `${humanSteps} 步确认` : "无需人工"}{inputSteps > 0 ? ` · ${inputSteps} 次补充输入` : ""}</p></div>
                <div className="rounded-md border border-border p-3"><Target aria-hidden="true" className="size-4 text-muted-foreground" /><p className="mt-2 text-[10.5px] text-muted-foreground">最近成功率</p><p className="mt-0.5 text-[12px] font-medium">{successRate !== null ? `${successRate}%` : "暂无样本"}{judgedRuns.length > 0 && <span className="ml-1 text-[10px] font-normal text-muted-foreground">{successfulRuns}/{judgedRuns.length}</span>}</p></div>
              </div>
              {estimateRuns.length > 0 && <p className="mt-1.5 text-[10.5px] text-muted-foreground">耗时与成本按最近 {estimateRuns.length} 次已完成运行的平均值估算。</p>}
            </section>

            <section aria-labelledby="input-output-heading">
              <h2 id="input-output-heading" className="mb-2 text-[12px] font-semibold">输入与产出</h2>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-md border border-border p-4">
                  <h3 className="flex items-center gap-1.5 text-[11.5px] font-medium"><FileInput aria-hidden="true" className="size-3.5 text-muted-foreground" />需要输入</h3>
                  {inputFields.length ? (
                    <ul className="mt-2 space-y-1.5">
                      {inputFields.map((field) => (
                        <li key={field.name} className="flex items-start gap-2 text-[11.5px]">
                          <span className="min-w-0 flex-1">
                            <span className="font-mono">{field.name}</span>
                            {field.required && <span className="ml-1 text-destructive" aria-label="必填">*</span>}
                            {field.description && <span className="mt-0.5 block text-[10.5px] text-muted-foreground">{field.description}</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="mt-2 text-[11.5px] text-muted-foreground">自然语言需求</p>}
                </div>
                <div className="rounded-md border border-border p-4">
                  <h3 className="flex items-center gap-1.5 text-[11.5px] font-medium"><FileOutput aria-hidden="true" className="size-3.5 text-muted-foreground" />最终产出</h3>
                  {outputFields.length ? <ul className="mt-2 space-y-1.5">{outputFields.map((field) => <li key={field.name} className="text-[11.5px]"><span className="font-mono">{field.name}</span>{field.description && <span className="mt-0.5 block text-[10.5px] text-muted-foreground">{field.description}</span>}</li>)}</ul> : <p className="mt-2 text-[11.5px] text-muted-foreground">运行完成后在产物页查看结构化结果。</p>}
                </div>
              </div>
            </section>

            <section aria-labelledby="examples-heading">
              <h2 id="examples-heading" className="mb-2 text-[12px] font-semibold">示例</h2>
              {version.definition.tests.length ? (
                <div className="space-y-2">
                  {version.definition.tests.slice(0, 2).map((test) => (
                    <article key={test.id} className="rounded-md border border-border p-3">
                      <div className="flex items-center justify-between gap-2"><h3 className="truncate text-[11.5px] font-medium">{test.name}</h3><button type="button" onClick={() => fillExample(test)} aria-label={`填入示例：${test.name}`} className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-brand hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">填入示例</button></div>
                      <div className="mt-2 grid gap-2 md:grid-cols-2">
                        <div><p className="text-[10px] text-muted-foreground">示例输入</p><pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-[10.5px]">{printable(test.input)}</pre></div>
                        <div><p className="text-[10px] text-muted-foreground">示例成品</p><pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-[10.5px]">{test.expected === undefined ? "未提供固定成品，以质量规则验收。" : printable(test.expected)}</pre></div>
                      </div>
                    </article>
                  ))}
                </div>
              ) : <p className="rounded-md border border-dashed border-border px-3 py-4 text-[11.5px] text-muted-foreground">暂无示例，创建试跑测试后会显示在这里。</p>}
            </section>

            <section aria-labelledby="node-summary-heading">
              <h2 id="node-summary-heading" className="mb-2 text-[12px] font-semibold">节点流程摘要</h2>
              <div className="rounded-md border border-border p-4">
                {nodeTypes.length ? <ol className="flex flex-wrap items-center gap-2">{nodeTypes.map((type, index) => <li key={type} className="flex items-center gap-2"><span className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-muted/30 px-2 py-1 text-[11px]"><ChainNodeIcon type={type} />{CHAIN_NODE_LABELS[type]} × {version.definition.nodes.filter((node) => node.type === type).length}</span>{index < nodeTypes.length - 1 && <ArrowRight aria-hidden="true" className="size-3 text-muted-foreground" />}</li>)}</ol> : <p className="text-[11.5px] text-muted-foreground">暂无节点。</p>}
                <p className="mt-2 text-[10.5px] text-muted-foreground">{version.definition.nodes.length} 个节点 · {version.definition.edges.length} 条连接 · 最多 {version.definition.maxParallel} 个节点并行</p>
              </div>
            </section>

            <section aria-labelledby="recent-run-heading">
              <h2 id="recent-run-heading" className="mb-2 text-[12px] font-semibold">最近运行</h2>
              {latestRun ? <RunSummary run={latestRun} onOpen={() => void openRun(latestRun.id)} /> : <p className="rounded-md border border-dashed border-border px-3 py-4 text-[11.5px] text-muted-foreground">还没有使用记录。</p>}
            </section>
          </div>

          <aside className="2xl:sticky 2xl:top-5 2xl:self-start" aria-labelledby="start-run-heading">
            <div className="rounded-lg border border-border bg-background p-4">
              <div className="flex items-center gap-2"><Sparkles aria-hidden="true" className="size-4 text-brand" /><h2 id="start-run-heading" className="text-[13px] font-semibold">输入本次需求</h2></div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">运行将固定使用 v{version.versionNo}，不会修改链路定义。</p>
              <label htmlFor={`${fieldPrefix}-prompt`} className="mt-4 block text-[11.5px] font-medium">具体需求<span className="ml-1 text-destructive" aria-hidden="true">*</span></label>
              <textarea
                id={`${fieldPrefix}-prompt`}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                rows={7}
                disabled={running || asset.status === "archived"}
                placeholder="描述这次要完成的任务、目标受众和特殊要求…"
                className={cn(fieldClass, "mt-1.5 resize-y")}
              />
              {optionalFields.length > 0 && (
                <fieldset className="mt-4 border-t border-border pt-3">
                  <legend className="px-1 text-[11.5px] font-medium">可选参数</legend>
                  <div className="space-y-3">
                    {optionalFields.map((field, index) => {
                      const id = `${fieldPrefix}-${index}`;
                      const value = parameters[field.name] ?? fieldValue(field.defaultValue);
                      return (
                        <label key={field.name} htmlFor={id} className="block text-[11px] text-muted-foreground">
                          <span className="font-mono text-foreground">{field.label}</span>
                          {field.required && <span className="ml-1 text-destructive" aria-label="必填">*</span>}
                          {field.type === "boolean" ? (
                            <span className="mt-1.5 flex items-center gap-2"><input id={id} type="checkbox" checked={Boolean(value)} onChange={(event) => setParameters((previous) => ({ ...previous, [field.name]: event.target.checked }))} className="size-3.5 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand" />{field.description || "启用"}</span>
                          ) : field.type === "select" ? (
                            <select id={id} value={String(value)} onChange={(event) => setParameters((previous) => ({ ...previous, [field.name]: event.target.value }))} className={cn(fieldClass, "mt-1.5 py-1.5")}><option value="">请选择</option>{(field.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
                          ) : field.type === "textarea" ? (
                            <textarea id={id} value={String(value)} onChange={(event) => setParameters((previous) => ({ ...previous, [field.name]: event.target.value }))} rows={3} className={cn(fieldClass, "mt-1.5 resize-y")} />
                          ) : field.type === "json" ? (
                            <textarea id={id} value={String(value)} onChange={(event) => setParameters((previous) => ({ ...previous, [field.name]: event.target.value }))} rows={4} spellCheck={false} placeholder="JSON，例如 [] 或 {}" className={cn(fieldClass, "mt-1.5 resize-y font-mono text-[11px]")} />
                          ) : (
                            <input id={id} type={field.type === "number" ? "number" : "text"} value={String(value)} onChange={(event) => setParameters((previous) => ({ ...previous, [field.name]: event.target.value }))} className={cn(fieldClass, "mt-1.5 py-1.5")} />
                          )}
                          {field.description && field.type !== "boolean" && <span className="mt-1 block text-[10px]">{field.description}</span>}
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              )}
              <button type="button" onClick={() => void submit()} disabled={!prompt.trim() || running || asset.status === "archived"} aria-label="开始运行这条链路" className={cn(primaryButtonClass, "mt-4 w-full")}>
                {running ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Play aria-hidden="true" className="size-3.5" />}{running ? "正在创建运行…" : "开始运行"}
              </button>
              <p className="mt-2 text-center text-[10px] text-muted-foreground">启动后可观察节点流转，需要输入或人工确认时会暂停。</p>
            </div>
          </aside>
        </div>
      </div>
      {versionPanelOpen && <VersionPanel chainId={chainId} onClose={() => setVersionPanelOpen(false)} />}
    </div>
  );
}
