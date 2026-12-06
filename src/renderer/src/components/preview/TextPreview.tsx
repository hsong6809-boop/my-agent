import { useState } from "react";
import { Streamdown } from "streamdown";
import { MARKDOWN_COMPONENTS, MARKDOWN_CONTROLS } from "@/components/CodeBlock";

const MAX_RENDERED_LINES = 2000;

/** markdown 文件预览：复用消息正文的排版，保证读文档和读回复观感一致 */
export function MarkdownPreview({ text }: { text: string }) {
  return (
    <div className="md-body min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <Streamdown components={MARKDOWN_COMPONENTS} controls={MARKDOWN_CONTROLS}>
        {text}
      </Streamdown>
    </div>
  );
}

/** 纯文本 / 代码预览：等宽 + 行号，长文件截断到前 2000 行 */
export function TextPreview({ text, truncated }: { text: string; truncated?: boolean }) {
  const [wrap, setWrap] = useState(true);
  const allLines = text.split("\n");
  const lines = allLines.slice(0, MAX_RENDERED_LINES);
  const clipped = truncated || allLines.length > MAX_RENDERED_LINES;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-1 text-caption text-muted-foreground">
        <button
          onClick={() => setWrap((value) => !value)}
          className="rounded px-1.5 py-0.5 transition-colors hover:bg-accent hover:text-foreground"
        >
          {wrap ? "关闭自动换行" : "开启自动换行"}
        </button>
        <span className="ml-auto font-mono tabular-nums">{allLines.length} 行</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto font-mono text-caption leading-[1.65]">
        <div className="flex min-h-full">
          <div className="shrink-0 select-none border-r border-border/60 bg-muted/30 px-2 py-2 text-right text-muted-2 tabular-nums">
            {lines.map((_, index) => (
              <div key={index}>{index + 1}</div>
            ))}
          </div>
          <div className="min-w-0 flex-1 py-2 pr-3 pl-2">
            {lines.map((line, index) => (
              <div
                key={index}
                className={wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}
              >
                {line || " "}
              </div>
            ))}
          </div>
        </div>
      </div>
      {clipped && (
        <div className="shrink-0 border-t border-border/70 bg-muted/40 px-3 py-1 text-caption text-muted-foreground">
          内容较长，仅显示前 {Math.min(lines.length, MAX_RENDERED_LINES)} 行；用「系统程序打开」查看全文
        </div>
      )}
    </div>
  );
}

/** 分隔文本解析：支持引号包裹、"" 转义，够用且不引依赖 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") {
      field += char;
    }
  }
  if (field || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const MAX_ROWS = 500;
const MAX_COLS = 30;

/** 表格预览：首行表头，sticky 定位，行列都有上限防止卡顿 */
export function GridTable({ rows, label }: { rows: string[][]; label?: string }) {
  if (rows.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-body text-muted-foreground">
        表格为空
      </div>
    );
  }

  const header = rows[0];
  const body = rows.slice(1, MAX_ROWS);
  const columns = Math.min(Math.max(header.length, 1), MAX_COLS);
  const clippedRows = rows.length - 1 > MAX_ROWS;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {label && (
        <div className="shrink-0 border-b border-border/70 px-3 py-1 text-caption text-muted-foreground">
          {label}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-caption">
          <thead className="sticky top-0 z-10">
            <tr>
              {Array.from({ length: columns }, (_, index) => (
                <th
                  key={index}
                  className="border border-border/70 bg-muted px-2 py-1 text-left font-semibold whitespace-nowrap"
                >
                  {header[index] || " "}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, rowIndex) => (
              <tr key={rowIndex} className="odd:bg-muted/20">
                {Array.from({ length: columns }, (_, columnIndex) => (
                  <td
                    key={columnIndex}
                    className="max-w-[240px] truncate border border-border/60 px-2 py-1"
                    title={row[columnIndex] ?? ""}
                  >
                    {row[columnIndex] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {clippedRows && (
        <div className="shrink-0 border-t border-border/70 bg-muted/40 px-3 py-1 text-caption text-muted-foreground">
          仅显示前 {MAX_ROWS} 行
        </div>
      )}
    </div>
  );
}

/** csv / tsv：按扩展名决定分隔符，交给 GridTable 渲染 */
export function CsvPreview({
  text,
  delimiter,
  truncated,
}: {
  text: string;
  delimiter: string;
  truncated?: boolean;
}) {
  const rows = parseDelimited(text, delimiter);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <GridTable rows={rows} />
      {truncated && (
        <div className="shrink-0 border-t border-border/70 bg-muted/40 px-3 py-1 text-caption text-muted-foreground">
          文件较大，仅解析了前部分内容
        </div>
      )}
    </div>
  );
}
