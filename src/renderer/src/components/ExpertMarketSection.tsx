import { useEffect, useState } from "react";
import { Download, RefreshCw, RotateCcw, ShieldCheck, Store, Trash2 } from "lucide-react";
import type { ExpertSummary, ExpertMarketCatalog, ExpertMarketOperation, ExpertMarketSource } from "@/lib/types";
import { cn } from "@/lib/utils";

async function pollOperation(operationId: string): Promise<ExpertMarketOperation> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const operation = await window.agent.getExpertMarketOperation(operationId);
    if (operation.phase === "ready" || operation.phase === "failed") return operation;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("市场操作超时，请稍后重试");
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0) ? 1 : -1;
  }
  return 0;
}

export function ExpertMarketSection({ experts, onChanged }: { experts: ExpertSummary[]; onChanged: () => Promise<void> }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [sources, setSources] = useState<ExpertMarketSource[]>([]);
  const [catalog, setCatalog] = useState<ExpertMarketCatalog | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<Record<string, string>>({});

  const load = async () => {
    try {
      const result = await window.agent.getExpertMarketSources();
      setEnabled(result.enabled);
      setSources(result.sources ?? []);
      if (result.enabled && result.sources?.length) {
        setCatalog(await window.agent.getExpertMarketCatalog(result.sources[0].id));
      } else {
        setCatalog(null);
      }
    } catch {
      setEnabled(false);
      setSources([]);
      setCatalog(null);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const run = async (label: string, action: () => Promise<ExpertMarketOperation>, success: string) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const started = await action();
      const finished = await pollOperation(started.operationId);
      if (finished.phase === "failed") throw new Error(finished.error?.message ?? `${label}失败`);
      setNotice(success);
      await onChanged();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const enableMarket = async () => {
    setBusy("启用市场");
    setError(null);
    try {
      await window.agent.saveSettings({ experts: { market: { enabled: true } } });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  if (enabled === null) return null;
  if (!enabled) {
    return (
      <div className="mt-5 rounded-xl border border-dashed border-border px-4 py-4 text-body text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground"><Store className="size-4" />专家市场未启用</span>
        <p className="mt-1">
          在配置中将 <code className="rounded bg-muted px-1">experts.market.enabled</code> 设为 <code className="rounded bg-muted px-1">true</code>，
          并通过 <code className="rounded bg-muted px-1">experts.market.sources</code> 下发官方源 URL、签名 URL 与 Ed25519 公钥后重启。
        </p>
        <button
          disabled={busy !== null}
          onClick={() => void enableMarket()}
          className="mt-3 rounded-lg border border-border px-3 py-1.5 text-caption hover:bg-accent disabled:opacity-50"
        >
          {busy === "启用市场" ? "启用中…" : "启用专家市场"}
        </button>
        {error && <div className="mt-2 text-caption text-destructive">{error}</div>}
      </div>
    );
  }
  if (!sources.length) {
    return (
      <div className="mt-5 rounded-xl border border-dashed border-border px-4 py-4 text-body text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground"><Store className="size-4" />市场已启用但未配置官方源</span>
        <p className="mt-1">专家市场只接受带 Ed25519 签名的官方目录；第三方源和脚本包不会被安装。</p>
      </div>
    );
  }

  const source = sources[0];

  return (
    <div className="mt-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-title font-semibold tracking-tight"><Store className="size-4" />专家市场</h2>
          <p className="mt-1 text-caption text-muted-foreground">
            签名目录 · 源 {source.id} · 密钥 {source.keyId}
            {catalog ? ` · 序列 ${catalog.sequence}` : ""}
          </p>
        </div>
        <button onClick={() => void load()} className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-caption">
          <RefreshCw className="size-3.5" />刷新目录
        </button>
      </div>
      {error && <div className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-body text-destructive">{error}</div>}
      {notice && <div className="mt-3 rounded-lg border border-success/30 bg-success/5 px-3 py-2 text-body text-success">{notice}</div>}
      <div className="mt-3 space-y-2">
        {(catalog?.experts ?? []).map((expert) => {
          const latest = [...expert.versions].sort((a, b) => compareVersions(b.version, a.version))[0];
          const installed = experts.find((item) => item.id === expert.id && item.source?.type === "market");
          const installedVersion = installed?.version ?? null;
          const hasUpdate = Boolean(latest && installedVersion && compareVersions(latest.version, installedVersion) > 0);
          const olderVersions = expert.versions
            .filter((item) => !installedVersion || compareVersions(item.version, installedVersion) < 0)
            .sort((a, b) => compareVersions(b.version, a.version));
          return (
            <div key={expert.id} className="rounded-xl border border-border bg-background p-3">
              <div className="flex items-start gap-2">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-body font-medium">
                    {expert.id}
                    {latest && <span className="ml-1 text-meta text-muted-foreground">v{latest.version}</span>}
                    {expert.revoked && <span className="ml-2 rounded bg-destructive/10 px-1 text-meta text-destructive">已撤销</span>}
                    {installedVersion && <span className="ml-2 rounded bg-muted px-1 text-meta text-muted-foreground">已安装 v{installedVersion}</span>}
                  </p>
                  <p className="mt-1 text-caption text-muted-foreground">{expert.description || "（无描述）"}</p>
                </div>
                {latest && !expert.revoked && (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    {!installedVersion && (
                      <button
                        disabled={busy !== null}
                        onClick={() => void run(`安装 ${expert.id}`, () => window.agent.installMarketExpert({ sourceId: source.id, expertId: expert.id, version: latest.version }), `${expert.id} 已安装（默认启用）`)}
                        className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-caption hover:bg-accent disabled:opacity-50"
                      >
                        <Download className="size-3" />{busy === `安装 ${expert.id}` ? "安装中…" : `安装 v${latest.version}`}
                      </button>
                    )}
                    {hasUpdate && (
                      <button
                        disabled={busy !== null}
                        onClick={() => void run(`更新 ${expert.id}`, () => window.agent.updateMarketExpert({ sourceId: source.id, expertId: expert.id }), `${expert.id} 已更新到 v${latest.version}`)}
                        className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-caption hover:bg-accent disabled:opacity-50"
                      >
                        <Download className="size-3" />{busy === `更新 ${expert.id}` ? "更新中…" : `更新到 v${latest.version}`}
                      </button>
                    )}
                    {installedVersion && olderVersions.length > 0 && (
                      <div className="flex items-center gap-1">
                        <select
                          value={rollbackTarget[expert.id] ?? olderVersions[0].version}
                          onChange={(event) => setRollbackTarget((prev) => ({ ...prev, [expert.id]: event.target.value }))}
                          className="rounded-md border border-border bg-background px-1.5 py-1 text-meta"
                        >
                          {olderVersions.map((item) => <option key={item.version} value={item.version}>v{item.version}</option>)}
                        </select>
                        <button
                          disabled={busy !== null}
                          onClick={() => void run(`回滚 ${expert.id}`, () => window.agent.rollbackMarketExpert({ expertId: expert.id, version: rollbackTarget[expert.id] ?? olderVersions[0].version }), `${expert.id} 已回滚`)}
                          className={cn("flex items-center gap-1 rounded-md border border-border px-2 py-1 text-caption hover:bg-accent disabled:opacity-50")}
                        >
                          <RotateCcw className="size-3" />回滚
                        </button>
                      </div>
                    )}
                    {installedVersion && (
                      <button
                        disabled={busy !== null}
                        onClick={() => void run(`卸载 ${expert.id}`, () => window.agent.uninstallMarketExpert({ expertId: expert.id }), `${expert.id} 已卸载`)}
                        className="rounded-md p-1.5 text-muted-foreground hover:text-destructive disabled:opacity-50"
                        title="卸载"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {catalog && catalog.experts.length === 0 && (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-body text-muted-foreground">官方目录暂无专家。</p>
        )}
      </div>
    </div>
  );
}
