import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Loader2,
  RotateCw,
  X,
} from "lucide-react";
import { useInspector } from "@/store/inspector";

/** Electron webview 的最小能力集合，渲染层不做 node 侧类型依赖 */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  isLoading(): boolean;
  getWebContentsId(): number;
}

const HOME = "about:blank";

function isNavigable(input: string): boolean {
  const value = input.trim();
  if (!value) return false;
  if (/^(https?|preview|about):/i.test(value)) return true;
  // 用户常直接输域名，这里补成 https
  return /^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(value);
}

function normalizeUrl(input: string): string {
  const value = input.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  return `https://${value}`;
}

/** 内置浏览器：地址栏 + 导航控制 + webview，安全约束在主进程 will-attach-webview 强制 */
export function BrowserPanel() {
  const url = useInspector((s) => s.browser.url);
  const loading = useInspector((s) => s.browser.loading);
  const canGoBack = useInspector((s) => s.browser.canGoBack);
  const canGoForward = useInspector((s) => s.browser.canGoForward);
  const error = useInspector((s) => s.browser.error);
  const patchBrowser = useInspector((s) => s.patchBrowser);

  const viewRef = useRef<WebviewElement | null>(null);
  const [draft, setDraft] = useState(url);
  // webview 只在首次有地址时挂载，之后切换地址一律走 loadURL，避免重挂载丢状态
  const [mounted, setMounted] = useState(Boolean(url));
  const initialUrlRef = useRef(url);
  const readyRef = useRef(false);

  useEffect(() => {
    if (url) setDraft(url);
  }, [url]);

  useEffect(() => {
    if (url && !mounted) {
      initialUrlRef.current = url;
      setMounted(true);
    }
  }, [url, mounted]);

  // webview 只在挂载时读 src，后续导航统一走 loadURL
  useEffect(() => {
    if (!readyRef.current) return;
    const view = viewRef.current;
    if (!view || !url) return;
    try {
      if (view.getURL() !== url) void view.loadURL(url).catch(() => {});
    } catch {
      /* 未就绪时忽略 */
    }
  }, [url]);

  useEffect(() => {
    if (!mounted) return;
    const view = viewRef.current;
    if (!view) return;

    const sync = (title?: string) => {
      try {
        const current = view.getURL();
        // about:blank 是初始占位，不能反过来覆盖用户刚输入的地址
        if (!current || current === HOME) return;
        patchBrowser({
          url: current,
          title: title ?? view.getTitle() ?? "",
          canGoBack: view.canGoBack(),
          canGoForward: view.canGoForward(),
        });
      } catch {
        /* 导航过程中偶发读取失败，忽略 */
      }
    };
    const onStart = () => patchBrowser({ loading: true, error: null });
    const onStop = () => {
      patchBrowser({ loading: false });
      sync();
    };
    const onReady = () => {
      readyRef.current = true;
      try {
        void window.agent.attachBrowser(view.getWebContentsId()).catch(() => {});
      } catch {
        /* webview 尚未就绪 */
      }
      sync();
    };
    const onFail = (event: Event) => {
      const detail = event as Event & { errorCode?: number; errorDescription?: string; validatedURL?: string };
      // -3 是 AbortError，导航被新请求打断，不算失败
      if (detail.errorCode === -3) return;
      patchBrowser({
        loading: false,
        error: `${detail.errorDescription ?? "页面加载失败"}${detail.validatedURL ? `（${detail.validatedURL}）` : ""}`,
      });
    };
    const onTitle = (event: Event) => {
      const detail = event as Event & { title?: string };
      sync(detail.title);
    };
    const onNavigate = () => {
      // 加载中的 did-navigate 可能是旧页面收尾，交给 did-stop-loading 统一回写，
      // 否则会盖掉用户刚回车的新地址
      if (view.isLoading()) return;
      sync();
    };

    view.addEventListener("did-start-loading", onStart);
    view.addEventListener("did-stop-loading", onStop);
    view.addEventListener("did-navigate", onNavigate);
    view.addEventListener("did-navigate-in-page", onNavigate);
    view.addEventListener("did-fail-load", onFail as EventListener);
    view.addEventListener("dom-ready", onReady);
    view.addEventListener("page-title-updated", onTitle);

    return () => {
      view.removeEventListener("did-start-loading", onStart);
      view.removeEventListener("did-stop-loading", onStop);
      view.removeEventListener("did-navigate", onNavigate);
      view.removeEventListener("did-navigate-in-page", onNavigate);
      view.removeEventListener("did-fail-load", onFail as EventListener);
      view.removeEventListener("dom-ready", onReady);
      view.removeEventListener("page-title-updated", onTitle);
    };
  }, [patchBrowser, mounted]);

  const go = (input: string) => {
    if (!isNavigable(input)) {
      patchBrowser({ error: "请输入有效的网址，例如 example.com" });
      return;
    }
    const next = normalizeUrl(input);
    setDraft(next);
    patchBrowser({ url: next, error: null });
  };

  const openExternal = () => {
    if (url && /^https?:/i.test(url)) void window.agent.openExternal(url);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-border/70 px-1.5 py-1">
        <button
          onClick={() => viewRef.current?.goBack()}
          disabled={!canGoBack}
          title="后退"
          aria-label="后退"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-30"
        >
          <ArrowLeft className="size-3.5" />
        </button>
        <button
          onClick={() => viewRef.current?.goForward()}
          disabled={!canGoForward}
          title="前进"
          aria-label="前进"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-30"
        >
          <ArrowRight className="size-3.5" />
        </button>
        <button
          onClick={() => (loading ? viewRef.current?.stop() : viewRef.current?.reload())}
          title={loading ? "停止加载" : "刷新"}
          aria-label={loading ? "停止加载" : "刷新"}
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {loading ? <X className="size-3.5" /> : <RotateCw className="size-3.5" />}
        </button>

        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            go(draft);
          }}
        >
          <div className="relative">
            <Globe className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="输入网址后回车"
              aria-label="地址栏"
              spellCheck={false}
              className="w-full rounded-md border border-border bg-background py-1 pr-6 pl-7 font-mono text-[11.5px] outline-none focus:border-brand/45"
            />
            {loading && (
              <Loader2 className="absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 animate-spin text-muted-foreground" />
            )}
          </div>
        </form>

        <button
          onClick={openExternal}
          disabled={!/^https?:/i.test(url)}
          title="在系统浏览器打开"
          aria-label="在系统浏览器打开"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-30"
        >
          <ExternalLink className="size-3.5" />
        </button>
      </div>

      {error && (
        <div className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-3 py-1.5 text-[11.5px] text-destructive">
          {error}
        </div>
      )}

      <div className="relative min-h-0 flex-1 bg-white">
        {mounted ? (
          <webview
            ref={(node) => {
              viewRef.current = (node as unknown as WebviewElement) ?? null;
            }}
            src={initialUrlRef.current || HOME}
            partition="persist:browser"
            className="absolute inset-0 h-full w-full"
          />
        ) : null}
        {!url && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-background px-6 text-center">
            <Globe className="size-6 text-muted-foreground/50" />
            <p className="text-[12.5px] text-muted-foreground">在上方输入网址开始浏览</p>
            <p className="text-[11px] text-muted-foreground/70">
              会话里的链接点击后会直接出现在这里
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
