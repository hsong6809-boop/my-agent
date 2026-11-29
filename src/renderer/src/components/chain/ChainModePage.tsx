import { useEffect } from "react";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { useChains } from "@/store/chain-store";
import { ChainLibraryView } from "./ChainLibraryView";
import { DesignWorkspace } from "./DesignWorkspace";
import { RunWorkspace } from "./RunWorkspace";
import { RunListView } from "./RunListView";

export function ChainModePage() {
  const view = useChains((state) => state.view);
  const loading = useChains((state) => state.loading);
  const error = useChains((state) => state.error);
  const notice = useChains((state) => state.notice);
  const clearNotice = useChains((state) => state.clearNotice);
  const loadLibrary = useChains((state) => state.loadLibrary);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {error && (
        <div role="alert" className="flex items-start gap-2 border-b border-destructive/20 bg-destructive/5 px-4 py-2 text-[12.5px] text-destructive">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="flex items-start gap-2 border-b border-emerald-500/20 bg-emerald-500/5 px-4 py-2 text-[12.5px] text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{notice}</span>
          <button onClick={clearNotice} aria-label="关闭提示" className="rounded p-0.5 hover:bg-emerald-500/10">
            <X className="size-3.5" />
          </button>
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        {view === "library" && <ChainLibraryView />}
        {view === "design" && <DesignWorkspace />}
        {view === "run" && <RunWorkspace />}
        {view === "runs" && <RunListView />}
        {loading && (
          <div className="pointer-events-none absolute right-3 top-3 z-20 rounded-md border border-border bg-background/95 px-2.5 py-1.5 text-[11.5px] text-muted-foreground shadow-sm">
            正在同步链路…
          </div>
        )}
      </div>
    </div>
  );
}
