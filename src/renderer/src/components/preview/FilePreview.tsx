import { CsvPreview, MarkdownPreview, TextPreview } from "@/components/preview/TextPreview";
import { SheetPreview } from "@/components/preview/SheetPreview";
import { DocPreview } from "@/components/preview/DocPreview";
import { ImagePreview, PdfPreview } from "@/components/preview/BinaryPreview";
import type { OpenedFile } from "@/lib/types";

/** 按主进程判定出的 kind 分发到具体预览器 */
export function FilePreview({ file }: { file: OpenedFile }) {
  switch (file.kind) {
    case "markdown":
      return <MarkdownPreview text={file.text ?? ""} />;
    case "text":
      return <TextPreview text={file.text ?? ""} truncated={file.truncated} />;
    case "csv":
      return (
        <CsvPreview
          text={file.text ?? ""}
          delimiter={file.mime.includes("tab-separated") ? "\t" : ","}
          truncated={file.truncated}
        />
      );
    case "sheet":
      return <SheetPreview sheets={file.sheets ?? []} truncated={file.truncated} />;
    case "docx":
      return <DocPreview html={file.html ?? ""} />;
    case "pdf":
      return file.previewUrl ? (
        <PdfPreview url={file.previewUrl} />
      ) : (
        <Fallback message="PDF 地址不可用" />
      );
    case "image":
      return file.previewUrl ? (
        <ImagePreview url={file.previewUrl} name={file.name} />
      ) : (
        <Fallback message="图片地址不可用" />
      );
    default:
      return <Fallback message="该文件类型暂不支持预览" />;
  }
}

function Fallback({ message }: { message: string }) {
  return (
    <div className="flex flex-1 items-center justify-center px-4 text-center text-[12.5px] text-muted-foreground">
      {message}
    </div>
  );
}
