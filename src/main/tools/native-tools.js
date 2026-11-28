const { AppError } = require("../lib/errors");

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
 * @param {*} [services.http]
 * @param {*} [services.diagnostics]
 */
function registerNativeTools(registry, { task, memory, http, diagnostics } = {}) {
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
  registry.registerMany(definitions);
  return definitions.map(({ name }) => name);
}

module.exports = { registerNativeTools };
