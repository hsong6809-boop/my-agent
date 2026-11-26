const net = require("net");
const { spawn, execFile } = require("child_process");
const {
  DEFAULT_OPENCODE_CLI,
  SIDECAR_POLL_INTERVAL_MS,
  SIDECAR_READY_TIMEOUT_MS,
} = require("../shared/constants");

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Sidecar {
  constructor({ exe = DEFAULT_OPENCODE_CLI, cwd } = {}) {
    this.exe = exe;
    this.cwd = cwd;
    this.port = 0;
    this.child = null;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  async start() {
    if (this.child) return this.port;
    this.port = await findFreePort();
    this.child = spawn(
      this.exe,
      ["serve", "--port", String(this.port), "--hostname", "127.0.0.1"],
      { cwd: this.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    this.child.stderr.on("data", (d) => process.stderr.write(`[sidecar] ${d}`));
    this.child.on("exit", (code) => {
      console.log(`[sidecar] exited ${code}`);
      this.child = null;
    });

    const deadline = Date.now() + SIDECAR_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${this.baseUrl}/provider`);
        if (res.ok) return this.port;
      } catch {}
      await sleep(SIDECAR_POLL_INTERVAL_MS);
    }
    throw new Error("sidecar 启动超时");
  }

  stop() {
    if (!this.child) return;
    execFile("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], () => {});
    this.child = null;
  }

  async request(method = "GET", path, body) {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data = text;
      try {
        data = JSON.parse(text);
      } catch {}
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 0, data: String(err) };
    }
  }
}

module.exports = { Sidecar };
