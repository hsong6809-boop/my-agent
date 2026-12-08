import { useEffect, useState } from "react";
import { Activity, Eye, EyeOff, Keyboard, RefreshCw, Save, Smartphone, Trash2, Upload } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MobilePairDialog } from "@/components/MobilePairDialog";

interface Settings {
  updateUrl?: string;
  tools?: { nativeAutoApprove?: boolean; httpAllowedDomains?: string[] };
  remoteAccess?: { enabled: boolean; host: "127.0.0.1" | "0.0.0.0"; port: number; remoteHost?: string; detectedRemoteHosts?: string[]; allowApprovals: boolean; tokenConfigured?: boolean; approvalTokenConfigured?: boolean };
  logRetentionDays?: number;
  taskRetentionDays?: number;
  memoryRetentionDays?: number;
}

export function SettingsPage({ onOpenStatus, onOpenCommands }: { onOpenStatus: () => void; onOpenCommands: () => void }) {
  const [settings, setSettings] = useState<Settings>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mobilePairingOpen, setMobilePairingOpen] = useState(false);
  const [confirmDeleteLogs, setConfirmDeleteLogs] = useState(false);
  const [showRemoteToken, setShowRemoteToken] = useState(false);
  const [remoteToken, setRemoteToken] = useState<string | null>(null);
  const remote = settings.remoteAccess ?? { enabled: false, host: "127.0.0.1" as const, port: 0, remoteHost: "", allowApprovals: false };

  useEffect(() => {
    window.agent.getSettings().then((value) => setSettings(value as Settings)).catch((err) => setMessage(String(err)));
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      const patch = {
        updateUrl: settings.updateUrl,
        tools: settings.tools,
        logRetentionDays: settings.logRetentionDays,
        taskRetentionDays: settings.taskRetentionDays,
        memoryRetentionDays: settings.memoryRetentionDays,
      };
      const saved = await window.agent.saveSettings(Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))) as Settings;
      setSettings(saved);
      setMessage("设置已保存。远程访问配置请使用下方单独操作。");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const configureRemote = async () => {
    setBusy(true);
    try {
      const result = await window.agent.configureRemoteAccess({
        enabled: remote.enabled,
        host: remote.host,
        port: remote.port,
        remoteHost: remote.remoteHost ?? "",
        allowApprovals: remote.allowApprovals,
      });
      setSettings((previous) => ({
        ...previous,
        remoteAccess: {
          ...result,
          token: undefined,
          approvalToken: undefined,
          tokenConfigured: Boolean(result.token),
          approvalTokenConfigured: Boolean(result.approvalToken),
        },
      }));
      setRemoteToken(result.token ? `${result.token}${result.approvalToken ? `\n审批令牌：${result.approvalToken}` : ""}` : null);
      setShowRemoteToken(Boolean(result.token));
      setMessage(`远程访问已${result.enabled ? "启用" : "关闭"}。${result.token ? "新访问令牌仅本次显示，请立即保存。" : ""}${result.warning ? ` ${result.warning}` : ""}`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try { await action(); setMessage("操作完成"); }
    catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!showRemoteToken) return;
    const timer = window.setTimeout(() => {
      setShowRemoteToken(false);
      setRemoteToken(null);
    }, 60_000);
    return () => window.clearTimeout(timer);
  }, [showRemoteToken, remoteToken]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[820px] space-y-4 px-8 py-6">
        <div><h1 className="text-display font-semibold tracking-tight">设置与数据</h1><p className="mt-1 text-body text-muted-foreground">引擎、更新、远程访问和数据保留。</p></div>
        {message && <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-body">{message}</div>}

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-body font-semibold">工作台工具</h2>
          <p className="mt-1 text-caption text-muted-foreground">项目切换已整合到左侧项目会话树，此处不再提供重复入口。</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button onClick={onOpenCommands} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-caption hover:bg-accent"><Keyboard className="size-3.5" />打开命令面板<span className="font-mono text-meta text-muted-foreground">Ctrl+K</span></button>
            <button onClick={onOpenStatus} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-caption hover:bg-accent"><Activity className="size-3.5" />查看引擎状态</button>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-body font-semibold">更新</h2>
          <label className="mt-3 block text-caption text-muted-foreground">Generic 更新源 URL<input value={settings.updateUrl ?? ""} onChange={(e) => setSettings((prev) => ({ ...prev, updateUrl: e.target.value }))} placeholder="未配置时关闭更新检查" className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption outline-none" /></label>
          <button disabled={busy} onClick={() => void run(() => window.agent.checkForUpdates())} className="mt-3 flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-caption"><RefreshCw className="size-3.5" />检查更新</button>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-body font-semibold">工具权限</h2>
          <label className="mt-3 flex items-start gap-2 text-body"><input type="checkbox" checked={settings.tools?.nativeAutoApprove === true} onChange={(e) => setSettings((prev) => ({ ...prev, tools: { ...(prev.tools ?? {}), nativeAutoApprove: e.target.checked } }))} /><span><span className="block">允许原生 MCP 写操作</span><span className="block text-caption text-muted-foreground">开启后 memory_write、task_control、http_request 等高风险工具不再逐次拒绝。请只在信任当前模型与 MCP 配置时启用。</span></span></label>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-body font-semibold">远程访问</h2>
          <label className="mt-3 flex items-center gap-2 text-body"><input type="checkbox" checked={remote.enabled} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, enabled: e.target.checked } }))} />启用局域网任务查看</label>
          <label className="mt-3 flex items-start gap-2 text-body"><input type="checkbox" checked={remote.allowApprovals === true} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, allowApprovals: e.target.checked } }))} /><span>允许已配对手机远程审批<span className="block text-caption text-muted-foreground">开启后手机端可批准/拒绝工具权限申请与自主任务决策，关闭时只能查看执行过程。变更后需重新配对已连接的手机。</span></span></label>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-caption text-muted-foreground">监听地址<select value={remote.host} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, host: e.target.value as "127.0.0.1" | "0.0.0.0" } }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"><option value="127.0.0.1">仅本机</option><option value="0.0.0.0">局域网</option></select></label>
            <label className="text-caption text-muted-foreground">端口<input type="number" value={remote.port} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, port: Number(e.target.value) } }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
          </div>
          <label className="mt-3 block text-caption text-muted-foreground">远程 / 组网地址（可选）
            <input value={remote.remoteHost ?? ""} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, remoteHost: e.target.value } }))} placeholder="例如 100.101.102.103 或 my-pc.tailxxxx.ts.net" className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-caption outline-none" />
          </label>
          {Boolean(remote.detectedRemoteHosts?.length) && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
              <span>检测到组网地址：</span>
              {(remote.detectedRemoteHosts ?? []).map((host) => (
                <button key={host} type="button" onClick={() => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, remoteHost: host } }))} className="rounded border border-border px-2 py-0.5 font-mono hover:bg-accent">{host}</button>
              ))}
            </div>
          )}
          <p className="mt-2 text-caption text-muted-foreground">在外网使用时，手机和电脑需加入同一 Tailscale / ZeroTier 等组网，并填入电脑在该组网中的地址；二维码会自动附带。不要为此把端口映射到公网。新手机默认只读并限制到当前项目。</p>
          {remote.tokenConfigured && <div className="mt-3 flex items-center gap-2 text-caption text-muted-foreground"><span>访问令牌已加密保存</span><button type="button" disabled={!remoteToken} onClick={() => setShowRemoteToken((value) => !value)} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1"><Eye className="size-3" />显示本次新生成令牌</button>{showRemoteToken && <button type="button" onClick={() => { setShowRemoteToken(false); setRemoteToken(null); }} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1"><EyeOff className="size-3" />隐藏</button>}</div>}
          {showRemoteToken && remoteToken && <pre className="mt-2 select-all overflow-auto rounded border border-border bg-muted/40 p-2 text-caption">{remoteToken}</pre>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button disabled={busy} onClick={() => void configureRemote()} className="rounded-lg border border-border px-3 py-1.5 text-caption">单独应用远程访问设置</button>
            <button disabled={!remote.enabled || remote.host !== "0.0.0.0"} onClick={() => setMobilePairingOpen(true)} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-caption hover:bg-accent disabled:opacity-40"><Smartphone className="size-3.5" />连接手机</button>
            <span className="text-caption text-muted-foreground">在手机上遥控本机执行 Agent 任务（监听地址需为“局域网”）。</span>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-body font-semibold">数据治理</h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <label className="text-caption text-muted-foreground">日志保留天数<input type="number" value={settings.logRetentionDays ?? 30} onChange={(e) => setSettings((prev) => ({ ...prev, logRetentionDays: Number(e.target.value) }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
            <label className="text-caption text-muted-foreground">任务保留天数<input type="number" value={settings.taskRetentionDays ?? 90} onChange={(e) => setSettings((prev) => ({ ...prev, taskRetentionDays: Number(e.target.value) }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
            <label className="text-caption text-muted-foreground">记忆保留天数<input type="number" value={settings.memoryRetentionDays ?? 365} onChange={(e) => setSettings((prev) => ({ ...prev, memoryRetentionDays: Number(e.target.value) }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button disabled={busy} onClick={() => void run(() => window.agent.exportData())} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-caption"><Upload className="size-3.5" />导出数据</button>
            <button disabled={busy} onClick={() => setConfirmDeleteLogs(true)} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-caption text-destructive"><Trash2 className="size-3.5" />删除日志</button>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-body font-semibold">关于</h2>
          <p className="mt-2 text-caption text-muted-foreground">本应用使用 MiSans 字体（小米科技有限责任公司）</p>
        </section>

        <button disabled={busy} onClick={() => void save()} className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-body text-primary-foreground disabled:opacity-40"><Save className="size-3.5" />保存设置</button>
      </div>
      <MobilePairDialog open={mobilePairingOpen} onClose={() => setMobilePairingOpen(false)} />
      <ConfirmDialog
        open={confirmDeleteLogs}
        tone="danger"
        title="删除全部应用日志？"
        description="本机日志文件会被永久删除，最近的引擎与任务执行记录无法再回溯，且不能撤销。设置与项目数据不受影响。"
        confirmLabel="删除日志"
        onConfirm={() => { setConfirmDeleteLogs(false); void run(() => window.agent.deleteData("logs")); }}
        onCancel={() => setConfirmDeleteLogs(false)}
      />
    </div>
  );
}
