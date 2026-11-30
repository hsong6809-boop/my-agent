import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ExternalLink,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  RefreshCw,
  Search,
} from "lucide-react";
import { useApp } from "@/store/app-store";
import { useInspector } from "@/store/inspector";
import { FilePreview } from "@/components/preview/FilePreview";
import type { OpenedFile, RecentFile } from "@/lib/types";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"]);
const SHEET_EXT = new Set(["xlsx", "xls", "xlsm", "ods", "csv", "tsv"]);
const CODE_EXT = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "go", "rs", "java", "kt",
  "c", "h", "cpp", "hpp", "cs", "php", "sh", "ps1", "sql", "html", "css", "json",
]);

function iconFor(ext: string) {
  if (IMAGE_EXT.has(ext)) return FileImage;
  if (SHEET_EXT.has(ext)) return FileSpreadsheet;
  if (CODE_EXT.has(ext)) return FileCode2;
  return FileText;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 文件面板：最近文件列表 + 预览，路径全部相对项目根 */
export function FilesPanel() {
  const projectDir = useApp((s) => s.projectDir);
  const activeFile = useInspector((s) => s.activeFile);
  const openFile = useInspector((s) => s.openFile);
  const closeFile = useInspector((s) => s.closeFile);

  const [files, setFiles] = useState<RecentFile[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [preview, setPreview] = useState<OpenedFile | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setListLoading(true);
    setListError(null);
    try {
      const list = await window.agent.listRecentFiles(12);
      setFiles(Array.isArray(list) ? list : []);
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList, projectDir]);

  useEffect(() => {
    if (!activeFile) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let alive = true;
    setPreviewLoading(true);
    setPreviewError(null);
    void window.agent
      .openFile(activeFile)
      .then((result) => {
        if (!alive) return;
        if (!result.ok || !result.file) {
          setPreview(null);
          setPreviewError(
            typeof result.data === "string" ? result.data : "预览失败，可能是文件已被移动或格式不支持",
          );
          return;
        }
        setPreview(result.file);
      })
      .catch((error) => {
        if (alive) setPreviewError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (alive) setPreviewLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [activeFile, projectDir]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return files;
    return files.filter(
      (file) =>
        file.name.toLowerCase().includes(keyword) || file.path.toLowerCase().includes(keyword),
    );
  }, [files, query]);

  const openExternal = async () => {
    if (!preview) return;
    setExternalError(null);
    try {
      await window.agent.openFileExternal(preview.path);
    } catch (error) {
      setExternalError(error instanceof Error ? error.message : String(error));
    }
  };

  if (activeFile) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-start gap-1.5 border-b border-border/70 px-2 py-1.5">
          <button
            onClick={closeFile}
            title="返回文件列表"
            aria-label="返回文件列表"
            className="mt-0.5 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12.5px] font-medium">{preview?.name ?? activeFile}</div>
            <div className="truncate font-mono text-[10.5px] text-muted-foreground">
              {preview?.dir || "项目根目录"}
              {preview ? ` · ${formatSize(preview.size)}` : ""}
            </div>
          </div>
          <button
            onClick={() => void openExternal()}
            disabled={!preview}
            title="用系统程序打开"
            aria-label="用系统程序打开"
            className="mt-0.5 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <ExternalLink className="size-3.5" />
          </button>
          <button
            onClick={() => activeFile && openFile(activeFile)}
            title="重新加载"
            aria-label="重新加载"
            className="mt-0.5 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className={previewLoading ? "size-3.5 animate-spin" : "size-3.5"} />
          </button>
        </div>

        {previewError && (
          <div className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-[12px] text-destructive">
            {previewError}
          </div>
        )}
        {externalError && (
          <div className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-[12px] text-destructive">
            系统打开失败：{externalError}
          </div>
        )}
        {preview ? (
          <FilePreview file={preview} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-4 text-center text-[12.5px] text-muted-foreground">
            {previewLoading ? "正在加载预览…" : "没有可显示的内容"}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/70 px-2 py-1.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="过滤文件名…"
            aria-label="过滤文件"
            className="w-full rounded-md border border-border bg-background py-1 pr-2 pl-7 text-[12px] outline-none focus:border-brand/45"
          />
        </div>
        <button
          onClick={() => void loadList()}
          title="刷新列表"
          aria-label="刷新列表"
          className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <RefreshCw className={listLoading ? "size-3.5 animate-spin" : "size-3.5"} />
        </button>
      </div>

      {listError && (
        <div className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-[12px] text-destructive">
          列表加载失败：{listError}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
        {filtered.length === 0 && !listLoading && (
          <div className="px-2 py-4 text-center text-[12.5px] text-muted-foreground">
            {files.length === 0 ? "项目内没有可预览的文件" : "没有匹配的文件"}
          </div>
        )}
        {filtered.map((file) => {
          const Icon = iconFor(file.ext);
          return (
            <button
              key={file.path}
              onClick={() => openFile(file.path)}
              title={file.path}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/70"
            >
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px]">{file.name}</span>
                <span className="block truncate font-mono text-[10.5px] text-muted-foreground">
                  {file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "项目根目录"}
                </span>
              </span>
              <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground/70">
                {formatSize(file.size)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
