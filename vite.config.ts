import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "img-src 'self' data: blob: preview:",
  "font-src 'self' data:",
  "frame-src 'self' preview:",
  "connect-src 'self'",
].join("; ");

/** 生产构建才注入严格 CSP：dev 下 Vite 需要内联脚本做 HMR */
function cspOnBuild(): Plugin {
  return {
    name: "csp-on-build",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "<head>",
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`,
      );
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, "src/renderer"),
  base: "./",
  plugins: [react(), tailwindcss(), cspOnBuild()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "src/renderer/src") },
  },
  server: { port: 5173, strictPort: true, host: "127.0.0.1" },
  build: {
    outDir: path.resolve(__dirname, "src/renderer/dist"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, "src/renderer/index.html"),
        pelican: path.resolve(__dirname, "src/renderer/pelican.html"),
        chain: path.resolve(__dirname, "src/renderer/chain-workspace.html"),
      },
    },
  },
});
