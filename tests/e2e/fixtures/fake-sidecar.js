#!/usr/bin/env node
/**
 * 最小 opencode 替身，仅供 Electron E2E 使用。
 *
 * 主进程把 engine.path 指向本文件时，会用 Electron 的 node 模式拉起它
 * （见 src/main/sidecar.js），因此这里只需要零依赖的 Node 实现。
 *
 * 覆盖两类契约：
 *   1. 启动契约：--version、/provider、/config/providers、/agent、/mcp
 *   2. 交互契约：/session、/session/:id/message、/event（SSE）
 *
 * 不连接真实模型，所有回复都是确定性的回显，便于断言。
 */

const http = require("node:http");

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  process.stdout.write("1.3.13\n");
  process.exit(0);
}

function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index > -1 && argv[index + 1] ? argv[index + 1] : fallback;
}

const port = Number(flag("port", "0"));
const hostname = flag("hostname", "127.0.0.1");
const password = process.env.OPENCODE_SERVER_PASSWORD ?? "";
const expectedAuth = password
  ? `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`
  : null;

// E2E 诊断用：把收到的请求与推送的事件落到文件，便于失败时定位链路断点。
const logPath = process.env.FAKE_SIDECAR_LOG ?? "";
function logLine(line) {
  if (!logPath) return;
  try {
    require("node:fs").appendFileSync(logPath, `${line}\n`);
  } catch {
    /* 日志失败不影响主流程 */
  }
}

const PROTOCOL = "1.3.13";
const MODEL = {
  id: "fake-model",
  providerID: "opencode-go",
  name: "Fake Model",
  limit: { context: 200000, output: 8192 },
  cost: { input: 0, output: 0 },
};
const PROVIDERS = {
  providers: [{ id: "opencode-go", name: "Fake Provider", models: { "fake-model": MODEL } }],
  default: { "opencode-go": "fake-model" },
};
const MCP_STATUS = {
  "my-agent-native": { status: "connected", tools: {}, command: "fake", args: [] },
};

const sessions = new Map();
const messages = new Map();
const streams = new Set();

// E2E 需要跨进程重启保留会话，否则「退出后重启仍能看到历史」无法验证。
const storePath = process.env.FAKE_SIDECAR_STORE ?? "";

function loadStore() {
  if (!storePath) return;
  try {
    const raw = JSON.parse(require("node:fs").readFileSync(storePath, "utf8"));
    for (const [id, session] of raw.sessions ?? []) sessions.set(id, session);
    for (const [id, list] of raw.messages ?? []) messages.set(id, list);
    sessionSeq = raw.sessionSeq ?? sessions.size;
    messageSeq = raw.messageSeq ?? 0;
  } catch {
    /* 首次启动没有存档 */
  }
}

function saveStore() {
  if (!storePath) return;
  try {
    require("node:fs").writeFileSync(
      storePath,
      JSON.stringify({ sessions: [...sessions], messages: [...messages], sessionSeq, messageSeq }),
    );
  } catch {
    /* 存档失败不影响 E2E 主流程 */
  }
}

let eventSeq = 0;
let messageSeq = 0;
let sessionSeq = 0;

loadStore();

// 真实 opencode 的事件是持久化、可按 Last-Event-ID 重放的；
// 若只在有订阅者时广播，连接建立前发生的事件会丢，测试就会出现时序性失败。
const eventLog = [];
const MAX_EVENT_LOG = 500;

function broadcast(type, properties) {
  eventSeq += 1;
  const frame = `id: ${eventSeq}\ndata: ${JSON.stringify({ type, properties })}\n\n`;
  eventLog.push({ id: eventSeq, frame });
  if (eventLog.length > MAX_EVENT_LOG) eventLog.shift();
  logLine(`SSE ${type} subscribers=${streams.size}`);
  for (const res of streams) {
    try {
      res.write(frame);
    } catch {
      streams.delete(res);
    }
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

function createSession(input = {}) {
  sessionSeq += 1;
  const now = Date.now();
  const session = {
    id: `ses_fake_${sessionSeq}`,
    projectID: "fake-project",
    directory: input.directory ?? process.cwd(),
    title: input.title ?? `Fake Session ${sessionSeq}`,
    version: PROTOCOL,
    time: { created: now, updated: now },
  };
  sessions.set(session.id, session);
  messages.set(session.id, []);
  broadcast("session.updated", { info: session });
  saveStore();
  return session;
}

/**
 * 主进程会在本地维护会话 ID 并直接按 ID 查询，不会每次都先 POST /session。
 * 对未知 ID 直接 404 会让 UI 判定会话无效并拒绝发送，所以这里按需建索引。
 */
function ensureSession(sessionId) {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  const now = Date.now();
  const session = {
    id: sessionId,
    projectID: "fake-project",
    directory: process.cwd(),
    title: "Fake Session",
    version: PROTOCOL,
    time: { created: now, updated: now },
  };
  sessions.set(sessionId, session);
  if (!messages.has(sessionId)) messages.set(sessionId, []);
  saveStore();
  return session;
}

function textOfParts(parts) {
  return (Array.isArray(parts) ? parts : [])
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function appendAssistantMessage(sessionId, replyText) {
  messageSeq += 1;
  const messageId = `msg_fake_${messageSeq}`;
  const partId = `prt_fake_${messageSeq}`;
  const info = {
    id: messageId,
    sessionID: sessionId,
    role: "assistant",
    modelID: MODEL.id,
    providerID: MODEL.providerID,
    time: { created: Date.now(), completed: Date.now() },
  };
  const part = { id: partId, messageID: messageId, sessionID: sessionId, type: "text", text: replyText };
  const record = { info, parts: [part] };

  const list = messages.get(sessionId) ?? [];
  list.push(record);
  messages.set(sessionId, list);

  broadcast("message.updated", { info });
  broadcast("message.part.updated", { part });
  broadcast("session.idle", { sessionID: sessionId });
  saveStore();
  return record;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${hostname}:${port}`);
  const path = url.pathname;
  const method = req.method ?? "GET";

  logLine(`${method} ${path}`);

  // 只给 E2E 用：模拟 sidecar 崩溃，供断线恢复场景触发主进程重启逻辑。
  if (method === "POST" && path === "/__shutdown") {
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(1), 50);
    return;
  }

  if (expectedAuth && req.headers.authorization !== expectedAuth) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  if (method === "GET" && path === "/event") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    // 按 Last-Event-ID 重放，让连接前发生的事件也能补上
    const lastId = Number(req.headers["last-event-id"] ?? 0) || 0;
    for (const entry of eventLog) {
      if (entry.id > lastId) {
        try {
          res.write(entry.frame);
        } catch {
          break;
        }
      }
    }
    streams.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        /* 连接已断开，交给 close 清理 */
      }
    }, 15000);
    req.on("close", () => {
      clearInterval(heartbeat);
      streams.delete(res);
    });
    return;
  }

  if (method === "GET" && path === "/provider") {
    sendJson(res, 200, PROVIDERS);
    return;
  }
  if (method === "GET" && path === "/config/providers") {
    sendJson(res, 200, PROVIDERS);
    return;
  }
  if (method === "GET" && path === "/agent") {
    sendJson(res, 200, [
      { name: "build", description: "Fake build agent", mode: "primary" },
      { name: "readonly", description: "Fake readonly agent", mode: "subagent" },
    ]);
    return;
  }
  if (method === "GET" && path === "/command") {
    sendJson(res, 200, []);
    return;
  }
  if (method === "GET" && path === "/skill") {
    sendJson(res, 200, []);
    return;
  }
  if (method === "GET" && path === "/mcp") {
    sendJson(res, 200, MCP_STATUS);
    return;
  }
  if (method === "GET" && path === "/vcs") {
    sendJson(res, 200, { branch: "main", dirty: false });
    return;
  }
  if (method === "GET" && path === "/find/file") {
    sendJson(res, 200, []);
    return;
  }

  if (method === "GET" && path === "/session") {
    sendJson(res, 200, [...sessions.values()]);
    return;
  }
  if (method === "POST" && path === "/session") {
    sendJson(res, 200, createSession(await readBody(req)));
    return;
  }

  const sessionMatch = /^\/session\/([^/]+)$/.exec(path);
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const session = ensureSession(sessionId);
    if (method === "GET") {
      sendJson(res, 200, session);
      return;
    }
    if (method === "PATCH") {
      const patch = await readBody(req);
      const next = { ...session, ...patch, time: { ...session.time, updated: Date.now() } };
      sessions.set(sessionId, next);
      broadcast("session.updated", { info: next });
      sendJson(res, 200, next);
      return;
    }
    if (method === "DELETE") {
      sessions.delete(sessionId);
      messages.delete(sessionId);
      sendJson(res, 200, true);
      return;
    }
  }

  const messagesMatch = /^\/session\/([^/]+)\/message$/.exec(path);
  if (messagesMatch) {
    const sessionId = decodeURIComponent(messagesMatch[1]);
    ensureSession(sessionId);
    if (method === "GET") {
      sendJson(res, 200, messages.get(sessionId) ?? []);
      return;
    }
    if (method === "POST") {
      const body = await readBody(req);
      const prompt = textOfParts(body.parts);
      // E2E 审批场景的触发点：不改真实权限模型，只按约定关键字推一次授权请求。
      if (prompt.includes("trigger approval")) {
        messageSeq += 1;
        broadcast("permission.asked", {
          id: `per_${messageSeq}`,
          permission: "bash",
          patterns: ["rm -rf build/"],
          always: ["bash"],
          sessionID: sessionId,
        });
        sendJson(res, 200, {
          info: { id: `msg_fake_${messageSeq}`, sessionID: sessionId, role: "assistant" },
          parts: [],
        });
        return;
      }
      sendJson(res, 200, appendAssistantMessage(sessionId, `fake reply: ${prompt}`));
      return;
    }
  }

  const childrenMatch = /^\/session\/([^/]+)\/children$/.exec(path);
  if (childrenMatch && method === "GET") {
    sendJson(res, 200, []);
    return;
  }

  const todoMatch = /^\/session\/([^/]+)\/todo$/.exec(path);
  if (todoMatch && method === "GET") {
    sendJson(res, 200, []);
    return;
  }

  const diffMatch = /^\/session\/([^/]+)\/diff$/.exec(path);
  if (diffMatch && method === "GET") {
    sendJson(res, 200, []);
    return;
  }

  const abortMatch = /^\/session\/([^/]+)\/abort$/.exec(path);
  if (abortMatch && method === "POST") {
    const sessionId = decodeURIComponent(abortMatch[1]);
    broadcast("session.idle", { sessionID: sessionId });
    sendJson(res, 200, true);
    return;
  }

  const permissionMatch = /^\/session\/([^/]+)\/permissions\/([^/]+)$/.exec(path);
  if (permissionMatch && method === "POST") {
    const sessionId = decodeURIComponent(permissionMatch[1]);
    const permissionId = decodeURIComponent(permissionMatch[2]);
    const body = await readBody(req);
    broadcast("permission.replied", { sessionID: sessionId, permissionID: permissionId, response: body.response ?? "once" });
    sendJson(res, 200, true);
    return;
  }

  const commandMatch = /^\/session\/([^/]+)\/(command|revert|unrevert|summarize)$/.exec(path);
  if (commandMatch && method === "POST") {
    sendJson(res, 200, true);
    return;
  }

  sendJson(res, 404, { error: `no route for ${method} ${path}` });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    try {
      sendJson(res, 500, { error: String(err?.message ?? err) });
    } catch {
      /* 响应可能已发送 */
    }
  });
});

server.listen(port, hostname, () => {
  const actualPort = server.address()?.port ?? port;
  const portFile = process.env.FAKE_SIDECAR_PORT_FILE ?? "";
  if (portFile) {
    try {
      require("node:fs").writeFileSync(portFile, String(actualPort));
    } catch {
      /* 端口文件只用于 E2E 断线场景，写失败不影响主流程 */
    }
  }
  process.stdout.write(`fake-sidecar listening on http://${hostname}:${actualPort}\n`);
});

function shutdown() {
  for (const res of streams) {
    try {
      res.end();
    } catch {
      /* 已关闭 */
    }
  }
  streams.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
