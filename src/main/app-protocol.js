const path = require("path");
const { pathToFileURL } = require("url");
const { protocol, net } = require("electron");

const SCHEME = "app";
const HOST = "bundle";
const DIST_DIR = path.join(__dirname, "..", "renderer", "dist");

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
  ]);
}

function installAppProtocol() {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    const relative = decodeURIComponent(url.pathname);
    const target = path.join(DIST_DIR, relative === "/" ? "index.html" : relative);
    // 挡住 ../ 越界读取
    if (!target.startsWith(DIST_DIR)) {
      return new Response("forbidden", { status: 403 });
    }
    return net.fetch(pathToFileURL(target).toString());
  });
}

const APP_URL = `${SCHEME}://${HOST}/index.html`;

module.exports = { registerAppProtocol, installAppProtocol, APP_URL };
