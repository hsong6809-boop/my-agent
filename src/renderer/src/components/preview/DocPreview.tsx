const DOC_STYLE = `
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 16px 18px;
      font: 14px/1.75 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      color: #1a1a1a;
      background: #fff;
      word-wrap: break-word;
    }
    h1, h2, h3, h4 { line-height: 1.35; margin: 1.1em 0 .5em; }
    h1 { font-size: 1.5em; }
    h2 { font-size: 1.28em; }
    h3 { font-size: 1.1em; }
    p { margin: .6em 0; }
    table { border-collapse: collapse; width: 100%; font-size: .94em; }
    td, th { border: 1px solid #d4d4d4; padding: 6px 9px; text-align: left; }
    th { background: #f4f4f4; }
    img { max-width: 100%; height: auto; }
    ul, ol { padding-left: 1.5em; }
    pre { background: #f5f5f5; border-radius: 6px; padding: 10px; overflow-x: auto; }
    blockquote { border-left: 3px solid #d4d4d4; margin: 1em 0; padding-left: 12px; color: #555; }
    @media (prefers-color-scheme: dark) {
      body { color: #e6e6e6; background: #1d1d1d; }
      td, th { border-color: #3d3d3d; }
      th { background: #262626; }
      pre { background: #262626; }
      blockquote { border-color: #3d3d3d; color: #aaa; }
    }
  </style>
`;

/**
 * docx 预览：主进程把文档转成 HTML，这里放进 sandbox iframe。
 * sandbox 留空表示禁止脚本、表单、同源，样式与脚本都不会影响主界面。
 */
export function DocPreview({ html }: { html: string }) {
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8" />${DOC_STYLE}</head><body>${html}</body></html>`;
  return (
    <iframe
      title="文档预览"
      sandbox=""
      srcDoc={srcDoc}
      className="min-h-0 flex-1 border-0 bg-white"
    />
  );
}
