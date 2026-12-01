import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CircleDashed, Check, Loader2, RotateCcw, SkipForward, X } from "lucide-react";
import { useApp } from "@/store/app-store";
import type { StartupSnapshot } from "@/lib/agent";
import { cn } from "@/lib/utils";

const PHASE_LABEL: Record<string, string> = {
  "local.bootstrap": "初始化本地服务",
  "engine.start": "启动引擎",
  "engine.contract": "校验引擎契约",
  "services.native": "注册原生 MCP",
  "engine.rebind": "重新绑定引擎",
  "remote.optional": "远程访问（可选）",
  "workspace.projects": "加载项目",
  "workspace.catalog": "加载模型目录",
  "workspace.sessions": "加载会话索引",
  "workspace.session": "恢复当前会话",
  ready: "准备完成",
};

const PHASE_HINT: Record<string, string> = {
  "local.bootstrap": "注册表、任务与记忆存储",
  "engine.start": "第一代 sidecar 就绪",
  "engine.contract": "版本与 provider/config 契约",
  "services.native": "调度器与 MCP 服务",
  "engine.rebind": "注入 MCP 后再次就绪",
  "remote.optional": "远程网关与局域网发现",
  "workspace.projects": "项目列表",
  "workspace.catalog": "providers 与默认模型",
  "workspace.sessions": "会话索引",
  "workspace.session": "当前会话快照",
  ready: "进入主界面",
};

function activeStatus(status: StartupSnapshot["status"] | undefined): boolean {
  // 协调器在阶段执行期间把顶层 snapshot.status 置为 "running"，开始时为 "pending"
  return status === "pending" || status === "running";
}

/** 阶段状态图标：只做透明度/旋转，reduced-motion 下停掉循环动画 */
function PhaseIcon({ status }: { status: string }) {
  if (status === "succeeded") return <Check className="size-3.5 text-emerald-500" />;
  if (status === "failed") return <X className="size-3.5 text-destructive" />;
  if (status === "degraded") return <AlertTriangle className="size-3.5 text-amber-500" />;
  if (status === "skipped") return <SkipForward className="size-3.5 text-muted-foreground/60" />;
  if (status === "running") return <Loader2 className="size-3.5 animate-spin text-brand motion-reduce:animate-none" />;
  return <CircleDashed className="size-3.5 text-muted-foreground/40" />;
}

/**
 * 启动进度面板：真实阶段事件驱动（app.startup），不用假百分比。
 * 只替换主内容区，不做全屏遮罩；成功由外层 boot 流程切换走。
 */
export function StartupPanel() {
  const bootError = useApp((s) => s.bootError);
  const [snapshot, setSnapshot] = useState<StartupSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const bootKickRef = useRef(false);

  // 初始快照（事件可能早于面板挂载）+ 订阅 app.startup 事件
  useEffect(() => {
    void (window.agent.startupStatus?.() ?? Promise.resolve(null)).then((value) => {
      if (value) setSnapshot((current) => current ?? value);
    }).catch(() => {});
    return window.agent.onEvent((payload) => {
      const event = (payload as { properties?: { event?: { type?: string; properties?: StartupSnapshot } } })
        ?.properties?.event;
      if (event?.type !== "app.startup" || !event.properties) return;
      const incoming = event.properties;
      // 重试后 seq 从 1 重新开始：必须同时比较 attemptId，否则新 attempt 的事件会被旧快照丢弃
      setSnapshot((current) => (
        current
        && current.attemptId === incoming.attemptId
        && incoming.seq <= current.seq
          ? current
          : incoming
      ));
    });
  }, []);

  // 秒数最多 1Hz；只在运行中走时钟
  const running = activeStatus(snapshot?.status);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  // 仅在“上次 boot 已因启动失败返回”时补一次 boot；正常启动由 App 的首个 boot() 完成，避免双跑
  useEffect(() => {
    if (snapshot?.status !== "succeeded" || bootKickRef.current) return;
    const state = useApp.getState();
    if (state.booted || !state.bootError) return;
    bootKickRef.current = true;
    void state.boot();
  }, [snapshot?.status]);

  const retry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      const value = await window.agent.retryStartup?.();
      if (value) setSnapshot(value);
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  };

  const phases = snapshot?.phases ?? [];
  const failed = snapshot?.status === "failed" || Boolean(bootError);
  const error = snapshot?.error ?? (bootError ? { code: "BOOT_FAILED", message: bootError, retryable: true } : null);
  const elapsedMs = snapshot?.startedAt ? Math.max(0, now - snapshot.startedAt) : 0;
  const seconds = Math.floor(elapsedMs / 1000);
  const deadlineSeconds = snapshot?.deadlineAt && snapshot.startedAt ? Math.round((snapshot.deadlineAt - snapshot.startedAt) / 1000) : null;

  return (
    <div className="flex flex-1 items-center justify-center px-6 py-10">
      <div className="w-full max-w-[440px]">
        <div className="mb-5 flex items-baseline justify-between gap-3">
          <div>
            <p className="text-[15px] font-semibold tracking-tight">Lian code 正在启动</p>
            <p className="mt-1 text-[12px] text-muted-foreground">
              {failed
                ? "启动未完成，可查看错误后重试"
                : snapshot?.status === "succeeded"
                  ? "启动完成，正在进入主界面…"
                  : "按真实阶段推进，不做模拟进度"}
            </p>
          </div>
          <div className="shrink-0 text-right text-[11.5px] text-muted-foreground">
            {snapshot?.attemptId ? <p>attempt {snapshot.attemptId.slice(0, 8)}</p> : null}
            <p>{snapshot?.startedAt ? `已用 ${seconds}s` : "等待阶段事件"}{deadlineSeconds ? ` / 超时 ${deadlineSeconds}s` : ""}</p>
          </div>
        </div>

        <ol className="space-y-1.5">
          {phases.length === 0 && (
            <li className="flex items-center gap-2 rounded-lg border border-border/60 px-3 py-2 text-[12.5px] text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
              等待主进程阶段事件…
            </li>
          )}
          {phases.map((phase) => (
            <li
              key={phase.phase}
              className={cn(
                "flex items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors duration-150 motion-reduce:transition-none",
                phase.status === "running" && "border-brand/40 bg-brand/5",
                phase.status === "failed" && "border-destructive/40 bg-destructive/5",
                phase.status === "degraded" && "border-amber-500/30 bg-amber-500/5",
                phase.status !== "running" && phase.status !== "failed" && phase.status !== "degraded" && "border-border/60",
              )}
            >
              <span className="mt-0.5 shrink-0"><PhaseIcon status={phase.status} /></span>
              <span className="min-w-0 flex-1">
                <span className={cn(
                  "block text-[12.5px]",
                  phase.status === "pending" && "text-muted-foreground/70",
                  phase.status === "skipped" && "text-muted-foreground/60 line-through",
                )}>
                  {PHASE_LABEL[phase.phase] ?? phase.phase}
                  <span className="ml-2 font-mono text-[10px] text-muted-foreground/60">{phase.phase}</span>
                </span>
                {phase.status === "running" && PHASE_HINT[phase.phase] && (
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">{PHASE_HINT[phase.phase]}</span>
                )}
                {phase.error && (
                  <span className="mt-0.5 block text-[11px] text-destructive">{phase.error.message}</span>
                )}
              </span>
              {phase.status === "degraded" && <span className="shrink-0 text-[10.5px] text-amber-600">已降级</span>}
            </li>
          ))}
        </ol>

        {(failed || error) && error && (
          <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5">
            <p className="text-[12px] font-medium text-destructive">{error.code}</p>
            <p className="mt-0.5 break-words text-[12px] text-destructive/90">{error.message}</p>
            <div className="mt-2 flex items-center gap-2">
              <button
                onClick={() => void retry()}
                disabled={retrying || running}
                className="flex items-center gap-1.5 rounded-md border border-destructive/40 px-2.5 py-1 text-[11.5px] text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
              >
                <RotateCcw className={cn("size-3", retrying && "animate-spin motion-reduce:animate-none")} />
                {retrying ? "重试中…" : "重试启动"}
              </button>
              {error.retryable === false && <span className="text-[11px] text-muted-foreground">该错误不可自动恢复，请检查配置</span>}
            </div>
            {retryError && <p className="mt-1.5 text-[11px] text-destructive/90">{retryError}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
