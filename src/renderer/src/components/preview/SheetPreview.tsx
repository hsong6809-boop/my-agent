import { useState } from "react";
import { GridTable } from "@/components/preview/TextPreview";
import type { SheetData } from "@/lib/types";

/** xlsx 预览：多 sheet 时顶部切换，数据已由主进程解析成二维数组 */
export function SheetPreview({ sheets, truncated }: { sheets: SheetData[]; truncated?: boolean }) {
  const [active, setActive] = useState(0);
  const sheet = sheets[active];

  if (!sheets.length) {
    return (
      <div className="flex flex-1 items-center justify-center text-[12.5px] text-muted-foreground">
        工作簿为空
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sheets.length > 1 && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/70 px-2 py-1">
          {sheets.map((item, index) => (
            <button
              key={`${item.name}-${index}`}
              onClick={() => setActive(index)}
              className={
                index === active
                  ? "shrink-0 rounded bg-accent px-2 py-0.5 text-[11.5px] font-medium text-foreground"
                  : "shrink-0 rounded px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              }
            >
              {item.name}
            </button>
          ))}
        </div>
      )}
      <GridTable rows={sheet?.rows ?? []} label={sheet ? `${sheet.name} · ${sheet.rows.length} 行` : undefined} />
      {truncated && (
        <div className="shrink-0 border-t border-border/70 bg-muted/40 px-3 py-1 text-[11px] text-muted-foreground">
          工作簿较大，仅解析了前几个 sheet
        </div>
      )}
    </div>
  );
}
