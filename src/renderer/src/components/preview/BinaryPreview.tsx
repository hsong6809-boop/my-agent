import { useState } from "react";

/** pdf 预览：交给 Chromium 内置 PDF 查看器，preview:// 提供文件流并支持 Range */
export function PdfPreview({ url }: { url: string }) {
  return (
    <iframe
      title="PDF 预览"
      src={url}
      className="min-h-0 flex-1 border-0 bg-muted/20"
    />
  );
}

/** 图片预览：默认按容器缩放，点击切换原始尺寸看细节 */
export function ImagePreview({ url, name }: { url: string; name: string }) {
  const [actualSize, setActualSize] = useState(false);
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/20 p-2">
      <img
        src={url}
        alt={name}
        onClick={() => setActualSize((value) => !value)}
        title={actualSize ? "点击缩放到容器大小" : "点击查看原始尺寸"}
        className={
          actualSize
            ? "max-w-none cursor-zoom-out"
            : "max-h-full max-w-full cursor-zoom-in object-contain"
        }
      />
    </div>
  );
}
