import { useEffect, useState } from "react";
import { Activity, Keyboard, RefreshCw, Save, Smartphone, Trash2, Upload } from "lucide-react";
import { MobilePairDialog } from "@/components/MobilePairDialog";
import type { RemoteAccessSettings } from "@/lib/runtime-types";

interface Settings {
  updateUrl?: string;
  tools?: { nativeAutoApprove?: boolean; httpAllowedDomains?: string[] };
  remoteAccess?: RemoteAccessSettings;
  logRetentionDays?: number;
  taskRetentionDays?: number;
  memoryRetentionDays?: number;
}

export function SettingsPage({ onOpenStatus, onOpenCommands }: { onOpenStatus: () => void; onOpenCommands: () => void }) {
  const [settings, setSettings] = useState<Settings>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mobilePairingOpen, setMobilePairingOpen] = useState(false);

  useEffect(() => {
    window.agent.getSettings().then((value) => setSettings(value as Settings)).catch((err) => setMessage(String(err)));
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      const patch = {
        updateUrl: settings.updateUrl,
        tools: settings.tools,
        remoteAccess: settings.remoteAccess,
        logRetentionDays: settings.logRetentionDays,
        taskRetentionDays: settings.taskRetentionDays,
        memoryRetentionDays: settings.memoryRetentionDays,
      };
      setSettings(await window.agent.saveSettings(Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))) as Settings);
      if (settings.remoteAccess?.enabled) {
        const remote = await window.agent.configureRemoteAccess(settings.remoteAccess);
        const scheme = remote.scheme ?? "https";
        setMessage(`远程访问已启用：${scheme}://${remote.host === "0.0.0.0" ? "本机局域网 IP" : "127.0.0.1"}:${remote.port}，访问令牌：${remote.token ?? "未返回"}${remote.allowApprovals ? `，审批令牌：${remote.approvalToken ?? "未返回"}` : "，远程审批默认关闭"}${remote.warning ? `。${remote.warning}` : ""}`);
      } else {
        setMessage("设置已保存");
      }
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

  const remote = settings.remoteAccess ?? { enabled: false, host: "127.0.0.1", port: 0, allowApprovals: false };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[820px] space-y-4 px-8 py-6">
        <div><h1 className="text-[17px] font-semibold tracking-tight">设置与数据</h1><p className="mt-1 text-[12.5px] text-muted-foreground">引擎、更新、远程访问和数据保留。</p></div>
        {message && <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px]">{message}</div>}

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-[13.5px] font-semibold">工作台工具</h2>
          <p className="mt-1 text-[12px] text-muted-foreground">项目切换已整合到左侧项目会话树，此处不再提供重复入口。</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button onClick={onOpenCommands} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12px] hover:bg-accent"><Keyboard className="size-3.5" />打开命令面板<span className="font-mono text-[10.5px] text-muted-foreground">Ctrl+K</span></button>
            <button onClick={onOpenStatus} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12px] hover:bg-accent"><Activity className="size-3.5" />查看引擎状态</button>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-[13.5px] font-semibold">更新</h2>
          <label className="mt-3 block text-[11.5px] text-muted-foreground">Generic 更新源 URL<input value={settings.updateUrl ?? ""} onChange={(e) => setSettings((prev) => ({ ...prev, updateUrl: e.target.value }))} placeholder="未配置时关闭更新检查" className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-[12px] outline-none" /></label>
          <button disabled={busy} onClick={() => void run(() => window.agent.checkForUpdates())} className="mt-3 flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12px]"><RefreshCw className="size-3.5" />检查更新</button>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-[13.5px] font-semibold">工具权限</h2>
          <label className="mt-3 flex items-start gap-2 text-[12.5px]"><input type="checkbox" checked={settings.tools?.nativeAutoApprove === true} onChange={(e) => setSettings((prev) => ({ ...prev, tools: { ...(prev.tools ?? {}), nativeAutoApprove: e.target.checked } }))} /><span><span className="block">允许原生 MCP 写操作</span><span className="block text-[11px] text-muted-foreground">开启后 memory_write、task_control、http_request 等高风险工具不再逐次拒绝。请只在信任当前模型与 MCP 配置时启用。</span></span></label>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-[13.5px] font-semibold">远程访问</h2>
          <label className="mt-3 flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={remote.enabled} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, enabled: e.target.checked } }))} />启用局域网任务查看</label>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-[11.5px] text-muted-foreground">监听地址<select value={remote.host} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, host: e.target.value as "127.0.0.1" | "0.0.0.0" } }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"><option value="127.0.0.1">仅本机</option><option value="0.0.0.0">局域网</option></select></label>
            <label className="text-[11.5px] text-muted-foreground">端口<input type="number" value={remote.port} onChange={(e) => setSettings((prev) => ({ ...prev, remoteAccess: { ...remote, port: Number(e.target.value) } }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">公网访问请自行配置 TLS 或 VPN；应用不会自动建立隧道。</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button onClick={() => setMobilePairingOpen(true)} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12px] hover:bg-accent"><Smartphone className="size-3.5" />连接手机</button>
            <span className="text-[11px] text-muted-foreground">在手机上遥控本机执行 Agent 任务（监听地址需为“局域网”）。</span>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-background p-4">
          <h2 className="text-[13.5px] font-semibold">数据治理</h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <label className="text-[11.5px] text-muted-foreground">日志保留天数<input type="number" value={settings.logRetentionDays ?? 30} onChange={(e) => setSettings((prev) => ({ ...prev, logRetentionDays: Number(e.target.value) }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
            <label className="text-[11.5px] text-muted-foreground">任务保留天数<input type="number" value={settings.taskRetentionDays ?? 90} onChange={(e) => setSettings((prev) => ({ ...prev, taskRetentionDays: Number(e.target.value) }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
            <label className="text-[11.5px] text-muted-foreground">记忆保留天数<input type="number" value={settings.memoryRetentionDays ?? 365} onChange={(e) => setSettings((prev) => ({ ...prev, memoryRetentionDays: Number(e.target.value) }))} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" /></label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button disabled={busy} onClick={() => void run(() => window.agent.exportData())} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12px]"><Upload className="size-3.5" />导出数据</button>
            <button disabled={busy} onClick={() => { if (window.confirm("删除全部应用日志？")) void run(() => window.agent.deleteData("logs")); }} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12px] text-destructive"><Trash2 className="size-3.5" />删除日志</button>
          </div>
        </section>

        <button disabled={busy} onClick={() => void save()} className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-[12.5px] text-primary-foreground disabled:opacity-40"><Save className="size-3.5" />保存设置</button>
      </div>
      <MobilePairDialog open={mobilePairingOpen} onClose={() => setMobilePairingOpen(false)} />
    </div>
  );
}
