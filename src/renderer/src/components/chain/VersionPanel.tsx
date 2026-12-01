import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FilePenLine,
  GitCompareArrows,
  History,
  LoaderCircle,
  MinusCircle,
  PencilLine,
  PlusCircle,
  Star,
  XCircle,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import type { ChainVersion } from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { ChainBadge, ChainDialog, ChainEmptyState, ChainNodeIcon, summarizeNodeTypes } from "./chain-ui";

const buttonClass = "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11.5px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-45";
const ghostButtonClass = cn(buttonClass, "border border-border bg-background text-foreground hover:bg-accent");
const primaryButtonClass = cn(buttonClass, "bg-brand text-brand-foreground hover:bg-brand/90");

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function nodeSignature(node: ChainVersion["definition"]["nodes"][number]): string {
  return JSON.stringify({
    name: node.name,
    type: node.type,
    config: node.config,
    inputSchema: node.inputSchema,
    outputSchema: node.outputSchema,
    dependsOn: node.dependsOn,
    permissions: node.permissions,
    timeout: node.timeout,
    retries: node.retries,
  });
}

function edgeKey(edge: ChainVersion["definition"]["edges"][number]): string {
  return `${edge.from}→${edge.to}:${edge.kind}`;
}

function schemaKeys(schema: Record<string, unknown>): string[] {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  return Object.keys(properties);
}

function listDifference<T>(before: T[], after: T[], key: (item: T) => string): { added: T[]; removed: T[] } {
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));
  return {
    added: after.filter((item) => !beforeKeys.has(key(item))),
    removed: before.filter((item) => !afterKeys.has(key(item))),
  };
}

function VersionDiff({ before, after }: { before: ChainVersion; after: ChainVersion }) {
  if (before.id === after.id) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-5 text-center text-[12px] text-muted-foreground" role="status">
        <GitCompareArrows aria-hidden="true" className="mx-auto mb-2 size-5" />
        选择两个不同版本以查看定义差异。
      </div>
    );
  }

  const beforeNodes = new Map(before.definition.nodes.map((node) => [node.id, node]));
  const afterNodes = new Map(after.definition.nodes.map((node) => [node.id, node]));
  const addedNodes = after.definition.nodes.filter((node) => !beforeNodes.has(node.id));
  const removedNodes = before.definition.nodes.filter((node) => !afterNodes.has(node.id));
  const changedNodes = after.definition.nodes.filter((node) => {
    const previous = beforeNodes.get(node.id);
    return previous && nodeSignature(previous) !== nodeSignature(node);
  });
  const edges = listDifference(before.definition.edges, after.definition.edges, edgeKey);
  const changedEdges = after.definition.edges.filter((edge) => {
    const previous = before.definition.edges.find((item) => edgeKey(item) === edgeKey(edge));
    return previous && JSON.stringify(previous) !== JSON.stringify(edge);
  });
  const tests = listDifference(before.definition.tests, after.definition.tests, (test) => test.id);
  const inputKeys = listDifference(schemaKeys(before.definition.inputSchema), schemaKeys(after.definition.inputSchema), (key) => key);
  const outputKeys = listDifference(schemaKeys(before.definition.outputSchema), schemaKeys(after.definition.outputSchema), (key) => key);
  const dependencyChanges = (Object.keys(before.pinnedDependencies) as Array<keyof ChainVersion["pinnedDependencies"]>)
    .filter((key) => JSON.stringify(before.pinnedDependencies[key]) !== JSON.stringify(after.pinnedDependencies[key]));
  const permissionsChanged = JSON.stringify(before.definition.permissions) !== JSON.stringify(after.definition.permissions);
  const unchanged = !addedNodes.length && !removedNodes.length && !changedNodes.length && !edges.added.length && !edges.removed.length && !changedEdges.length && !tests.added.length && !tests.removed.length && !inputKeys.added.length && !inputKeys.removed.length && !outputKeys.added.length && !outputKeys.removed.length && !dependencyChanges.length && !permissionsChanged;

  return (
    <div className="space-y-3" aria-live="polite">
      <div className="rounded-md border border-border bg-muted/25 px-3 py-2.5 text-[11.5px]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-medium text-foreground">
          <span>v{before.versionNo}</span><ArrowRight aria-hidden="true" className="size-3.5 text-muted-foreground" /><span>v{after.versionNo}</span>
          <span className="text-muted-foreground">节点 {addedNodes.length} 新增 · {removedNodes.length} 删除 · {changedNodes.length} 修改</span>
        </div>
        {unchanged && <p className="mt-1.5 text-muted-foreground">两个版本的链路定义与固定依赖一致。</p>}
      </div>

      {(addedNodes.length > 0 || removedNodes.length > 0 || changedNodes.length > 0) && (
        <div className="space-y-1.5">
          {addedNodes.map((node) => (
            <div key={`added-${node.id}`} className="flex items-center gap-2 text-[11.5px]">
              <PlusCircle aria-hidden="true" className="size-3.5 text-emerald-700 dark:text-emerald-400" />
              <span className="text-muted-foreground">新增节点</span><ChainNodeIcon type={node.type} /><span className="min-w-0 truncate">{node.name}</span>
            </div>
          ))}
          {removedNodes.map((node) => (
            <div key={`removed-${node.id}`} className="flex items-center gap-2 text-[11.5px]">
              <MinusCircle aria-hidden="true" className="size-3.5 text-destructive" />
              <span className="text-muted-foreground">删除节点</span><ChainNodeIcon type={node.type} /><span className="min-w-0 truncate">{node.name}</span>
            </div>
          ))}
          {changedNodes.map((node) => (
            <div key={`changed-${node.id}`} className="flex items-center gap-2 text-[11.5px]">
              <PencilLine aria-hidden="true" className="size-3.5 text-amber-700 dark:text-amber-300" />
              <span className="text-muted-foreground">修改节点</span><ChainNodeIcon type={node.type} /><span className="min-w-0 truncate">{node.name}</span>
            </div>
          ))}
        </div>
      )}

      <dl className="grid gap-2 text-[11.5px] sm:grid-cols-2">
        <div className="rounded-md border border-border px-3 py-2"><dt className="text-muted-foreground">连接</dt><dd className="mt-0.5">新增 {edges.added.length} · 删除 {edges.removed.length} · 修改 {changedEdges.length}</dd></div>
        <div className="rounded-md border border-border px-3 py-2"><dt className="text-muted-foreground">测试用例</dt><dd className="mt-0.5">新增 {tests.added.length} · 删除 {tests.removed.length}</dd></div>
        <div className="rounded-md border border-border px-3 py-2"><dt className="text-muted-foreground">输入字段</dt><dd className="mt-0.5">新增 {inputKeys.added.length} · 删除 {inputKeys.removed.length}</dd></div>
        <div className="rounded-md border border-border px-3 py-2"><dt className="text-muted-foreground">输出字段</dt><dd className="mt-0.5">新增 {outputKeys.added.length} · 删除 {outputKeys.removed.length}</dd></div>
      </dl>

      {(dependencyChanges.length > 0 || permissionsChanged) && (
        <div className="flex items-start gap-2 rounded-md border border-amber-600/40 bg-amber-600/5 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-300">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{dependencyChanges.length > 0 && `固定依赖变化：${dependencyChanges.join("、")}。`}{permissionsChanged && " 权限配置发生变化。"}</span>
        </div>
      )}
    </div>
  );
}

export function VersionPanel({ chainId, onClose }: { chainId: string; onClose: () => void }) {
  const asset = useChains((state) => state.library.assets.find((item) => item.id === chainId));
  const versions = useChains((state) => state.library.versions);
  const loading = useChains((state) => state.loading);
  const error = useChains((state) => state.error);
  const loadLibrary = useChains((state) => state.loadLibrary);
  const createDraftFromVersion = useChains((state) => state.createDraftFromVersion);
  const setDefaultVersion = useChains((state) => state.setDefaultVersion);
  const chainVersions = useMemo(
    () => versions.filter((version) => version.chainId === chainId).sort((a, b) => b.versionNo - a.versionNo),
    [chainId, versions],
  );
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setBeforeId(chainVersions[1]?.id ?? chainVersions[0]?.id ?? "");
    setAfterId(chainVersions[0]?.id ?? "");
    setActionError(null);
    setBusy(null);
  }, [chainId, chainVersions]);

  const before = chainVersions.find((version) => version.id === beforeId) ?? chainVersions[1] ?? chainVersions[0];
  const after = chainVersions.find((version) => version.id === afterId) ?? chainVersions[0];

  const makeDefault = async (version: ChainVersion) => {
    setBusy(`default-${version.id}`);
    setActionError(null);
    try {
      await setDefaultVersion(chainId, version.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const makeDraft = async (version: ChainVersion) => {
    setBusy(`draft-${version.id}`);
    setActionError(null);
    try {
      await createDraftFromVersion(version.id);
      onClose();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      setBusy(null);
    }
  };

  return (
    <ChainDialog
      title={`版本历史 · ${asset?.name ?? "链路"}`}
      description="固定版本不可原地修改。切换默认版本或从任意旧版本创建草稿，都不会改变已有运行。"
      onClose={onClose}
      className="max-w-4xl"
    >
      {(error || actionError) && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[12px] text-destructive" role="alert">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{actionError ?? error}</span>
          {!actionError && <button type="button" onClick={() => void loadLibrary()} className={ghostButtonClass}>重试</button>}
        </div>
      )}

      {loading ? (
        <div className="space-y-2" role="status" aria-label="正在加载版本历史">
          <LoaderCircle aria-hidden="true" className="size-5 animate-spin text-brand" />
          {[0, 1].map((item) => <div key={item} className="h-24 animate-pulse rounded-md border border-border bg-muted/30" />)}
        </div>
      ) : chainVersions.length === 0 ? (
        <ChainEmptyState icon={History} title="还没有固定版本" description="临时草稿通过测试并由你确认固定后，版本会出现在这里。" />
      ) : (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
          <section aria-labelledby="version-history-heading">
            <h3 id="version-history-heading" className="mb-2 text-[12px] font-semibold">全部版本</h3>
            <div className="space-y-2">
              {chainVersions.map((version) => {
                const isDefault = asset?.defaultVersionId === version.id;
                return (
                  <article key={version.id} className="rounded-md border border-border bg-background p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="font-mono text-[13px] font-semibold">v{version.versionNo}</h4>
                      {isDefault && <ChainBadge tone="brand"><Star aria-hidden="true" className="mr-1 size-3" />默认版本</ChainBadge>}
                      <ChainBadge tone={version.validationReport.valid ? "success" : "warning"}>
                        {version.validationReport.valid ? <CheckCircle2 aria-hidden="true" className="mr-1 size-3" /> : <AlertTriangle aria-hidden="true" className="mr-1 size-3" />}
                        {version.validationReport.valid ? "校验通过" : "存在警告"}
                      </ChainBadge>
                    </div>
                    <p className="mt-2 truncate text-[11.5px] text-muted-foreground" title={summarizeNodeTypes(version.definition.nodes)}>{summarizeNodeTypes(version.definition.nodes)}</p>
                    <p className="mt-1 text-[10.5px] text-muted-foreground">固定于 {formatDateTime(version.fixedAt)} · {version.fixedBy || "用户"}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={isDefault || busy !== null}
                        onClick={() => void makeDefault(version)}
                        aria-label={`将 v${version.versionNo} 设为默认版本`}
                        className={ghostButtonClass}
                      >
                        {busy === `default-${version.id}` ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Star aria-hidden="true" className="size-3.5" />}
                        设为默认
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void makeDraft(version)}
                        aria-label={`从 v${version.versionNo} 创建修改草稿`}
                        className={ghostButtonClass}
                      >
                        {busy === `draft-${version.id}` ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <FilePenLine aria-hidden="true" className="size-3.5" />}
                        创建草稿
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          <section aria-labelledby="version-diff-heading">
            <div className="mb-2 flex items-center gap-2">
              <GitCompareArrows aria-hidden="true" className="size-4 text-muted-foreground" />
              <h3 id="version-diff-heading" className="text-[12px] font-semibold">版本差异摘要</h3>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-[10.5px] text-muted-foreground">基准版本
                <select value={before?.id ?? ""} onChange={(event) => setBeforeId(event.target.value)} className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-[11.5px] text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
                  {chainVersions.map((version) => <option key={version.id} value={version.id}>v{version.versionNo}</option>)}
                </select>
              </label>
              <label className="text-[10.5px] text-muted-foreground">对比版本
                <select value={after?.id ?? ""} onChange={(event) => setAfterId(event.target.value)} className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-[11.5px] text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
                  {chainVersions.map((version) => <option key={version.id} value={version.id}>v{version.versionNo}</option>)}
                </select>
              </label>
            </div>
            <div className="mt-3">{before && after ? <VersionDiff before={before} after={after} /> : null}</div>
            {after && !after.validationReport.valid && (
              <div className="mt-3 rounded-md border border-amber-600/40 bg-amber-600/5 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-300" role="status">
                <div className="flex items-center gap-1.5 font-medium"><XCircle aria-hidden="true" className="size-3.5" />v{after.versionNo} 有 {after.validationReport.errors.length} 个错误、{after.validationReport.warnings.length} 个警告</div>
                {after.validationReport.errors.slice(0, 3).map((issue, index) => <p key={`${issue.code}-${index}`} className="mt-1">{issue.message}</p>)}
              </div>
            )}
          </section>
        </div>
      )}

      <div className="mt-5 flex justify-end border-t border-border pt-4">
        <button type="button" onClick={onClose} aria-label="关闭版本历史" className={primaryButtonClass}>关闭</button>
      </div>
    </ChainDialog>
  );
}
