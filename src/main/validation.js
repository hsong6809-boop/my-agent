const path = require("path");
const {
  IPC_MAX_BODY_BYTES,
  IPC_MAX_ATTACHMENT_BYTES,
  IPC_MAX_EXPORT_BYTES,
} = require("../shared/constants");
const { AppError } = require("./lib/errors");

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PROJECT_ID_PATTERN = /^prj_[a-f0-9]{12}$/;
const DEFAULT_LIMITS = Object.freeze({
  maxBodyBytes: IPC_MAX_BODY_BYTES,
  maxAttachmentBytes: IPC_MAX_ATTACHMENT_BYTES,
  maxExportBytes: IPC_MAX_EXPORT_BYTES,
});

const ROUTES = Object.freeze([
  { name: "provider", method: "GET", pattern: /^\/provider$/, schema: "empty" },
  { name: "providers", method: "GET", pattern: /^\/config\/providers$/, schema: "empty" },
  { name: "agents", method: "GET", pattern: /^\/agent$/, schema: "empty" },
  { name: "commands", method: "GET", pattern: /^\/command$/, schema: "empty" },
  { name: "skills", method: "GET", pattern: /^\/skill$/, schema: "empty" },
  { name: "mcp", method: "GET", pattern: /^\/mcp$/, schema: "empty" },
  { name: "vcs", method: "GET", pattern: /^\/vcs$/, schema: "empty" },
  { name: "find-files", method: "GET", pattern: /^\/find\/file$/, schema: "find" },
  { name: "sessions", method: "GET", pattern: /^\/session$/, schema: "empty" },
  { name: "session-create", method: "POST", pattern: /^\/session$/, schema: "session-create" },
  { name: "session", method: "GET", pattern: /^\/session\/([^/]+)$/, schema: "empty", sessionParam: 1 },
  { name: "session-patch", method: "PATCH", pattern: /^\/session\/([^/]+)$/, schema: "session-patch", sessionParam: 1 },
  { name: "session-delete", method: "DELETE", pattern: /^\/session\/([^/]+)$/, schema: "empty", sessionParam: 1 },
  { name: "messages", method: "GET", pattern: /^\/session\/([^/]+)\/message$/, schema: "empty", sessionParam: 1 },
  { name: "session-children", method: "GET", pattern: /^\/session\/([^/]+)\/children$/, schema: "empty", sessionParam: 1 },
  { name: "message-create", method: "POST", pattern: /^\/session\/([^/]+)\/message$/, schema: "message", sessionParam: 1 },
  { name: "todo", method: "GET", pattern: /^\/session\/([^/]+)\/todo$/, schema: "empty", sessionParam: 1 },
  { name: "diff", method: "GET", pattern: /^\/session\/([^/]+)\/diff$/, schema: "empty", sessionParam: 1 },
  { name: "command-run", method: "POST", pattern: /^\/session\/([^/]+)\/command$/, schema: "command", sessionParam: 1 },
  { name: "abort", method: "POST", pattern: /^\/session\/([^/]+)\/abort$/, schema: "empty-object", sessionParam: 1 },
  { name: "revert", method: "POST", pattern: /^\/session\/([^/]+)\/revert$/, schema: "revert", sessionParam: 1 },
  { name: "unrevert", method: "POST", pattern: /^\/session\/([^/]+)\/unrevert$/, schema: "empty-object", sessionParam: 1 },
  { name: "summarize", method: "POST", pattern: /^\/session\/([^/]+)\/summarize$/, schema: "summarize", sessionParam: 1 },
  {
    name: "permission-reply",
    method: "POST",
    pattern: /^\/session\/([^/]+)\/permissions\/([^/]+)$/,
    schema: "permission-reply",
    sessionParam: 1,
    permissionParam: 2,
  },
]);

function fail(code, message, status = 400, details) {
  throw new AppError(code, message, { status, details });
}

function byteLength(value) {
  return Buffer.byteLength(String(value), "utf8");
}

function hasControlCharacters(value, { allowTextWhitespace = false } = {}) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (allowTextWhitespace && (code === 9 || code === 10 || code === 13)) continue;
    if (code <= 31 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_SCHEMA", `${label} 必须是对象`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail("INVALID_SCHEMA", `${label} 必须是普通 JSON 对象`);
  }
  return value;
}

function assertKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail("INVALID_SCHEMA", `${label} 包含未知字段 ${key}`);
  }
}

function assertString(value, label, { min = 0, max = 4096, allowTextWhitespace = false } = {}) {
  if (typeof value !== "string" || value.length < min || value.length > max) {
    fail("INVALID_SCHEMA", `${label} 必须是 ${min}–${max} 字符字符串`);
  }
  if (hasControlCharacters(value, { allowTextWhitespace })) {
    fail("INVALID_SCHEMA", `${label} 包含控制字符`);
  }
  return value;
}

function assertId(value, label, project = false) {
  assertString(value, label, { min: 1, max: 128 });
  if (!(project ? PROJECT_ID_PATTERN : ID_PATTERN).test(value)) {
    fail("INVALID_SCHEMA", `${label} 格式非法`);
  }
  return value;
}

function parseEnginePath(method, rawPath) {
  if (typeof rawPath !== "string" || !rawPath.startsWith("/") || rawPath.startsWith("//")) {
    fail("INVALID_PATH", "引擎路径必须以单个 / 开头");
  }
  if (rawPath.length > 2048 || /[\\#]/.test(rawPath) || hasControlCharacters(rawPath)) {
    fail("INVALID_PATH", "引擎路径包含非法字符或过长");
  }
  const queryAt = rawPath.indexOf("?");
  const pathname = queryAt === -1 ? rawPath : rawPath.slice(0, queryAt);
  if (pathname.includes("%") || pathname.split("/").some((part) => part === "." || part === "..")) {
    fail("INVALID_PATH", "引擎路径不允许编码或相对段");
  }
  const query = new URLSearchParams(queryAt === -1 ? "" : rawPath.slice(queryAt + 1));
  const route = ROUTES.find((item) => item.method === method && item.pattern.test(pathname));
  if (!route) fail("ENDPOINT_NOT_ALLOWED", `未注册的引擎端点：${method} ${pathname}`, 404);
  const match = pathname.match(route.pattern);
  const params = {};
  if (route.sessionParam) params.sessionId = assertId(match[route.sessionParam], "sessionId");
  if (route.permissionParam) params.permissionId = assertId(match[route.permissionParam], "permissionId");
  if (route.name === "find-files") {
    if ([...query.keys()].some((key) => key !== "query")) {
      fail("INVALID_SCHEMA", "find/file 只接受 query 参数");
    }
    params.query = assertString(query.get("query") ?? "", "query", { min: 1, max: 512 });
  } else if (query.size) {
    fail("INVALID_SCHEMA", "该端点不接受查询参数");
  }
  return { route, pathname, params };
}

function serializedBodySize(body) {
  try {
    return byteLength(JSON.stringify(body));
  } catch {
    fail("INVALID_SCHEMA", "请求体必须是可序列化的 JSON");
  }
}

function validateMessagePart(part, index, limits) {
  assertObject(part, `parts[${index}]`);
  assertString(part.type, `parts[${index}].type`, { min: 1, max: 32 });
  if (part.type === "text") {
    assertKeys(part, ["type", "text"], `parts[${index}]`);
    assertString(part.text, `parts[${index}].text`, { min: 0, max: 200000, allowTextWhitespace: true });
    return 0;
  }
  if (part.type !== "file") fail("INVALID_SCHEMA", `parts[${index}].type 不支持`);
  assertKeys(part, ["type", "mime", "filename", "url"], `parts[${index}]`);
  assertString(part.mime, `parts[${index}].mime`, { min: 1, max: 128 });
  assertString(part.filename, `parts[${index}].filename`, { min: 1, max: 255 });
  assertString(part.url, `parts[${index}].url`, { min: 1, max: limits.maxBodyBytes * 2 });
  const match = /^data:([^,]*);base64,([A-Za-z0-9+/=\s]+)$/.exec(part.url);
  if (!match) fail("INVALID_SCHEMA", "附件只允许 data URL，禁止引擎访问任意 URL");
  const encoded = match[2].replace(/\s/g, "");
  if (encoded.length % 4 !== 0) fail("INVALID_SCHEMA", "附件 base64 数据非法");
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const size = Math.floor((encoded.length * 3) / 4) - padding;
  if (size > limits.maxAttachmentBytes) {
    fail("ATTACHMENT_TOO_LARGE", "附件超过大小上限", 413, { limit: limits.maxAttachmentBytes });
  }
  return size;
}

function validateBody(route, body, limits) {
  if (route.schema === "empty") {
    if (body !== undefined) fail("INVALID_SCHEMA", "该端点不接受请求体");
    return undefined;
  }
  if (body === undefined && route.schema === "empty-object") return {};
  if (route.schema === "find") {
    if (body !== undefined) fail("INVALID_SCHEMA", "该端点不接受请求体");
    return undefined;
  }
  const value = assertObject(body, "请求体");
  if (serializedBodySize(value) > limits.maxBodyBytes) {
    fail("BODY_TOO_LARGE", "请求体超过大小上限", 413, { limit: limits.maxBodyBytes });
  }

  switch (route.schema) {
    case "empty-object":
      assertKeys(value, [], "请求体");
      return {};
    case "find":
      return value;
    case "session-create":
      assertKeys(value, ["title", "parentID"], "请求体");
      if (value.title !== undefined) assertString(value.title, "title", { min: 1, max: 200 });
      if (value.parentID !== undefined) assertId(value.parentID, "parentID");
      return value;
    case "session-patch":
      assertKeys(value, ["title"], "请求体");
      assertString(value.title, "title", { min: 1, max: 200 });
      return value;
    case "message": {
      assertKeys(value, ["model", "agent", "parts", "tools", "system"], "请求体");
      const model = assertObject(value.model, "model");
      assertKeys(model, ["providerID", "modelID"], "model");
      assertString(model.providerID, "model.providerID", { min: 1, max: 128 });
      assertString(model.modelID, "model.modelID", { min: 1, max: 128 });
      if (value.agent !== undefined) assertString(value.agent, "agent", { min: 1, max: 128 });
      if (value.system !== undefined) assertString(value.system, "system", { min: 1, max: 10000, allowTextWhitespace: true });
      if (value.tools !== undefined) {
        const tools = assertObject(value.tools, "tools");
        const entries = Object.entries(tools);
        if (entries.length > 200 || entries.some(([name, enabled]) => !/^[A-Za-z][A-Za-z0-9_.:-]{0,191}$/.test(name) || typeof enabled !== "boolean")) {
          fail("INVALID_SCHEMA", "tools 必须是最多 200 项的布尔映射");
        }
      }
      if (!Array.isArray(value.parts) || value.parts.length < 1 || value.parts.length > 32) {
        fail("INVALID_SCHEMA", "parts 必须是 1–32 项数组");
      }
      let attachmentBytes = 0;
      for (let i = 0; i < value.parts.length; i += 1) {
        attachmentBytes += validateMessagePart(value.parts[i], i, limits);
      }
      if (attachmentBytes > limits.maxAttachmentBytes) {
        fail("ATTACHMENT_TOO_LARGE", "附件总量超过上限", 413, { limit: limits.maxAttachmentBytes });
      }
      return value;
    }
    case "command":
      assertKeys(value, ["command", "arguments"], "请求体");
      assertString(value.command, "command", { min: 1, max: 128 });
      assertString(value.arguments ?? "", "arguments", { min: 0, max: 10000 });
      return { ...value, arguments: value.arguments ?? "" };
    case "revert":
      assertKeys(value, ["messageID"], "请求体");
      assertId(value.messageID, "messageID");
      return value;
    case "summarize":
      assertKeys(value, ["providerID", "modelID"], "请求体");
      assertString(value.providerID, "providerID", { min: 1, max: 128 });
      assertString(value.modelID, "modelID", { min: 1, max: 128 });
      return value;
    case "permission-reply":
      assertKeys(value, ["response"], "请求体");
      if (!["once", "always", "reject"].includes(value.response)) {
        fail("INVALID_SCHEMA", "response 必须是 once、always 或 reject");
      }
      return value;
    default:
      fail("INVALID_SCHEMA", "端点缺少 Schema");
  }
}

function validateEngineRequest(input, limits = DEFAULT_LIMITS) {
  const request = assertObject(input, "请求");
  assertKeys(request, ["method", "path", "body"], "请求");
  if (typeof request.method !== "string") fail("INVALID_SCHEMA", "method 必须是字符串");
  const method = request.method.toUpperCase();
  if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) {
    fail("METHOD_NOT_ALLOWED", `不支持的方法: ${request.method}`, 405);
  }
  const parsed = parseEnginePath(method, request.path);
  const body = validateBody(parsed.route, request.body, limits);
  return { method, path: request.path, body, ...parsed };
}

function validateProjectId(value) {
  return assertId(value, "projectId", true);
}

function validateProjectOpen(value) {
  const dir = assertString(value, "项目目录", { min: 1, max: 32767 });
  if (!path.isAbsolute(dir)) fail("INVALID_SCHEMA", "项目目录必须是绝对路径");
  return dir;
}

function validateProjectPatch(value) {
  const patch = assertObject(value, "项目配置");
  assertKeys(patch, ["name", "pinned"], "项目配置");
  if (patch.name !== undefined) assertString(patch.name, "name", { min: 1, max: 100 });
  if (patch.pinned !== undefined && typeof patch.pinned !== "boolean") {
    fail("INVALID_SCHEMA", "pinned 必须是布尔值");
  }
  return patch;
}

function validateMarkSession(value) {
  const input = assertObject(value, "会话归属");
  assertKeys(input, ["id", "sessionId"], "会话归属");
  validateProjectId(input.id);
  if (input.sessionId !== null) assertId(input.sessionId, "sessionId");
  return input;
}

function validateExport(value, limits = DEFAULT_LIMITS) {
  const input = assertObject(value, "导出请求");
  assertKeys(input, ["filename", "content"], "导出请求");
  const filename = assertString(input.filename, "filename", { min: 1, max: 255 });
  if (path.basename(filename) !== filename || /[\\/]/.test(filename) || !filename.endsWith(".json")) {
    fail("INVALID_SCHEMA", "filename 必须是当前目录下的 JSON 文件名");
  }
  if (typeof input.content !== "string") fail("INVALID_SCHEMA", "content 必须是字符串");
  const content = input.content;
  if (byteLength(content) > limits.maxExportBytes) {
    fail("EXPORT_TOO_LARGE", "导出内容超过大小上限", 413, { limit: limits.maxExportBytes });
  }
  return { filename, content };
}

function sessionIdFromPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const match = /^\/session\/([^/]+)(?:\/|$)/.exec(rawPath.split("?")[0]);
  return match && ID_PATTERN.test(match[1]) ? match[1] : null;
}

function isTrustedSender(event, win, dev = false) {
  const mainFrame = win?.webContents?.mainFrame;
  const frame = event?.senderFrame;
  if (!mainFrame || !frame) return false;
  const sameFrame =
    frame === mainFrame ||
    (Number.isInteger(frame.frameTreeNodeId) &&
      frame.frameTreeNodeId === mainFrame.frameTreeNodeId);
  if (!sameFrame) return false;
  try {
    const actual = new URL(frame.url);
    const expected = new URL(dev ? "http://127.0.0.1:5173" : "app://bundle");
    return actual.origin === expected.origin && actual.protocol === expected.protocol && actual.host === expected.host;
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_LIMITS,
  hasControlCharacters,
  validateEngineRequest,
  validateProjectId,
  validateProjectOpen,
  validateProjectPatch,
  validateMarkSession,
  validateExport,
  sessionIdFromPath,
  isTrustedSender,
};
