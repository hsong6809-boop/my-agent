const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");
const { AppError } = require("./lib/errors");
const { TaskStore } = require("./runtime/task-store");
const { TaskRunner } = require("./runtime/task-runner");
const { OpenCodeEngineAdapter } = require("./runtime/opencode-engine-adapter");
const { Scheduler } = require("./runtime/scheduler");
const { transitionTask } = require("./runtime/models");
const { MemoryStore } = require("./memory/store");
const { EmbeddingService } = require("./memory/client");
const { McpConfigStore, OpencodeInlineConfig } = require("./tools/mcp-config");
const { SkillsStore } = require("./tools/skills-store");
const { PluginStore } = require("./tools/plugin-store");
const { McpHttpServer } = require("./tools/mcp-server");
const { ToolRegistry } = require("./tools/registry");
const { HttpConnector } = require("./tools/http-connector");
const { RemoteGateway } = require("./remote-gateway");
const { UpdateService } = require("./update-service");
const { DataGovernanceService } = require("./data-governance");
const { ConfigStore } = require("./config-store");
const { SubagentStore } = require("./agents/subagent-store");
const { Orchestrator } = require("./agents/orchestrator");

const LOCAL_ACTOR = Object.freeze({ ownerId: "local", tenantId: "local" });

function toUiTask(task) {
  const usage = task.budget?.usage ?? {};
  return {
    id: task.id,
    projectId: task.projectId,
    title: task.title,
    goal: task.goal,
    status: task.status,
    sessionId: task.sessionId ?? undefined,
    plan: (task.plan?.steps ?? []).map((step) => ({
      id: step.id,
      title: step.title,
      instructions: step.instructions,
      dependsOn: step.dependsOn ?? [],
      status: step.status === "succeeded" ? "completed" : step.status,
      attempts: step.attempts ?? 0,
      result: step.result ?? undefined,
      error: step.error?.message ?? step.error ?? undefined,
    })),
    planVersion: task.plan?.version ?? 1,
    budget: {
      maxSteps: task.budget?.maxSteps,
      maxDurationMs: task.budget?.maxDurationMs,
      maxTokens: task.budget?.maxTokens,
      maxCost: task.budget?.maxCostUsd,
      maxToolConcurrency: task.budget?.maxToolConcurrency,
      maxAgentConcurrency: task.budget?.maxSubagentConcurrency,
    },
    usage: {
      steps: usage.steps ?? 0,
      tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
      cost: usage.costUsd ?? 0,
      durationMs: usage.elapsedMs ?? 0,
    },
    checkpoint: {
      sessionId: task.checkpoint?.sessionId ?? undefined,
      planVersion: task.checkpoint?.planVersion ?? 1,
      completedStepIds: Object.keys(task.checkpoint?.completedResults ?? {}),
      summary: task.checkpoint?.summary || undefined,
      lastEventId: task.checkpoint?.eventCursor ? String(task.checkpoint.eventCursor) : undefined,
      updatedAt: Date.parse(task.checkpoint?.updatedAt ?? task.updatedAt),
    },
    trigger: task.trigger,
    requiresRecoveryConfirmation: Boolean(task.checkpoint?.recoveryConfirmation),
    error: task.error?.message ?? task.error ?? undefined,
    createdAt: Date.parse(task.createdAt),
    updatedAt: Date.parse(task.updatedAt),
  };
}

function toUiMemory(memory) {
  return {
    ...memory,
    sourceUri: memory.source?.uri,
    acl: [
      ...(memory.acl?.allow ?? []).map((item) => `+${item}`),
      ...(memory.acl?.deny ?? []).map((item) => `-${item}`),
    ],
  };
}

function toUiMcp(server) {
  const status = server.state?.status ?? "configured";
  return {
    name: server.name,
    type: server.transport === "stdio" ? "local" : "remote",
    command: server.transport === "stdio" ? [server.command, ...(server.args ?? [])] : undefined,
    url: server.url,
    environment: server.env,
    headers: server.headers,
    disabled: !server.enabled,
    oauth: server.auth?.type === "oauth" ? { status: server.auth.oauthStatus } : false,
    status: status === "connected" ? "connected" : status === "error" ? "failed" : status === "connecting" ? "connecting" : server.enabled ? "unknown" : "disabled",
    tools: [],
    error: server.state?.error,
  };
}

function toUiSkill(skill, content) {
  return {
    name: skill.name,
    description: skill.description,
    content: content ?? "",
    version: skill.currentVersion,
    enabled: skill.enabled,
    updatedAt: Date.parse(skill.updatedAt),
  };
}

class AppServices {
  constructor({ manager, userData, sendToRenderer, getWindow = () => null }) {
    this.manager = manager;
    this.userData = userData;
    this.sendToRenderer = sendToRenderer;
    this.getWindow = getWindow;
    this.logger = manager.logger;
    this.config = manager.config;
    this.configStore = manager.configStore ?? new ConfigStore(path.join(userData, "config.json"));
    this.engineEvents = manager.engineEvents ?? new EventEmitter();
    this.readyPromise = null;
    this.closed = false;
    this.remoteGateway = null;
    this.taskStore = new TaskStore({ filePath: path.join(userData, "runtime", "tasks.json"), logger: this.logger });
    this.engine = new OpenCodeEngineAdapter({
      request: (method, url, body, context) => manager.request(method, url, body, context),
      eventSource: this.engineEvents,
      logger: this.logger,
    });
    this.runner = new TaskRunner({
      store: this.taskStore,
      engine: this.engine,
      logger: this.logger,
      contextLimit: this.config.runtime?.contextLimit ?? 128000,
    });
    this.taskLeases = new Map();
    this.scheduler = new Scheduler({
      store: this.taskStore,
      runner: this.runner,
      filePath: path.join(userData, "runtime", "schedules.json"),
      logger: this.logger,
      globalConcurrency: this.config.budget.maxConcurrent,
      projectConcurrency: Math.max(2, this.config.runtime?.projectConcurrency ?? 1),
    });
    this.subagentStore = new SubagentStore({ filePath: path.join(userData, "runtime", "subagents.json"), logger: this.logger });
    this.orchestrator = new Orchestrator({ store: this.taskStore, runner: this.runner, engine: this.engine, subagentStore: this.subagentStore, scheduler: this.scheduler, logger: this.logger });
    this.embedding = new EmbeddingService({
      enabled: this.config.memory?.embedding !== false,
      modelId: this.config.memory?.modelId,
      allowRemoteModels: this.config.memory?.allowRemoteModels === true,
      cacheDir: this.config.memory?.modelDir,
      logger: this.logger,
    });
    fs.mkdirSync(path.join(userData, "memory"), { recursive: true });
    this.memoryStore = MemoryStore.open(path.join(userData, "memory", "memory.db"), {
      actor: LOCAL_ACTOR,
      embeddingModel: this.config.memory?.modelId,
      logger: this.logger,
    });
    this.mcpConfig = new McpConfigStore({
      filePath: path.join(userData, "tools", "mcp.json"),
      logger: this.logger,
      onReconnect: () => this.restartActiveSidecar(),
    });
    this.skills = new SkillsStore({ root: path.join(userData, "tools", "skills"), logger: this.logger });
    this.plugins = new PluginStore({ root: path.join(userData, "tools", "plugins"), logger: this.logger });
    this.http = this.config.tools?.httpAllowedDomains?.length
      ? new HttpConnector({ allowedDomains: this.config.tools.httpAllowedDomains, logger: this.logger })
      : { request: async () => { throw new AppError("HTTP_CONNECTOR_DISABLED", "HTTP 连接器未配置域名 allowlist", { status: 403 }); } };
    this.updateService = new UpdateService({ config: { updateUrl: this.config.updates?.url }, logger: this.logger });
    this.governance = new DataGovernanceService(/** @type {ConstructorParameters<typeof DataGovernanceService>[0]} */ ({
      userDataDir: userData,
      taskService: this.taskService,
      memoryService: this.memoryService,
      sessionService: this.sessionService,
      logger: this.logger,
    }));
    this.bindEvents();
  }

  get taskService() {
    return {
      list: (args = {}) => this.taskStore.list({ statuses: args.status === "running" ? ["queued", "planning", "running", "waiting_permission"] : undefined }).map(toUiTask),
      get: (args) => {
        const task = this.taskStore.get(args.id);
        if (!task) throw new AppError("TASK_NOT_FOUND", "任务不存在", { status: 404 });
        return toUiTask(task);
      },
      control: (args) => this.controlTask(args.id, args.action),
      delete: (id) => this.deleteTask(id),
      sweep: (cutoff) => {
        let count = 0;
        for (const task of this.taskStore.list()) {
          if (Date.parse(task.updatedAt) < cutoff && ["succeeded", "failed", "cancelled"].includes(task.status)) {
            this.deleteTask(task.id);
            count += 1;
          }
        }
        return count;
      },
    };
  }

  get memoryService() {
    return {
      list: () => this.memoryStore.list({}, LOCAL_ACTOR).map(toUiMemory),
      search: (args) => this.memoryStore.search({ query: args.query, topK: args.limit ?? args.topK, projectId: args.projectId, agentId: args.agentId }, LOCAL_ACTOR),
      write: (args) => this.memoryStore.upsert({ ...args, projectId: args.projectId ?? this.manager.activeProject?.id }, LOCAL_ACTOR),
      delete: (id) => this.deleteMemory(id),
      sweep: (cutoff) => {
        let count = 0;
        for (const memory of this.memoryStore.list({ limit: 500 }, LOCAL_ACTOR, { includeExpired: true })) {
          if (Date.parse(memory.updatedAt) < cutoff) {
            this.deleteMemory(memory.id);
            count += 1;
          }
        }
        return count;
      },
    };
  }

  get sessionService() {
    return {
      list: async () => (await this.manager.listAllSessions()).sessions ?? [],
      delete: (id) => this.manager.request("DELETE", `/session/${id}`),
    };
  }

  async init() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const ready = await this.manager.ready();
      if (!ready.ok) throw new AppError("ENGINE_UNAVAILABLE", ready.error ?? "引擎未就绪", { status: 503 });
      const { probeEngine } = require("./engine-contract");
      const contract = await probeEngine(this.manager.activeSidecar);
      this.config.engine.version = contract.version.raw;
      const providers = await this.manager.request("GET", "/config/providers");
      if (providers.ok) {
        const defaults = providers.data?.default ?? {};
        const fallback = defaults["opencode-go"];
        const provider = (providers.data?.providers ?? []).find((item) => item.id === "opencode-go");
        const model = fallback && provider?.models?.[fallback] ? fallback : Object.keys(provider?.models ?? {})[0];
        if (model) this.runner.defaultModel = { providerID: "opencode-go", modelID: model, limit: provider.models[model]?.limit };
        else {
          const firstProvider = (providers.data?.providers ?? [])[0];
          const firstModel = Object.keys(firstProvider?.models ?? {})[0];
          if (firstProvider && firstModel) this.runner.defaultModel = { providerID: firstProvider.id, modelID: firstModel, limit: firstProvider.models[firstModel]?.limit };
        }
      }
      for (const task of this.taskStore.list({ statuses: ["queued", "planning", "running", "waiting_permission"] })) this.ensureTaskLease(task);
      this.scheduler.start();
      this.startRetentionSweep();
      void this.embedding.start().then((status) => {
        if (status.ready) {
          this.memoryStore.embedding = async (text) => {
            const result = await this.embedding.embed([text]);
            return result.vectors?.[0] ?? null;
          };
          this.memoryStore.embeddingModel = status.modelId;
        }
      });
      await this.startMcp();
      await this.restartActiveSidecar();
      const mcpState = await this.manager.request("GET", "/mcp");
      if (!mcpState.ok || !mcpState.data?.["my-agent-native"]) {
        throw new AppError("NATIVE_MCP_UNAVAILABLE", "opencode 未发现原生 MCP 服务", { status: 502, details: { status: mcpState.status } });
      }
      await this.applyRemoteAccess();
      return { ok: true };
    })().catch((err) => {
      this.logger.error("app services initialization failed", { error: err.message });
      throw err;
    });
    return this.readyPromise;
  }

  ready() {
    return this.readyPromise ?? this.init();
  }

  emit(type, properties = {}) {
    const event = {
      id: crypto.randomUUID(),
      type,
      projectId: properties.projectId ?? this.manager.activeProject?.id,
      timestamp: Date.now(),
      properties,
    };
    this.sendToRenderer({ type: "runtime.event", properties: { event } });
    return event;
  }

  ensureTaskLease(task) {
    if (!task?.id) return;
    if (["succeeded", "failed", "cancelled", "paused"].includes(task.status)) {
      this.releaseTaskLease(task.id);
      return;
    }
    if (!this.taskLeases.has(task.id)) {
      const release = this.manager.pool.acquire?.(task.projectId);
      if (release) this.taskLeases.set(task.id, release);
    }
  }

  releaseTaskLease(taskId) {
    const release = this.taskLeases.get(taskId);
    if (!release) return;
    release();
    this.taskLeases.delete(taskId);
  }

  bindEvents() {
    const forward = (source, names) => {
      for (const name of names) source.on(name, (payload) => this.emit(name, payload));
    };
    for (const name of ["task.updated", "task.removed", "task.failed", "task.cancelled", "task.paused", "task.resumed", "task.succeeded", "step.started", "step.succeeded", "step.failed", "budget.updated", "permission.requested", "permission.replied", "plan.updated", "context.compacted", "model.routed"]) {
      this.runner.on(name, (payload) => {
        const task = payload.task ?? this.taskStore.get(payload.taskId);
        if (task) this.ensureTaskLease(task);
        this.emit(name, payload);
      });
    }
    forward(this.scheduler, ["schedule.registered", "schedule.triggered"]);
    this.scheduler.on("task.queued", (payload) => {
      const task = this.taskStore.get(payload.taskId);
      if (task) this.ensureTaskLease(task);
      this.emit("task.queued", payload);
    });
    forward(this.orchestrator, ["subagent.created", "subagent.updated", "subagent.succeeded", "subagent.failed", "subagent.cancelled", "subagent.retried"]);
  }

  async restartActiveSidecar() {
    const project = this.manager.activeProject;
    if (!project) return;
    const tasks = this.taskStore.list({ projectId: project.id }).filter((task) => ["queued", "planning", "running", "waiting_permission"].includes(task.status));
    for (const task of tasks) this.releaseTaskLease(task.id);
    await this.manager.pool.stop(project.id);
    this.manager.eventStream?.stop();
    this.manager.eventStream = null;
    this.manager.active = null;
    await this.manager.activate(project.id);
    for (const task of tasks) this.ensureTaskLease(this.taskStore.get(task.id) ?? task);
  }

  projectEnvironment(_projectId) {
    const native = this.mcpServer?.url
      ? { url: this.mcpServer.url, headers: { Authorization: `Bearer ${this.mcpServer.token}` } }
      : null;
    const inline = new OpencodeInlineConfig({
      mcpServers: this.mcpConfig.list(),
      nativeMcp: native,
      plugins: this.plugins.enabledSpecs(),
      permission: this.config.engine?.permission,
      compaction: this.config.engine?.compaction ?? { auto: true, prune: true },
      skillsDir: path.join(this.userData, "tools", "skills"),
    });
    return inline.environment();
  }

  async createTask(input) {
    if (!input?.projectId || !input?.goal?.trim()) throw new AppError("INVALID_TASK", "projectId 和 goal 必填", { status: 400 });
    if (!this.manager.store.get(input.projectId)) throw new AppError("PROJECT_NOT_FOUND", "项目不存在", { status: 404 });
    const task = this.taskStore.create({
      projectId: input.projectId,
      title: input.title?.trim() || input.goal.trim().slice(0, 80),
      goal: input.goal.trim(),
      model: this.runner.defaultModel,
      budget: {
        maxSteps: input.budget?.maxSteps,
        maxDurationMs: input.budget?.maxDurationMs,
        maxTokens: input.budget?.maxTokens,
        maxCostUsd: input.budget?.maxCost,
        maxToolConcurrency: input.budget?.maxToolConcurrency,
        maxSubagentConcurrency: input.budget?.maxAgentConcurrency,
      },
      trigger: input.trigger ?? { type: "manual" },
    });
    this.ensureTaskLease(task);
    if (task.trigger?.type === "cron") {
      this.scheduler.register({ name: task.id, projectId: task.projectId, trigger: task.trigger, task: { title: task.title, goal: task.goal, budget: task.budget } });
    } else {
      this.scheduler.enqueue(task.id);
    }
    this.emit("task.updated", { task: toUiTask(task) });
    return toUiTask(task);
  }

  async controlTask(id, action, options = {}) {
    let task;
    if (action === "pause") task = await this.runner.pause(id);
    else if (action === "resume") task = await this.runner.resume(id, { confirmRecovery: options.confirmRecovery === true });
    else if (action === "cancel") {
      task = await this.runner.cancel(id);
    } else if (action === "start") {
      task = this.taskStore.update(id, (current) => transitionTask(current, "queued"));
      this.scheduler.enqueue(id);
    } else throw new AppError("INVALID_TASK_ACTION", "不支持的任务操作", { status: 400 });
    this.ensureTaskLease(task);
    this.emit("task.updated", { task: toUiTask(task) });
    return toUiTask(task);
  }

  async deleteTask(id) {
    const task = this.taskStore.get(id);
    if (!task) return { ok: true };
    if (!["succeeded", "failed", "cancelled"].includes(task.status)) await this.controlTask(id, "cancel");
    const raw = this.taskStore.storage.read();
    raw.tasks = raw.tasks.filter((item) => item.id !== id);
    this.taskStore.storage.write(raw);
    this.releaseTaskLease(id);
    this.emit("task.removed", { taskId: id });
    return { ok: true };
  }

  memoryStatus() {
    const store = this.memoryStore.status();
    const embedding = this.embedding.status();
    return {
      available: store.available,
      mode: store.mode === "degraded" ? "lexical" : embedding.ready && store.vector ? "hybrid" : "lexical",
      model: embedding.ready ? embedding.modelId : undefined,
      dimensions: store.dimensions ?? embedding.dimension ?? undefined,
      memories: store.memories,
      sources: store.sources,
      error: store.error ?? embedding.error ?? undefined,
    };
  }

  listMemories() {
    return this.memoryStore.list({}, LOCAL_ACTOR).map(toUiMemory);
  }

  searchMemories(query, options = {}) {
    return this.memoryStore.search({
      query,
      topK: options.topK ?? 10,
      projectId: options.projectId ?? this.manager.activeProject?.id,
      agentId: options.agentId,
    }, LOCAL_ACTOR);
  }

  createMemory(input) {
    const memory = this.memoryStore.upsert({
      ...input,
      projectId: input.scope === "project" ? input.projectId ?? this.manager.activeProject?.id : input.projectId,
      agentId: input.scope === "agent" ? input.agentId ?? "main" : input.agentId,
    }, LOCAL_ACTOR);
    this.emit("memory.updated", { memory: toUiMemory(memory) });
    return toUiMemory(memory);
  }

  updateMemory(id, patch) {
    const memory = this.memoryStore.update(id, patch, LOCAL_ACTOR);
    this.emit("memory.updated", { memory: toUiMemory(memory) });
    return toUiMemory(memory);
  }

  deleteMemory(id) {
    this.memoryStore.remove(id, LOCAL_ACTOR);
    this.emit("memory.removed", { memoryId: id });
    return { ok: true };
  }

  async reindexMemories() {
    const memories = this.memoryStore.list({ limit: 500 }, LOCAL_ACTOR);
    for (const memory of memories) {
      this.memoryStore._deleteVectors(memory.id);
      this.memoryStore.db.prepare("DELETE FROM chunks WHERE memory_id = ?").run(memory.id);
      const row = this.memoryStore._findById(memory.id);
      const chunks = await this.memoryStore._prepareChunks(memory.content);
      this.memoryStore._insertChunks(row, chunks, Date.now());
    }
    return { ok: true, indexed: memories.length };
  }

  listMemorySources() {
    return this.memoryStore.listSources({ limit: 500 }, LOCAL_ACTOR);
  }

  async indexMemorySource(input) {
    const project = this.manager.activeProject;
    if (!project) throw new AppError("PROJECT_NOT_FOUND", "当前没有项目", { status: 404 });
    if (input.type === "url") {
      const response = await this.http.request({ method: "GET", url: input.url });
      const content = String(response.body ?? "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (!content) throw new AppError("MEMORY_SOURCE_EMPTY", "URL 没有可索引文本", { status: 422 });
      const memory = this.memoryStore.upsert({
        scope: "project",
        projectId: project.id,
        type: "document",
        content,
        source: { sourceType: "url", uri: response.url ?? input.url, title: input.url, contentHash: crypto.createHash("sha256").update(content).digest("hex") },
      }, LOCAL_ACTOR);
      this.emit("memory.updated", { memory: toUiMemory(memory) });
      return { ok: true, indexed: 1, skipped: 0 };
    }

    const root = path.resolve(input.path || project.path);
    const relative = path.relative(path.resolve(project.path), root);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new AppError("MEMORY_PATH_BLOCKED", "只能索引当前项目目录", { status: 403 });
    const extensions = new Set([".md", ".markdown", ".txt", ".json", ".jsonc", ".csv", ".log", ".js", ".jsx", ".ts", ".tsx", ".py", ".java", ".go", ".rs", ".css", ".html"]);
    const skipDirs = new Set(["node_modules", ".git", "dist", "release", "release-tmp", "coverage"]);
    let indexed = 0;
    let skipped = 0;
    const walk = async (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (indexed >= 500) return;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { skipped += 1; continue; }
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) await walk(full);
          continue;
        }
        if (!entry.isFile() || !extensions.has(path.extname(entry.name).toLowerCase())) continue;
        const stat = fs.statSync(full);
        if (stat.size > 1024 * 1024) { skipped += 1; continue; }
        const content = fs.readFileSync(full, "utf8");
        if (!content.trim()) { skipped += 1; continue; }
        const memory = this.memoryStore.upsert({
          scope: "project",
          projectId: project.id,
          type: "document",
          content,
          source: { sourceType: "file", uri: full, title: path.relative(project.path, full), mimeType: "text/plain", sizeBytes: stat.size },
        }, LOCAL_ACTOR);
        this.emit("memory.updated", { memory: toUiMemory(memory) });
        indexed += 1;
      }
    };
    await walk(root);
    return { ok: true, indexed, skipped };
  }

  async startMcp() {
    if (this.mcpServer) return;
    const registry = new ToolRegistry({ logger: this.logger });
    const { registerNativeTools } = require("./tools/native-tools");
    registerNativeTools(registry, {
      task: this.taskService,
      memory: this.memoryService,
      http: this.http,
      diagnostics: () => this.metricsSnapshot(),
    });
    this.mcpServer = new McpHttpServer({
      registry,
      logger: this.logger,
      approve: async () => false,
    });
    await this.mcpServer.start();
  }

  listMcpServers() {
    return this.mcpConfig.list().map(toUiMcp);
  }

  async saveMcpServer(input) {
    const id = String(input.name ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    if (!id) throw new AppError("MCP_CONFIG_INVALID", "MCP 名称不合法", { status: 400 });
    const common = { id, name: input.name, enabled: !input.disabled };
    if (input.type === "local") {
      const command = input.command ?? [];
      this.mcpConfig.upsert({ ...common, transport: "stdio", command: command[0], args: command.slice(1), env: input.environment });
    } else {
      this.mcpConfig.upsert({ ...common, transport: "streamable-http", url: input.url, headers: input.headers, auth: input.oauth ? { type: "oauth", oauthStatus: "not_connected" } : { type: "none" } });
    }
    await this.restartActiveSidecar();
    return this.listMcpServers();
  }

  async deleteMcpServer(name) {
    const id = String(name).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    this.mcpConfig.remove(id);
    await this.restartActiveSidecar();
    return this.listMcpServers();
  }

  async toggleMcpServer(name, disabled) {
    const id = String(name).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    this.mcpConfig.setEnabled(id, !disabled);
    await this.restartActiveSidecar();
    return this.listMcpServers();
  }

  async reconnectMcpServer(name) {
    const id = String(name).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    await this.mcpConfig.reconnect(id);
    return this.listMcpServers();
  }

  listSkills() {
    return this.skills.list({ includeContent: true }).map((skill) => toUiSkill(skill, this.skills.get(skill.id).content));
  }

  async saveSkill(input) {
    const id = String(input.name ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    if (!id) throw new AppError("SKILL_INVALID", "Skill 名称不合法", { status: 400 });
    const existing = this.skills.readCatalog().skills.find((skill) => skill.id === id);
    if (existing && input.content === this.skills.get(id).content && typeof input.enabled === "boolean") {
      this.skills.setEnabled(id, input.enabled);
    } else if (existing) {
      this.skills.update(id, { name: input.name, description: input.description, content: input.content });
      if (typeof input.enabled === "boolean") this.skills.setEnabled(id, input.enabled);
    } else {
      this.skills.create(id, { name: input.name, description: input.description, content: input.content, enabled: input.enabled });
    }
    await this.restartActiveSidecar();
    return this.listSkills();
  }

  async deleteSkill(name) {
    const id = String(name).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    this.skills.remove(id);
    await this.restartActiveSidecar();
    return this.listSkills();
  }

  async runSkill(name, args = "") {
    const id = String(name).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    const content = this.skills.get(id).content;
    let sessionId = this.manager.activeProject?.lastSessionId;
    if (!sessionId) {
      const created = await this.manager.request("POST", "/session", { title: `/${id}` });
      sessionId = created.data?.id;
    }
    if (!sessionId) throw new AppError("SKILL_SESSION_FAILED", "无法创建技能会话", { status: 502 });
    const result = await this.manager.request("POST", `/session/${sessionId}/message`, {
      model: { providerID: this.runner.defaultModel.providerID, modelID: this.runner.defaultModel.modelID },
      parts: [{ type: "text", text: `${content}\n\nArguments: ${args}` }],
    });
    return { ok: result.ok, sessionId };
  }

  listTasks() {
    return this.taskStore.list().map(toUiTask);
  }

  toUiSubagent(record) {
    const usage = record.usage ?? {};
    return {
      id: record.id,
      parentTaskId: record.parentTaskId,
      parentSessionId: record.parentSessionId,
      childSessionId: record.childSessionId ?? undefined,
      agentName: record.agentName,
      prompt: record.prompt,
      status: record.status,
      usage: {
        steps: usage.steps ?? 0,
        tokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
        cost: usage.costUsd ?? 0,
        durationMs: usage.elapsedMs ?? 0,
      },
      error: record.error?.message ?? record.error ?? undefined,
      createdAt: Date.parse(record.createdAt),
      updatedAt: Date.parse(record.updatedAt),
    };
  }

  listSubagents() {
    return this.orchestrator.listSubagents({ ownerId: "local", tenantId: "local", projectId: this.manager.activeProject?.id, agentId: "main", capabilities: ["agents:manage"] });
  }

  listSubagentRuns() {
    return this.orchestrator.list({}, { ownerId: "local", tenantId: "local", projectId: this.manager.activeProject?.id, agentId: "main", capabilities: ["agents:manage"] }).map((record) => this.toUiSubagent(record));
  }

  async delegateTask(input) {
    const projectId = this.manager.activeProject?.id;
    let parentTaskId = input.parentTaskId;
    if (!parentTaskId) {
      let parent = this.taskStore.list({ projectId }).find((task) => task.sessionId === input.parentSessionId);
      if (!parent) {
        parent = this.taskStore.create({
          projectId,
          title: "会话委派",
          goal: input.prompt,
          sessionId: input.parentSessionId,
          status: "paused",
          model: this.runner.defaultModel,
          plan: { steps: [] },
        });
      }
      parentTaskId = parent.id;
    }
    const record = await this.orchestrator.delegate({
      parentTaskId,
      parentSessionId: input.parentSessionId,
      agentName: input.agentName,
      prompt: input.prompt,
    }, { ownerId: "local", tenantId: "local", projectId, agentId: "main", capabilities: ["agents:manage"] });
    return this.toUiSubagent(record);
  }

  cancelSubagent(id) {
    return this.orchestrator.cancel(id, { ownerId: "local", tenantId: "local", projectId: this.manager.activeProject?.id, agentId: "main", capabilities: ["agents:manage"] }).then((record) => this.toUiSubagent(record));
  }

  metricsSnapshot() {
    const snapshot = this.manager.metrics.snapshot();
    return {
      requests: snapshot.totalRequests,
      errors: snapshot.errorRequests,
      retries: snapshot.retries,
      p95LatencyMs: snapshot.p95Ms,
      activeTasks: this.runner.runs.size,
      sidecars: [...this.manager.pool.entries.entries()].map(([projectId, entry]) => ({
        projectId,
        state: entry.sidecar.state,
        port: entry.sidecar.port,
        restartCount: entry.sidecar.restartAttempt,
      })),
      budget: {
        tokensUsed: snapshot.usage.all.tokens,
        costUsed: snapshot.usage.all.cost,
        dailyCost: Object.values(snapshot.usage.daily).reduce((sum, item) => sum + item.cost, 0),
        monthlyCost: Object.values(snapshot.usage.monthly).reduce((sum, item) => sum + item.cost, 0),
      },
    };
  }

  /** @returns {Record<string, *>} */
  getSettings() {
    return {
      ...this.configStore.read(),
      updateUrl: this.configStore.read().updates?.url,
      logRetentionDays: this.configStore.read().dataRetention?.logsDays ?? 30,
      taskRetentionDays: this.configStore.read().dataRetention?.tasksDays ?? 90,
      memoryRetentionDays: this.configStore.read().dataRetention?.memoriesDays ?? 365,
    };
  }

  /** @param {Record<string, *>} [patch] */
  async saveSettings(patch = {}) {
    const next = { ...patch };
    if (patch.updateUrl !== undefined) {
      next.updates = { ...(next.updates ?? {}), url: patch.updateUrl };
      delete next.updateUrl;
    }
    if (patch.logRetentionDays !== undefined || patch.taskRetentionDays !== undefined || patch.memoryRetentionDays !== undefined) {
      next.dataRetention = {
        logsDays: patch.logRetentionDays ?? this.config.dataRetention?.logsDays ?? 30,
        tasksDays: patch.taskRetentionDays ?? this.config.dataRetention?.tasksDays ?? 90,
        memoriesDays: patch.memoryRetentionDays ?? this.config.dataRetention?.memoriesDays ?? 365,
      };
      delete next.logRetentionDays;
      delete next.taskRetentionDays;
      delete next.memoryRetentionDays;
    }
    const saved = this.configStore.update(next);
    Object.assign(this.config, saved);
    Object.assign(this.manager.config, saved);
    this.manager.pool.configure?.(saved);
    if (this.manager.budget) this.manager.budget.config = saved.budget;
    this.updateService.config = { updateUrl: saved.updates?.url };
    if (patch.remoteAccess) await this.applyRemoteAccess();
    return this.getSettings();
  }

  async configureRemoteAccess(settings) {
    const current = this.config.remoteAccess ?? {};
    const enabled = settings.enabled === true;
    const host = settings.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1";
    const port = Number.isInteger(settings.port) && settings.port >= 0 && settings.port <= 65535 ? settings.port : 0;
    const token = settings.token || current.token || crypto.randomBytes(32).toString("base64url");
    const allowApprovals = settings.allowApprovals === true;
    const approvalToken = allowApprovals ? settings.approvalToken || current.approvalToken || crypto.randomBytes(32).toString("base64url") : undefined;
    const saved = await this.saveSettings({ remoteAccess: { ...current, enabled, host, port, token, allowApprovals, approvalToken } });
    await this.applyRemoteAccess();
    return { ...saved.remoteAccess, port: this.remoteGateway?.port ?? port, token, approvalToken };
  }

  async applyRemoteAccess() {
    const settings = this.config.remoteAccess;
    if (!settings?.enabled) {
      this.remoteGateway?.stop();
      this.remoteGateway = null;
      return;
    }
    if (this.remoteGateway) {
      this.remoteGateway.stop();
      this.remoteGateway = null;
    }
    this.remoteGateway = new RemoteGateway({
      host: settings.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
      port: settings.port ?? 0,
      token: settings.token,
      allowApprovals: settings.allowApprovals === true,
      approvalToken: settings.approvalToken,
      deviceStorePath: path.join(this.userData, "runtime", "remote-devices.json"),
      logger: this.logger,
      taskService: {
        list: () => this.listTasks(),
        get: (id) => this.taskService.get({ id }),
        decide: async (id, action, body) => {
          if (action === "reject") return this.controlTask(id, "cancel");
          if (!body.permissionId) return this.controlTask(id, "resume", { confirmRecovery: body.confirmRecovery === true });
          return this.runner.replyPermission(id, body.permissionId, body.response ?? "once");
        },
      },
    });
    await this.remoteGateway.start();
    this.config.remoteAccess.port = this.remoteGateway.port;
  }

  async exportData() {
    const { dialog } = require("electron");
    const win = this.getWindow();
    if (!win || win.isDestroyed()) throw new AppError("WINDOW_UNAVAILABLE", "窗口不可用", { status: 503 });
    const data = await this.governance.export();
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `my-agent-export-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (canceled || !filePath) return { ok: true, canceled: true };
    require("fs").writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    return { ok: true, filePath };
  }

  deleteData(scope, id) {
    return this.governance.delete(scope, id);
  }

  startRetentionSweep() {
    const run = () => {
      const result = this.governance.sweep({
        taskDays: this.config.dataRetention?.tasksDays ?? 90,
        memoryDays: this.config.dataRetention?.memoriesDays ?? 365,
      });
      if (result.tasks || result.memories) this.logger.info("retention sweep completed", result);
    };
    run();
    this.retentionTimer = setInterval(run, 24 * 60 * 60 * 1000);
    this.retentionTimer.unref?.();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    for (const release of this.taskLeases.values()) release();
    this.taskLeases.clear();
    await this.scheduler.stop({ drain: false });
    this.orchestrator.close();
    this.runner.close();
    this.engine.close();
    this.remoteGateway?.stop();
    await this.mcpServer?.stop();
    await this.embedding.shutdown();
    this.memoryStore.close();
  }
}

module.exports = { AppServices, toUiTask, toUiMemory, toUiMcp, toUiSkill };
