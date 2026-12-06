const { AppError } = require("../lib/errors");
const { desktopToolDefinitions } = require("../desktop/tools");

const objectSchema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

function serviceMethod(service, name, label) {
  if (!service || typeof service[name] !== "function") {
    throw new AppError("NATIVE_SERVICE_UNAVAILABLE", `原生服务不可用: ${label}`, { status: 503 });
  }
}

function call(service, name, args, context) {
  return service[name](args, { signal: context.signal, traceId: context.traceId, source: context.source });
}

/**
 * @param {*} registry
 * @param {object} [services]
 * @param {*} [services.task]
 * @param {*} [services.memory]
 * @param {*} [services.profile]
 * @param {*} [services.projectAgents]
 * @param {*} [services.http]
 * @param {*} [services.diagnostics]
 * @param {*} [services.desktop]
 */
function registerNativeTools(registry, { task, memory, profile, projectAgents, http, diagnostics, desktop } = {}) {
  const definitions = [];
  if (task) {
    serviceMethod(task, "list", "task.list");
    serviceMethod(task, "get", "task.get");
    serviceMethod(task, "control", "task.control");
    definitions.push(
      {
        name: "task_list",
        version: "1.0.0",
        description: "查询当前用户的任务列表",
        inputSchema: objectSchema({
          status: { type: "string", enum: ["all", "pending", "running", "completed"] },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        }),
        risk: "low",
        permissions: ["tasks:read"],
        timeoutMs: 10_000,
        maxOutputBytes: 128 * 1024,
        handler: (args, context) => call(task, "list", args, context),
      },
      {
        name: "task_get",
        version: "1.0.0",
        description: "查询一个任务的详情",
        inputSchema: objectSchema({ id: { type: "string", minLength: 1, maxLength: 128 } }, ["id"]),
        risk: "low",
        permissions: ["tasks:read"],
        timeoutMs: 10_000,
        maxOutputBytes: 128 * 1024,
        handler: (args, context) => call(task, "get", args, context),
      },
      {
        name: "task_control",
        version: "1.0.0",
        description: "启动、暂停、恢复或取消任务；每次调用都需要用户审批",
        inputSchema: objectSchema({
          id: { type: "string", minLength: 1, maxLength: 128 },
          action: { type: "string", enum: ["start", "pause", "resume", "cancel"] },
        }, ["id", "action"]),
        risk: "high",
        permissions: ["tasks:control"],
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
        handler: (args, context) => call(task, "control", args, context),
      },
    );
  }
  if (memory) {
    serviceMethod(memory, "search", "memory.search");
    serviceMethod(memory, "write", "memory.write");
    definitions.push(
      {
        name: "memory_search",
        version: "1.0.0",
        description: "检索当前用户的长期记忆",
        inputSchema: objectSchema({
          query: { type: "string", minLength: 1, maxLength: 1024 },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        }, ["query"]),
        risk: "low",
        permissions: ["memory:read"],
        timeoutMs: 15_000,
        maxOutputBytes: 128 * 1024,
        handler: (args, context) => call(memory, "search", args, context),
      },
      {
        name: "memory_write",
        version: "1.0.0",
        description: "写入一条长期记忆；每次调用都需要用户审批",
        inputSchema: objectSchema({
          content: { type: "string", minLength: 1, maxLength: 65_536 },
          metadata: { type: "object", maxProperties: 32, additionalProperties: true },
        }, ["content"]),
        risk: "high",
        permissions: ["memory:write"],
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
        handler: (args, context) => call(memory, "write", args, context),
      },
    );
  }
  if (profile) {
    serviceMethod(profile, "get", "profile.get");
    serviceMethod(profile, "update", "profile.update");
    definitions.push(
      {
        name: "profile_get",
        version: "1.0.0",
        description: "读取当前用户的长期画像（称呼、语言、语气、常用模型、约定等）",
        inputSchema: objectSchema({}),
        risk: "low",
        permissions: ["profile:read"],
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
        handler: (args, context) => call(profile, "get", args, context),
      },
      {
        name: "profile_update",
        version: "1.0.0",
        description: "更新用户画像（只传要改的字段）；用于自动积累用户的稳定偏好和约定",
        inputSchema: objectSchema({
          name: { type: "string", maxLength: 200 },
          preferredName: { type: "string", maxLength: 200 },
          language: { type: "string", maxLength: 200 },
          tone: { type: "string", maxLength: 2000 },
          timezone: { type: "string", maxLength: 200 },
          preferredModels: { type: "array", maxItems: 50, items: { type: "string", maxLength: 2000 } },
          conventions: { type: "array", maxItems: 50, items: { type: "string", maxLength: 2000 } },
          commonProjects: { type: "array", maxItems: 50, items: { type: "string", maxLength: 2000 } },
          notes: { type: "array", maxItems: 50, items: { type: "string", maxLength: 2000 } },
        }),
        risk: "medium",
        permissions: ["profile:write"],
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
        handler: (args, context) => call(profile, "update", args, context),
      },
    );
  }
  if (projectAgents) {
    serviceMethod(projectAgents, "preview", "projectAgents.preview");
    serviceMethod(projectAgents, "write", "projectAgents.write");
    definitions.push(
      {
        name: "project_agents_preview",
        version: "1.0.0",
        description: "预览将写入项目根目录的 AGENTS.md 草稿（不写文件）",
        inputSchema: objectSchema({
          projectId: { type: "string", minLength: 1, maxLength: 128 },
        }),
        risk: "low",
        permissions: ["project:read"],
        timeoutMs: 15_000,
        maxOutputBytes: 128 * 1024,
        handler: (args, context) => call(projectAgents, "preview", args, context),
      },
      {
        name: "project_agents_write",
        version: "1.0.0",
        description: "把确认过的内容写入项目根目录的 AGENTS.md；每次调用都需要用户审批",
        inputSchema: objectSchema({
          projectId: { type: "string", minLength: 1, maxLength: 128 },
          content: { type: "string", minLength: 1, maxLength: 65_536 },
        }, ["content"]),
        risk: "high",
        permissions: ["project:write"],
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
        handler: (args, context) => call(projectAgents, "write", args, context),
      },
    );
  }
  if (http) {
    serviceMethod(http, "request", "http.request");
    definitions.push({
      name: "http_request",
      version: "1.0.0",
      description: "通过域名 allowlist 发起通用 HTTP 请求；每次调用都需要用户审批",
      inputSchema: objectSchema({
        method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] },
        url: { type: "string", format: "uri", maxLength: 4096 },
        headers: { type: "object", maxProperties: 32, additionalProperties: { type: "string", maxLength: 8192 } },
        body: {},
      }, ["method", "url"]),
      risk: "high",
      permissions: ["http:request"],
      timeoutMs: 30_000,
      concurrency: 4,
      maxOutputBytes: 512 * 1024,
      handler: (args, context) => call(http, "request", args, context),
    });
  }
  if (diagnostics) {
    const get = typeof diagnostics === "function" ? diagnostics : diagnostics.get;
    if (typeof get !== "function") {
      throw new AppError("NATIVE_SERVICE_UNAVAILABLE", "原生服务不可用: app.diagnostics", { status: 503 });
    }
    definitions.push({
      name: "app_diagnostics",
      version: "1.0.0",
      description: "读取不含密钥的应用诊断信息",
      inputSchema: objectSchema({}),
      risk: "low",
      permissions: ["diagnostics:read"],
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
      handler: (_args, context) => get.call(diagnostics, { signal: context.signal, traceId: context.traceId }),
    });
  }
  if (desktop) {
    definitions.push(...desktopToolDefinitions(desktop));
  }
  registry.registerMany(definitions);
  return definitions.map(({ name }) => name);
}

module.exports = { registerNativeTools };
