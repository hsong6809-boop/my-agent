import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Check, Copy, Phone, RefreshCw, Smartphone, Trash2, X } from "lucide-react";
import type { MobileDevice, MobilePairing } from "@/lib/agent";
import { pushEscapeHandler } from "@/lib/escape-stack";

function countdownLabel(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * 连接手机：展示配对二维码与一次性配对码，管理已配对设备。
 * 手机端扫码后输入 6 位配对码完成配对（二维码不含配对码）。
 */
export function MobilePairDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [pairing, setPairing] = useState<MobilePairing | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [devices, setDevices] = useState<MobileDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [allowWrites, setAllowWrites] = useState(false);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // onClose 是父组件的行内箭头函数，identity 每次都变；用 ref 取最新值，
  // 免得 Esc 注册和焦点归还在父组件重渲染时被反复拆装
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const startPairing = useCallback(async (writeAccess = allowWrites) => {
    setBusy(true);
    setError(null);
    try {
      const value = await window.agent.startMobilePairing({ allowWrites: writeAccess });
      setPairing(value);
      setQrDataUrl(await QRCode.toDataURL(value.qr, { margin: 1, width: 224 }));
    } catch (err) {
      setPairing(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [allowWrites]);

  const refreshDevices = useCallback(async () => {
    try {
      const result = await window.agent.listMobileDevices();
      setDevices(result.devices ?? []);
    } catch {
      setDevices([]);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void startPairing();
    void refreshDevices();
  }, [open, startPairing, refreshDevices]);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open || !pairing || pairing.expiresAt > now) return;
    void startPairing();
  }, [open, pairing?.pairId, pairing?.expiresAt, now, startPairing]);

  // Esc 只关这个浮层，不落到底层的「中断任务」；关闭后把焦点还给打开它的按钮
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const release = pushEscapeHandler(() => {
      onCloseRef.current();
      return true;
    });
    const timer = window.setTimeout(() => dialogRef.current?.focus(), 0);
    return () => {
      release();
      window.clearTimeout(timer);
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [open]);

  if (!open) return null;

  const expired = pairing ? pairing.expiresAt <= now : false;

  const copyPairingLink = async () => {
    const text = pairing?.qr;
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        // app:// 等非安全上下文里 navigator.clipboard 可能不可用，退回 textarea
        const area = document.createElement("textarea");
        area.value = text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("复制失败，请手动复制配对链接");
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    try {
      await window.agent.revokeMobileDevice(id);
      await refreshDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="连接手机"
        tabIndex={-1}
        className="w-[640px] max-w-[92vw] overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl outline-none"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <div className="flex items-center gap-2">
            <Smartphone className="size-4" />
            <h2 className="text-title font-semibold">连接手机</h2>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 hover:bg-accent" aria-label="关闭"><X className="size-4" /></button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {error && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-body text-destructive">
              <p>{error}</p>
              <button disabled={busy} onClick={() => void startPairing()} className="mt-1.5 flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-caption hover:bg-accent">
                <RefreshCw className="size-3" />重试
              </button>
            </div>
          )}

          <label className="flex items-start gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-caption">
            <input type="checkbox" checked={allowWrites} disabled={busy} onChange={(event) => {
              const enabled = event.target.checked;
              setAllowWrites(enabled);
              setPairing(null);
              setQrDataUrl(null);
              setError(null);
            }} />
            <span>允许该设备向当前项目会话写入消息（默认关闭）</span>
          </label>
          {!pairing && <button disabled={busy} onClick={() => void startPairing()} className="rounded-lg border border-border px-3 py-1.5 text-caption">生成配对码</button>}

          {pairing ? (
            <div className="flex gap-5">
              <div className="flex flex-col items-center gap-2">
                {qrDataUrl ? (
                  <img src={qrDataUrl} alt="配对二维码" className="size-56 rounded-xl border border-border bg-white p-2" />
                ) : (
                  <div className="grid size-56 place-items-center rounded-xl border border-border text-caption text-muted-foreground">二维码生成中…</div>
                )}
                <span className={`text-caption ${expired ? "text-destructive" : "text-muted-foreground"}`}>
                  {expired ? "已过期，正在刷新…" : `有效期 ${countdownLabel(pairing.expiresAt, now)}`}
                </span>
              </div>
              <div className="flex-1 space-y-3">
                <div>
                  <p className="text-body font-medium">1. 在手机上打开 Lian code，扫描二维码</p>
                  <p className="mt-1 text-caption text-muted-foreground">
                    局域网 {pairing.host}:{pairing.port}
                    {pairing.remoteHost ? ` · 远程 ${pairing.remoteHost}:${pairing.remotePort ?? pairing.port}` : ""}
                  </p>
                </div>
                <div>
                  <p className="text-body font-medium">2. 在手机上输入配对码</p>
                  <div className="mt-1.5 flex items-center gap-3">
                    <span className="rounded-lg border border-border bg-muted/60 px-3 py-1.5 font-mono text-display tracking-[0.35em]">{pairing.code}</span>
                    <button disabled={busy} onClick={() => void startPairing()} className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-caption hover:bg-accent">
                      <RefreshCw className="size-3" />重新生成
                    </button>
                  </div>
                </div>
                <p className="text-caption text-muted-foreground">配对码 2 分钟内有效且只能使用一次。该设备仅授权当前项目，{allowWrites ? "可写入会话消息" : "默认只读"}。{pairing.warning}</p>
                <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-caption font-medium">在外面连接？复制配对链接发到手机</p>
                      <p className="mt-0.5 truncate font-mono text-caption text-muted-foreground">
                        {pairing.remoteHost ? `${pairing.remoteHost}:${pairing.remotePort ?? pairing.port}` : `${pairing.host}:${pairing.port}（局域网）`}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyPairingLink()}
                      className="flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-caption hover:bg-accent"
                    >
                      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                      {copied ? "已复制" : "复制链接"}
                    </button>
                  </div>
                  <p className="mt-1.5 text-caption text-muted-foreground">
                    {pairing.remoteHost
                      ? "手机与电脑需处于同一组网（Tailscale / ZeroTier 等）；粘贴链接后输入上方配对码。"
                      : "在设置里填写「远程 / 组网地址」后，链接会自动带上外网地址。"}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            !error && (
              <div className="grid h-32 place-items-center text-body text-muted-foreground">
                <span className="flex items-center gap-2"><Phone className="size-4" />正在生成配对码…</span>
              </div>
            )
          )}

          <div>
            <div className="flex items-center justify-between">
              <h3 className="text-body font-medium">已配对设备（{devices.length}）</h3>
              <button onClick={() => void refreshDevices()} className="rounded-lg p-1 hover:bg-accent" aria-label="刷新设备列表"><RefreshCw className="size-3.5" /></button>
            </div>
            {devices.length === 0 ? (
              <p className="mt-1.5 text-caption text-muted-foreground">还没有已配对的手机。</p>
            ) : (
              <ul className="mt-1.5 space-y-1.5">
                {devices.map((device) => (
                  <li key={device.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
                    <div>
                      <p className="text-body">{device.name || "未命名设备"}</p>
                      <p className="text-caption text-muted-foreground">{device.id} · {new Date(device.createdAt).toLocaleString("zh-CN")}</p>
                    </div>
                    <button disabled={busy} onClick={() => void revoke(device.id)} className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-caption text-destructive hover:bg-accent">
                      <Trash2 className="size-3" />移除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
