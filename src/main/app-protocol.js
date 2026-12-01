const path = require("path");
const { pathToFileURL } = require("url");
const { Readable } = require("stream");
const { protocol, net } = require("electron");
const { resolveAppAssetPath } = require("./app-asset-path");

const SCHEME = "app";
const HOST = "bundle";
const DIST_DIR = path.join(__dirname, "..", "renderer", "dist");

const PREVIEW_SCHEME = "preview";
const PREVIEW_HOST = "doc";

/**
 * file:// 下 ES module 会被 CORS 拦（Vite 产物是 type="module"），
 * 所以生产环境走自定义协议，给渲染层一个正常的 origin。
 */
function registerAppProtocol() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true },
    },
    {
      // 本地文件预览：右栏用 <img> / <iframe> 直接消费，需要 stream 与 Range
      scheme: PREVIEW_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
    },
  ]);
}

function installAppProtocol() {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.hostname !== HOST) return new Response("not found", { status: 404 });
    const target = resolveAppAssetPath(DIST_DIR, url.pathname);
    if (!target) return new Response("forbidden", { status: 403 });
    return net.fetch(pathToFileURL(target).toString());
  });
}

/**
 * preview://doc/<token>：渲染层只拿到 token，真实路径始终留在主进程。
 * token 由 files.openFile / registerPreviewToken 登记，进程重启即失效。
 */
function installPreviewProtocol(getFiles) {
  protocol.handle(PREVIEW_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== PREVIEW_HOST) {
      return new Response("not found", { status: 404 });
    }
    const token = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    const files = getFiles?.();
    const entry = files?.resolvePreviewToken?.(token);
    if (!entry) {
      return new Response("forbidden", { status: 403 });
    }

    try {
      const { status, headers, stream } = await files.openReadStream(
        entry.file,
        request.headers.get("range"),
        entry.root,
      );
      if (!stream) {
        return new Response(null, { status, headers });
      }
      return new Response(Readable.toWeb(stream), { status, headers });
    } catch (error) {
      // 文件被移动或删除时按 404 处理，别把异常抛给协议层
      console.warn(`[preview] 读取失败：${error?.code ?? error}`);
      return new Response("not found", { status: 404 });
    }
  });
}

const APP_URL = `${SCHEME}://${HOST}/index.html`;
const PREVIEW_BASE = `${PREVIEW_SCHEME}://${PREVIEW_HOST}`;

module.exports = {
  registerAppProtocol,
  installAppProtocol,
  installPreviewProtocol,
  APP_URL,
  PREVIEW_BASE,
};
