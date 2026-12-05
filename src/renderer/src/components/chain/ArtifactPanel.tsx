import { useId, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Braces,
  Check,
  CheckCircle2,
  CircleDashed,
  Coins,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileText,
  FolderOpen,
  GitBranch,
  Link2,
  LoaderCircle,
  MessageSquareWarning,
  MinusCircle,
  PackageOpen,
  RotateCcw,
  Timer,
  Unplug,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import type { ChainArtifact, ChainRun } from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { ChainBadge, ChainDialog, ChainEmptyState, formatCost, formatDuration } from "./chain-ui";
import { nodeRunsOf, retryCountOf, runDurationMs, stringifyValue } from "./NodeRunCard";

type ArtifactKind = ChainArtifact["type"];
type RuntimeArtifact = Omit<ChainArtifact, "type"> & {
  type: ChainArtifact["type"] | "subchain-run";
  sessionId?: string;
  runId?: string;
  nodeId?: string;
  data?: unknown;
  output?: unknown;
};
type CriterionState = "passed" | "failed" | "unknown";

const ARTIFACT_META: Record<ArtifactKind, { label: string; icon: LucideIcon }> = {
  text: { label: "文本", icon: FileText },
  file: { label: "文件", icon: FileText },
  directory: { label: "目录", icon: FolderOpen },
  link: { label: "链接", icon: Link2 },
  json: { label: "JSON", icon: Braces },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function artifactKind(artifact: RuntimeArtifact): ArtifactKind {
  if (Object.hasOwn(ARTIFACT_META, artifact.type)) return artifact.type as ArtifactKind;
  return artifact.url ? "link" : "file";
}

function artifactValue(artifact: RuntimeArtifact): string {
  if (typeof artifact.content === "string") return artifact.content;
  if (artifact.content !== undefined) return stringifyValue(artifact.content);
  if (artifact.sessionId) return artifact.sessionId;
  if (artifact.url) return artifact.url;
  if (artifact.path) return artifact.path;
  if (artifact.data !== undefined) return stringifyValue(artifact.data);
  if (artifact.output !== undefined) return stringifyValue(artifact.output);
  return "暂无可预览内容";
}

function prettyJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function safeFileName(value: string): string {
  const cleaned = Array.from(value).map((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || '<>:"/\\|?*'.includes(character) ? "-" : character;
  }).join("").replace(/\.+$/, "").trim();
  return cleaned || "chain-artifact";
}

function downloadName(artifact: RuntimeArtifact): string {
  const name = safeFileName(artifact.name || "artifact");
  if (/\.[a-z0-9]{1,12}$/i.test(name)) return name;
  const kind = artifactKind(artifact);
  if (kind === "json") return `${name}.json`;
  if (kind === "text") return `${name}.txt`;
  if (kind === "link") return `${name}.url`;
  if (kind === "directory") return `${name}.directory.json`;
  return `${name}.txt`;
}

function safeUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("复制失败，请手动选择内容复制。");
}

function createdLabel(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN") : null;
}

function qualityScoreOf(run: ChainRun): number | undefined {
  const output = isRecord(run.output) ? run.output : null;
  const direct = numberValue(output?.qualityScore ?? output?.score ?? (isRecord(output?.quality) ? output.quality.score : undefined));
  if (direct !== undefined) return direct;
  for (const nodeRun of nodeRunsOf(run)) {
    const node = run.definitionSnapshot.nodes.find((item) => item.id === nodeRun.nodeId);
    const result = isRecord(nodeRun.output) ? nodeRun.output : null;
    const score = numberValue(result?.qualityScore ?? result?.score ?? (isRecord(result?.quality) ? result.quality.score : undefined));
    if (node?.type === "validator" && score !== undefined) return score;
  }
  return undefined;
}

function humanReviewOf(run: ChainRun): { state: CriterionState; actual: string } {
  const humanIds = new Set(run.definitionSnapshot.nodes.filter((node) => node.type === "human").map((node) => node.id));
  const runs = nodeRunsOf(run).filter((nodeRun) => humanIds.has(nodeRun.nodeId));
  if (!runs.length) return { state: "unknown", actual: "无人工节点" };
  if (runs.some((nodeRun) => ["failed", "cancelled", "pending", "running", "waiting_input", "waiting_permission", "paused"].includes(nodeRun.status))) {
    return { state: "unknown", actual: "人工处理尚未完成" };
  }
  let approved = false;
  for (const nodeRun of runs) {
    const output = isRecord(nodeRun.output) ? nodeRun.output : null;
    if (output?.approved === false || output?.decision === "rejected" || output?.passed === false) {
      return { state: "failed", actual: "人工审核拒绝" };
    }
    if (output?.approved === true || output?.decision === "approved" || output?.passed === true) approved = true;
  }
  return approved
    ? { state: "passed", actual: "已批准" }
    : { state: "unknown", actual: "人工节点已完成，未记录批准结论" };
}

interface Criterion {
  label: string;
  expected: string;
  actual: string;
  state: CriterionState;
}

function AcceptanceCriteria({ run }: { run: ChainRun }) {
  const acceptance = run.definitionSnapshot.acceptance;
  const duration = runDurationMs(run);
  const score = qualityScoreOf(run);
  const review = humanReviewOf(run);
  const validators = run.definitionSnapshot.nodes.filter((node) => node.type === "validator");
  const validatorRuns = nodeRunsOf(run).filter((nodeRun) => validators.some((node) => node.id === nodeRun.nodeId));
  const criteria: Criterion[] = [
    {
      label: "运行完成",
      expected: "全部节点成功",
      actual: run.status === "succeeded" ? "已成功完成" : run.status,
      state: run.status === "succeeded" ? "passed" : "failed",
    },
    {
      label: "质量评分",
      expected: `≥ ${acceptance.minQualityScore}`,
      actual: score === undefined ? "未记录评分" : `${score}`,
      state: score === undefined ? "unknown" : score >= acceptance.minQualityScore ? "passed" : "failed",
    },
    {
      label: "人工审核",
      expected: acceptance.requireHumanReview ? "需要人工批准" : "不强制要求",
      actual: review.actual,
      state: acceptance.requireHumanReview ? review.state : "passed",
    },
    {
      label: "成本上限",
      expected: acceptance.maxCostUsd === undefined ? "未设置" : `≤ ${formatCost(acceptance.maxCostUsd)}`,
      actual: formatCost(run.usage.costUsd),
      state: acceptance.maxCostUsd === undefined ? "unknown" : run.usage.costUsd <= acceptance.maxCostUsd ? "passed" : "failed",
    },
    {
      label: "耗时上限",
      expected: acceptance.maxDurationMs === undefined ? "未设置" : `≤ ${formatDuration(acceptance.maxDurationMs)}`,
      actual: formatDuration(duration),
      state: acceptance.maxDurationMs === undefined ? "unknown" : duration !== null && duration <= acceptance.maxDurationMs ? "passed" : "failed",
    },
  ];
  if (validators.length) {
    const failed = validatorRuns.some((nodeRun) => nodeRun.status === "failed");
    const complete = validatorRuns.length === validators.length && validatorRuns.every((nodeRun) => nodeRun.status === "succeeded");
    criteria.push({
      label: "校验节点",
      expected: `${validators.length} 个 Validator 通过`,
      actual: failed ? "存在未通过项" : complete ? "全部通过" : "尚未全部完成",
      state: failed ? "failed" : complete ? "passed" : "unknown",
    });
  }
  const hasOutput = run.output !== null && run.output !== undefined;
  criteria.push({
    label: "最终交付",
    expected: "有最终输出或产物",
    actual: hasOutput ? "已生成最终输出" : run.artifacts.length ? `已生成 ${run.artifacts.length} 项产物` : "未生成交付物",
    state: hasOutput || run.artifacts.length > 0 ? "passed" : "failed",
  });
  const failed = criteria.some((criterion) => criterion.state === "failed");
  const unknown = criteria.some((criterion) => criterion.state === "unknown");

  return (
    <section aria-labelledby="acceptance-title" className="rounded-lg border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h3 id="acceptance-title" className="text-[12.5px] font-semibold">完成标准对照</h3>
        <ChainBadge tone={failed ? "danger" : unknown ? "warning" : "success"}>
          {failed ? <XCircle aria-hidden="true" className="mr-1 size-3" /> : unknown ? <CircleDashed aria-hidden="true" className="mr-1 size-3" /> : <CheckCircle2 aria-hidden="true" className="mr-1 size-3" />}
          {failed ? "有未通过项" : unknown ? "部分标准待核对" : "可核对标准均通过"}
        </ChainBadge>
      </div>
      <ul role="list" className="divide-y divide-border/70">
        {criteria.map((criterion) => (
          <li key={criterion.label} className="grid gap-1 px-4 py-2.5 text-[11px] sm:grid-cols-[110px_1fr_1fr_74px] sm:items-center sm:gap-3">
            <span className="font-medium">{criterion.label}</span>
            <span className="text-muted-foreground">标准：{criterion.expected}</span>
            <span className="break-words">实际：{criterion.actual}</span>
            <span className={cn("inline-flex items-center gap-1 font-medium", criterion.state === "passed" && "text-emerald-700 dark:text-emerald-400", criterion.state === "failed" && "text-destructive", criterion.state === "unknown" && "text-muted-foreground")}>
              {criterion.state === "passed" ? <Check aria-hidden="true" className="size-3" /> : criterion.state === "failed" ? <XCircle aria-hidden="true" className="size-3" /> : <MinusCircle aria-hidden="true" className="size-3" />}
              {criterion.state === "passed" ? "通过" : criterion.state === "failed" ? "未通过" : "待核对"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ArtifactCard({
  artifact,
  run,
  expanded,
  busy,
  onCopy,
  onDownload,
  onOpen,
  onOpenRun,
}: {
  artifact: RuntimeArtifact;
  run: ChainRun;
  expanded: boolean;
  busy: boolean;
  onCopy: () => void;
  onDownload: () => void;
  onOpen: () => void;
  onOpenRun?: (runId: string) => void;
}) {
  const subchainRunId = artifact.type === "subchain-run" ? artifact.runId : undefined;
  const kind = artifactKind(artifact);
  const meta = ARTIFACT_META[kind];
  const Icon = meta.icon;
  const source = run.definitionSnapshot.nodes.find((node) => node.id === (artifact.sourceNodeId ?? artifact.nodeId));
  const createdAt = createdLabel(artifact.createdAt);
  const value = artifactValue(artifact);
  const url = safeUrl(artifact.url);
  const localPath = artifact.path;
  const isSession = Boolean(artifact.sessionId);
  const hasCopyValue = artifact.content !== undefined || artifact.data !== undefined || artifact.output !== undefined
    || Boolean(artifact.url ?? artifact.path ?? artifact.sessionId);

  return (
    <article className="rounded-md border border-border bg-background p-3">
      <div className="flex items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-muted/40"><Icon aria-hidden="true" className="size-4 text-muted-foreground" /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="min-w-0 flex-1 truncate text-[12px] font-semibold">{artifact.name || "未命名产物"}</h4>
            <ChainBadge>{subchainRunId ? "子链路运行" : isSession ? "Agent 会话" : meta.label}</ChainBadge>
          </div>
          <p className="mt-1 text-[10px] text-muted-foreground">
            {source ? `来源：${source.name}` : "来源：运行产物"}
            {createdAt ? ` · ${createdAt}` : ""}
          </p>
        </div>
      </div>

      {subchainRunId && <p className="mt-2 break-all font-mono text-[10px] text-muted-foreground">Run ID: {subchainRunId}</p>}
      {localPath && <p className="mt-2 break-all font-mono text-[10px] text-muted-foreground">{localPath}</p>}
      {artifact.url && <p className={cn("mt-2 break-all font-mono text-[10px]", url ? "text-brand" : "text-destructive")}>{artifact.url}</p>}
      {isSession && <p className="mt-2 break-all font-mono text-[10px] text-muted-foreground">Session ID: {artifact.sessionId}</p>}
      {(kind === "text" || kind === "json" || artifact.content !== undefined || artifact.data !== undefined || artifact.output !== undefined) && (
        <pre className={cn("mt-2 max-w-full overflow-auto rounded border border-border/70 bg-muted/25 p-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words", !expanded && "max-h-24")}>
          {kind === "json" ? prettyJson(value) : value}
        </pre>
      )}
      {artifact.url && !url && <p role="alert" className="mt-1 text-[10px] text-destructive">仅支持打开 HTTP / HTTPS 链接。</p>}

      <div className="mt-2.5 flex flex-wrap gap-1.5">
        <button type="button" disabled={busy || !hasCopyValue} onClick={onCopy} className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[10px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">
          <Copy aria-hidden="true" className="size-3" />复制{kind === "file" || kind === "directory" ? "路径" : kind === "link" ? "链接" : "内容"}
        </button>
        <button type="button" disabled={busy} onClick={onDownload} className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[10px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">
          <Download aria-hidden="true" className="size-3" />{kind === "directory" ? "导出记录" : "下载"}
        </button>
        {subchainRunId && onOpenRun ? (
          <button type="button" disabled={busy} onClick={() => onOpenRun(subchainRunId)} className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[10px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">
            <ExternalLink aria-hidden="true" className="size-3" />查看子运行
          </button>
        ) : url ? (
          <a href={url} target="_blank" rel="noreferrer" className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[10px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
            <ExternalLink aria-hidden="true" className="size-3" />打开链接
          </a>
        ) : localPath ? (
          <button type="button" disabled={busy} onClick={onOpen} className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[10px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">
            <FolderOpen aria-hidden="true" className="size-3" />打开{kind === "directory" ? "目录" : "文件"}
          </button>
        ) : null}
        {!hasCopyValue && <span className="self-center text-[10px] text-muted-foreground">没有可复制内容</span>}
      </div>
    </article>
  );
}

interface ArtifactPanelProps {
  run: ChainRun;
  variant?: "sidebar" | "result";
  onShowResult?: () => void;
}

export function ArtifactPanel({ run, variant = "sidebar", onShowResult }: ArtifactPanelProps) {
  const createChain = useChains((state) => state.createChain);
  const openRun = useChains((state) => state.openRun);
  const submitRunFeedback = useChains((state) => state.submitRunFeedback);
  const headingId = useId();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [sedimenting, setSedimenting] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackCategory, setFeedbackCategory] = useState("质量不满意");
  const [feedbackText, setFeedbackText] = useState("");
  const [feedbackStatus, setFeedbackStatus] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState<"record" | "copy" | "download" | null>(null);
  const result = variant === "result";
  const artifacts = run.artifacts as RuntimeArtifact[];
  const nodeRetries = nodeRunsOf(run).reduce((total, nodeRun) => total + Math.max(0, (nodeRun.attempt ?? 0) - 1), 0);
  const runRetries = (run as ChainRun & { retryCount?: number }).retryCount ?? 0;
  const outputText = stringifyValue(run.output);
  const chainName = run.definitionSnapshot.name || run.chainId;

  const notify = (text: string) => {
    setMessage(text);
    setError(null);
  };
  const fail = (cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
    setMessage(null);
  };

  const saveFile = async (filename: string, content: string) => {
    const response = await window.agent.exportFile(filename, content);
    if (response.canceled) return "已取消导出";
    if (!response.ok) throw new Error(response.error || "导出失败");
    return `已保存到 ${response.filePath ?? filename}`;
  };

  const copyArtifact = async (artifact: RuntimeArtifact) => {
    setBusy(artifact.id);
    try {
      await copyText(artifactValue(artifact));
      notify(`已复制“${artifact.name || "未命名产物"}”。`);
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(null);
    }
  };

  const downloadArtifact = async (artifact: RuntimeArtifact) => {
    setBusy(artifact.id);
    try {
      const kind = artifactKind(artifact);
      let content = artifactValue(artifact);
      if (kind === "directory") {
        content = JSON.stringify({
          type: "directory",
          name: artifact.name,
          path: artifact.path,
          sourceNodeId: artifact.sourceNodeId,
          note: "此文件是目录产物记录，不包含目录中的文件内容。",
        }, null, 2);
      } else if (kind === "link") {
        content = `[InternetShortcut]\nURL=${artifact.url ?? ""}\n`;
      }
      if (kind === "file" && artifact.content === undefined && artifact.data === undefined && artifact.output === undefined && !artifact.sessionId) {
        throw new Error("该文件产物只有本地路径，请使用“打开文件”或复制路径；导出运行包会保留文件记录。");
      }
      notify(await saveFile(downloadName(artifact), content));
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(null);
    }
  };

  const openArtifact = async (artifact: RuntimeArtifact) => {
    if (!artifact.path) return;
    setBusy(artifact.id);
    try {
      const response = await window.agent.openFileExternal(artifact.path);
      if (!response.ok) throw new Error("打开失败");
      notify(`已请求打开“${artifact.name || "产物"}”。`);
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(null);
    }
  };

  const exportRun = async () => {
    setExporting(true);
    setError(null);
    try {
      const payload = {
        format: "lian-code.chain-run",
        version: 1,
        exportedAt: new Date().toISOString(),
        run,
      };
      notify(await saveFile(`${safeFileName(chainName)}-${safeFileName(run.id)}.json`, JSON.stringify(payload, null, 2)));
    } catch (cause) {
      fail(cause);
    } finally {
      setExporting(false);
    }
  };

  const sedimentRun = async () => {
    if (sedimenting) return;
    setSedimenting(true);
    setMessage(null);
    setError(null);
    try {
      const sessionId = nodeRunsOf(run).find((nodeRun) => nodeRun.sessionId)?.sessionId;
      const output = stringifyValue(run.output).slice(0, 3000);
      const requirement = [
        `把这次已完成的「${run.definitionSnapshot.name}」运行沉淀为可复用链路。`,
        `原始需求：${JSON.stringify(run.input).slice(0, 3000)}`,
        `成品摘要：${output.slice(0, 3000)}`,
        "保留其中有效的步骤、人工确认点和验收条件，去掉只属于本次需求的偶然细节。",
      ].join("\n");
      await createChain({
        requirement,
        ...(sessionId ? { source: { type: "session", id: sessionId } } : {}),
      });
      setMessage("已创建临时链路草稿，正在打开设计会话。");
    } catch (cause) {
      fail(cause);
    } finally {
      setSedimenting(false);
    }
  };

  const feedbackPayload = () => JSON.stringify({
    runId: run.id,
    chainId: run.chainId,
    chainVersionId: run.chainVersionId,
    category: feedbackCategory,
    comment: feedbackText.trim(),
    createdAt: new Date().toISOString(),
  }, null, 2);

  const submitFeedback = async (action: "record" | "copy" | "download") => {
    if (!feedbackText.trim()) {
      setFeedbackError("请先描述结果不满意的地方。");
      return;
    }
    setFeedbackBusy(action);
    setFeedbackError(null);
    try {
      await submitRunFeedback(run.id, { category: feedbackCategory, comment: feedbackText.trim() });
      if (action === "record") {
        setFeedbackStatus("反馈已记录到本次运行。");
        setFeedbackText("");
        return;
      }
      if (action === "copy") {
        await copyText(feedbackPayload());
        setFeedbackStatus("反馈已记录并复制，可粘贴到问题追踪或会话中。");
      } else {
        const saved = await saveFile(`${safeFileName(chainName)}-feedback-${safeFileName(run.id)}.json`, feedbackPayload());
        setFeedbackStatus(`反馈已记录；${saved}`);
      }
    } catch (cause) {
      setFeedbackError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFeedbackBusy(null);
    }
  };

  const stats = useMemo(() => [
    { label: "Token", value: (run.usage.tokens ?? 0).toLocaleString("zh-CN"), hint: `输入 ${(run.usage.inputTokens ?? 0).toLocaleString("zh-CN")} · 输出 ${(run.usage.outputTokens ?? 0).toLocaleString("zh-CN")}`, icon: Braces },
    { label: "成本", value: formatCost(run.usage.costUsd), hint: "本次运行实际消耗", icon: Coins },
    { label: "耗时", value: formatDuration(runDurationMs(run)), hint: "从启动到结束", icon: Timer },
    { label: "重试", value: String(retryCountOf(run)), hint: `节点重试 ${nodeRetries} · 运行重试 ${runRetries}`, icon: RotateCcw },
  ], [nodeRetries, run, runRetries]);

  return (
    <section aria-labelledby={headingId} className={cn("min-w-0", result && "space-y-4")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} className="flex items-center gap-1.5 text-[12.5px] font-semibold">
          <PackageOpen aria-hidden="true" className="size-4 text-brand" />{result ? "成品与产物" : "产物"}
          <span className="rounded bg-muted px-1.5 font-mono text-[10px] font-normal text-muted-foreground">{artifacts.length}</span>
        </h2>
        {result ? (
          <button type="button" disabled={exporting} onClick={() => void exportRun()} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">
            {exporting ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <FileArchive aria-hidden="true" className="size-3.5" />}
            {exporting ? "正在导出…" : "导出运行包"}
          </button>
        ) : run.status === "succeeded" && onShowResult ? (
          <button type="button" onClick={onShowResult} className="inline-flex items-center gap-1 rounded text-[10.5px] text-brand hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">查看成品<ArrowRight aria-hidden="true" className="size-3" /></button>
        ) : null}
      </div>

      {message && <p role="status" className={cn("rounded border px-2.5 py-2 text-[10.5px]", "border-emerald-600/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300")}>{message}</p>}
      {error && <p role="alert" className="flex items-start gap-1.5 rounded border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[10.5px] text-destructive"><AlertCircle aria-hidden="true" className="mt-0.5 size-3 shrink-0" />{error}</p>}

      {result && (
        <>
          <section className="rounded-lg border border-emerald-600/35 bg-emerald-500/5 p-4">
            <div className="flex items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-full border border-emerald-600/30 bg-background"><CheckCircle2 aria-hidden="true" className="size-5 text-emerald-700 dark:text-emerald-400" /></span>
              <div className="min-w-0 flex-1">
                <p className="text-[10px] font-medium uppercase tracking-wide text-emerald-700 dark:text-emerald-300">Run succeeded</p>
                <h3 className="mt-1 text-[16px] font-semibold tracking-tight">成品已经准备好</h3>
                <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">链路已完成。请对照下方完成标准，检查最终输出与产物。</p>
              </div>
              <button type="button" onClick={() => void copyText(outputText).then(() => notify("已复制最终输出。")).catch(fail)} className="inline-flex h-7 shrink-0 items-center gap-1 rounded border border-border bg-background px-2 text-[10px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"><Copy aria-hidden="true" className="size-3" />复制输出</button>
            </div>
            <details className="mt-3 rounded border border-border bg-background">
              <summary className="cursor-pointer px-3 py-2 text-[11px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">查看最终输出</summary>
              <pre className="max-h-72 overflow-auto border-t border-border p-3 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap break-words">{outputText}</pre>
            </details>
          </section>

          <AcceptanceCriteria run={run} />

          <dl className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            {stats.map(({ label, value, hint, icon: Icon }) => (
              <div key={label} className="rounded-md border border-border bg-card p-3">
                <dt className="flex items-center gap-1.5 text-[10px] text-muted-foreground"><Icon aria-hidden="true" className="size-3" />{label}</dt>
                <dd className="mt-1.5 font-mono text-[15px] font-semibold tabular-nums">{value}</dd>
                <dd className="mt-1 text-[9.5px] leading-relaxed text-muted-foreground">{hint}</dd>
              </div>
            ))}
          </dl>
        </>
      )}

      {artifacts.length === 0 ? (
        <ChainEmptyState
          className={result ? "" : "mt-2 px-3 py-6"}
          icon={Unplug}
          title="还没有产物"
          description={run.status === "succeeded" ? "运行已完成，但没有节点注册可交付产物。" : "节点生成产物后，会统一显示在这里。"}
        />
      ) : (
        <div className={cn("space-y-2", !result && "mt-2 max-h-80 overflow-y-auto pr-1")}>
          {artifacts.map((artifact) => (
            <ArtifactCard
              key={artifact.id}
              artifact={artifact}
              run={run}
              expanded={result}
              busy={busy === artifact.id}
              onCopy={() => void copyArtifact(artifact)}
              onDownload={() => void downloadArtifact(artifact)}
              onOpen={() => void openArtifact(artifact)}
              onOpenRun={(runId) => void openRun(runId)}
            />
          ))}
        </div>
      )}

      {result && (
        <>
          <section className="rounded-lg border border-border bg-card p-4">
            <div className="flex items-start gap-2">
              <MessageSquareWarning aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <div className="min-w-0 flex-1">
                <h3 className="text-[12.5px] font-semibold">结果不满意？</h3>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">记录本次运行的问题，不会改写链路定义；反馈会随运行记录一起保存。</p>
              </div>
              <button type="button" onClick={() => { setFeedbackOpen(true); setFeedbackStatus(null); setFeedbackError(null); }} className="inline-flex h-8 shrink-0 items-center rounded-md border border-border px-3 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">填写反馈</button>
            </div>
          </section>

          <section className="rounded-lg border border-border bg-card p-4">
            <div className="flex items-start gap-2">
              <GitBranch aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-brand" />
              <div className="min-w-0 flex-1">
                <h3 className="text-[12.5px] font-semibold">把本次运行沉淀为链路草稿</h3>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">架构师会读取本次需求、节点会话和成品，重构为可测试的临时链路；旧链路和本次运行都不会被修改。</p>
              </div>
              <button type="button" onClick={() => void sedimentRun()} disabled={sedimenting} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-brand px-3 text-[11px] font-medium text-brand-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-45">{sedimenting ? "正在沉淀…" : "沉淀为草稿"}<ArrowRight aria-hidden="true" className="size-3" /></button>
            </div>
          </section>
        </>
      )}

      {feedbackOpen && (
        <ChainDialog title="结果不满意" description="反馈只描述本次运行，不会修改链路定义或覆盖运行证据。" onClose={() => setFeedbackOpen(false)}>
          <div className="space-y-3">
            <div>
              <label htmlFor={`${headingId}-feedback-category`} className="block text-[11px] font-medium">问题类型</label>
              <select id={`${headingId}-feedback-category`} value={feedbackCategory} onChange={(event) => setFeedbackCategory(event.target.value)} className="mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-[12px] focus:border-brand/60">
                {["结果不完整", "质量不满意", "格式不符合要求", "耗时或成本过高", "其他问题"].map((category) => <option key={category}>{category}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor={`${headingId}-feedback-text`} className="block text-[11px] font-medium">问题描述<span aria-hidden="true" className="ml-0.5 text-destructive">*</span></label>
              <textarea id={`${headingId}-feedback-text`} data-autofocus required rows={6} value={feedbackText} onChange={(event) => { setFeedbackText(event.target.value); setFeedbackError(null); }} placeholder="说明哪里不符合预期，以及希望如何调整" className="mt-1 w-full resize-y rounded-md border border-input bg-background px-2 py-2 text-[12px] leading-relaxed focus:border-brand/60" />
            </div>
            <p className="rounded border border-amber-600/30 bg-amber-500/5 px-2.5 py-2 text-[10.5px] leading-relaxed text-amber-800 dark:text-amber-300">反馈只保存在本机运行记录中，不会自动上传。</p>
            {feedbackStatus && <p role="status" className="text-[11px] text-emerald-700 dark:text-emerald-300">{feedbackStatus}</p>}
            {feedbackError && <p role="alert" className="text-[11px] text-destructive">{feedbackError}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" disabled={feedbackBusy !== null} onClick={() => void submitFeedback("copy")} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50"><Copy aria-hidden="true" className="size-3.5" />{feedbackBusy === "copy" ? "正在复制…" : "记录并复制"}</button>
              <button type="button" disabled={feedbackBusy !== null} onClick={() => void submitFeedback("download")} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-[11px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50"><Download aria-hidden="true" className="size-3.5" />{feedbackBusy === "download" ? "正在下载…" : "记录并下载"}</button>
              <button type="button" disabled={feedbackBusy !== null} onClick={() => void submitFeedback("record")} className="inline-flex h-8 items-center gap-1.5 rounded-md bg-brand px-3 text-[11px] font-medium text-brand-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50">{feedbackBusy === "record" ? "正在记录…" : "记录反馈"}</button>
            </div>
          </div>
        </ChainDialog>
      )}
    </section>
  );
}
