import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";

interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

const MAX_LINES = 400;

/**
 * 解析 unified diff。opencode 给的是标准格式：
 *   Index: /path
 *   ===...
 *   --- /path
 *   +++ /path
 *   @@ -0,0 +1,1 @@
 *   +内容
 * 文件头（Index/===/---/+++）丢掉，只留 hunk。
 */
function parseUnifiedDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;

  for (const raw of diff.split("\n")) {
    if (
      raw.startsWith("Index: ") ||
      raw.startsWith("===") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ")
    ) {
      continue;
    }

    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      out.push({ kind: "hunk", text: raw, oldNo: null, newNo: null });
      continue;
    }

    if (raw.startsWith("+")) {
      out.push({ kind: "add", text: raw.slice(1), oldNo: null, newNo: newNo++ });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", text: raw.slice(1), oldNo: oldNo++, newNo: null });
    } else if (raw.startsWith(" ")) {
      out.push({ kind: "ctx", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    } else if (raw === "") {
      // 尾部空行忽略
    } else {
      out.push({ kind: "ctx", text: raw, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return out;
}

export function DiffView({ diff }: { diff: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => parseUnifiedDiff(diff), [diff]);

  const shown = expanded ? lines : lines.slice(0, MAX_LINES);

  return (
    <div className="overflow-hidden rounded-md border border-border bg-background">
      <div className="max-h-[480px] overflow-auto font-mono text-[11.5px] leading-[1.55]">
        {shown.map((line, i) => {
          if (line.kind === "hunk") {
            return (
              <div
                key={i}
                className="select-none bg-muted/60 px-2 py-0.5 text-[10.5px] text-muted-foreground"
              >
                {line.text}
              </div>
            );
          }
          return (
            <div
              key={i}
              className={cn(
                "flex",
                line.kind === "add" && "bg-emerald-500/10 dark:bg-emerald-500/20",
                line.kind === "del" && "bg-rose-500/10 dark:bg-rose-500/20",
              )}
            >
              <span className="w-9 shrink-0 select-none border-r border-border/60 px-1 text-right text-[10px] text-muted-foreground/70 tabular-nums">
                {line.oldNo ?? ""}
              </span>
              <span className="w-9 shrink-0 select-none border-r border-border/60 px-1 text-right text-[10px] text-muted-foreground/70 tabular-nums">
                {line.newNo ?? ""}
              </span>
              <span
                className={cn(
                  "w-4 shrink-0 select-none text-center",
                  line.kind === "add" && "text-emerald-700 dark:text-emerald-400",
                  line.kind === "del" && "text-rose-700 dark:text-rose-400",
                )}
              >
                {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
              </span>
              <span className="whitespace-pre-wrap break-all pr-2">{line.text || " "}</span>
            </div>
          );
        })}
      </div>
      {!expanded && lines.length > MAX_LINES && (
        <button
          onClick={() => setExpanded(true)}
          className="w-full border-t border-border px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent"
        >
          展开剩余 {lines.length - MAX_LINES} 行
        </button>
      )}
    </div>
  );
}
