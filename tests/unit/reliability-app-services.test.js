const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { EventEmitter } = require("events");
const { AppServices } = require("../../src/main/app-services");
const { createDefaultConfig } = require("../../src/main/config-store");
const { spkiSha256 } = require("../../src/main/mobile/tls-certificate");

const silentLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };
const directories = [];
const services = [];

function project(id, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `app-services-${name}-`));
  directories.push(dir);
  return { id, name, path: dir };
}

function setup({ workflows = false } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "app-services-user-"));
  directories.push(userData);
  const projects = new Map();
  const first = project("prj_0123456789ab", "first");
  const second = project("prj_abcdef012345", "second");
  projects.set(first.id, first);
  projects.set(second.id, second);
  const config = createDefaultConfig();
  config.memory = { embedding: false };
  if (workflows) config.runtime = { workflows: { enabled: true } };
  const manager = {
    active: first,
    get activeProject() { return manager.active; },
    config,
    logger: silentLogger,
    engineEvents: new EventEmitter(),
    configStore: { read: () => ({}), update: (patch) => patch },
    store: {
      get: (id) => projects.get(id),
      list: () => [...projects.values()],
    },
    pool: { acquire: () => () => {} },
    request: async () => ({ ok: true, status: 200, data: {} }),
    onRemove: () => {},
    setPermissionReplyHandler: (handler) => { manager.permissionReplyHandler = handler; },
  };
  const instance = new AppServices({ manager, userData, sendToRenderer: () => true });
  instance.scheduler.enqueue = vi.fn();
  services.push(instance);
  return { instance, manager, projects, first, second };
}

afterEach(async () => {
  while (services.length) await services.pop().close();
  while (directories.length) fs.rmSync(directories.pop(), { recursive: true, force: true });
});

describe("AppServices production runtime assembly", () => {
  it("uses complete actors for UI, service and MCP memory paths with project isolation", async () => {
    const { instance, manager, first, second } = setup();
    await instance.createMemory({ scope: "user", content: "shared user token" });
    await instance.createMemory({ scope: "project", projectId: first.id, content: "first project token" });
    await instance.createMemory({ scope: "project", projectId: second.id, content: "second project token" });
    await instance.createMemory({ scope: "agent", projectId: first.id, agentId: "main", content: "main agent token" });
    await instance.createMemory({ scope: "agent", projectId: first.id, agentId: "other", content: "other agent token" });
    await instance.createMemory({
      scope: "agent",
      projectId: first.id,
      agentId: "main",
      content: "sensitive agent token",
      sensitivity: "high",
      acl: { allow: ["agent:main"] },
    });

    const uiResults = await instance.searchMemories("token");
    expect(uiResults.map((item) => item.memory.content).sort()).toEqual([
      "first project token",
      "main agent token",
      "sensitive agent token",
      "shared user token",
    ]);
    const serviceResults = await instance.memoryService.search({ query: "token" }, { source: "service" });
    expect(serviceResults).toHaveLength(4);

    await instance.startMcp();
    const mcpResults = await instance.mcpServer.registry.execute("memory_search", { query: "token" }, {
      source: "mcp",
      permissions: ["memory:read"],
    });
    expect(mcpResults.map((item) => item.memory.content).sort()).toEqual([
      "first project token",
      "main agent token",
      "shared user token",
    ]);
    await instance.mcpServer.registry.execute("memory_write", { content: "mcp project token" }, {
      source: "mcp",
      permissions: ["memory:write"],
      approve: async () => true,
    });
    const upsert = vi.spyOn(instance.memoryStore, "upsert");
    await instance.memoryService.write({ content: "service project token" }, { source: "service" });
    expect(upsert).toHaveBeenCalledWith(expect.any(Object), {
      ownerId: "local",
      tenantId: "local",
      projectId: first.id,
      agentId: "main",
    });

    const secondMemory = instance.memoryStore.list({}, {
      ownerId: "local", tenantId: "local", projectId: second.id, agentId: "main",
    }).find((item) => item.content === "second project token");
    await expect(instance.updateMemory(secondMemory.id, { content: "cross project token" })).rejects.toMatchObject({ code: "MEMORY_FORBIDDEN" });
    manager.active = second;
    const isolated = await instance.searchMemories("token");
    expect(isolated.map((item) => item.memory.content).sort()).toEqual([
      "second project token",
      "shared user token",
    ]);
    expect(isolated.some((item) => item.memory.content === "first project token")).toBe(false);
  });

  it("retries native MCP startup after a failed bind", async () => {
    const { instance } = setup();
    const server = require("../../src/main/tools/mcp-server.js");
    const start = vi.spyOn(server.McpHttpServer.prototype, "start")
      .mockRejectedValueOnce(new Error("address in use"))
      .mockResolvedValueOnce({ port: 1234, url: "http://127.0.0.1:1234/mcp", token: "x".repeat(32) });
    await expect(instance.startMcp()).rejects.toThrow("address in use");
    expect(instance.mcpServer).toBeUndefined();
    await expect(instance.startMcp()).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledTimes(2);
    expect(instance.mcpServer).toBeDefined();
    await instance.mcpServer.stop();
  });

  it("preserves and validates task configuration and deduplicates launch delivery", async () => {
    const { instance, first } = setup();
    const input = {
      projectId: first.id,
      goal: "configured task",
      plan: [{ id: "one", instructions: "work", readOnly: true, retry: { maxAttempts: 2, backoffMs: 5 } }],
      agent: "build",
      model: { providerID: "p", modelID: "primary" },
      stepTimeoutMs: 1234,
      fallbackModels: [{ providerID: "p", modelID: "backup" }],
      launchKey: "workflow-run:node:1",
    };
    const task = await instance.createTask(input);
    expect(task).toMatchObject({
      projectId: first.id,
      agent: "build",
      model: input.model,
      stepTimeoutMs: 1234,
      fallbackModels: input.fallbackModels,
      launchKey: input.launchKey,
      executionKey: input.launchKey,
    });
    expect(task.plan).toHaveLength(1);
    expect(task.plan[0]).toMatchObject({ readOnly: true, retry: input.plan[0].retry });
    const duplicate = await instance.createTask(input);
    expect(duplicate.id).toBe(task.id);
    expect(instance.scheduler.enqueue).toHaveBeenCalledOnce();
    await expect(instance.createTask({ ...input, goal: "different" })).rejects.toMatchObject({ code: "LAUNCH_KEY_CONFLICT" });
    await expect(instance.createTask({ projectId: first.id, goal: "empty", plan: [] })).rejects.toMatchObject({ code: "INVALID_PLAN" });
    await expect(instance.createTask({ projectId: first.id, goal: "bad model", model: { providerID: "p" } })).rejects.toMatchObject({ code: "INVALID_TASK" });
    await expect(instance.createTask({ projectId: first.id, goal: "bad fallback", fallbackModels: [{}] })).rejects.toMatchObject({ code: "INVALID_TASK" });
    await expect(instance.createTask({ projectId: first.id, goal: "bad timeout", stepTimeoutMs: 0 })).rejects.toMatchObject({ code: "INVALID_TASK" });
  });

  it("preserves acceptance settings when registering cron tasks", async () => {
    const { instance, first } = setup();
    instance.scheduler.register = vi.fn();
    await instance.createTask({
      projectId: first.id,
      goal: "scheduled verified task",
      acceptanceCriteria: ["report exists"],
      maxReplans: 2,
      trigger: { type: "cron", cron: "0 9 * * *" },
    });
    expect(instance.scheduler.register).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ acceptanceCriteria: ["report exists"], maxReplans: 2 }),
    }));
  });

  it("unifies task permission approval and rejection through AppServices", async () => {
    const { instance, first } = setup();
    instance.runner.run = vi.fn(async (id) => instance.taskStore.get(id));
    const created = instance.taskStore.create({
      projectId: first.id,
      goal: "permission task",
      status: "waiting_permission",
      sessionId: "ses_1",
      resumeStatus: "running",
      steps: [{ id: "one", status: "waiting_permission", attempts: 1 }],
      checkpoint: { pendingStepId: "one", pendingPermission: { id: "per_1" } },
    });
    const approved = await instance.decideTask(created.id, "approve", { permissionId: "per_1", response: "once" });
    expect(approved.status).toBe("running");
    expect(approved.checkpoint.completedStepIds).toEqual([]);
    const waiting = instance.taskStore.update(created.id, (task) => ({
      ...task,
      status: "waiting_permission",
      resumeStatus: "running",
      checkpoint: { ...task.checkpoint, pendingStepId: "one", pendingPermission: { id: "per_2" } },
      plan: { ...task.plan, steps: [{ ...task.plan.steps[0], status: "waiting_permission" }] },
    }));
    const rejected = await instance.decideTask(waiting.id, "reject", { permissionId: "per_2" });
    expect(rejected.status).toBe("running");
    expect(instance.taskStore.get(created.id).checkpoint.pendingPermission).toBeNull();
  });

  it("局域网远程访问启用自签 HTTPS 并持久化证书，本机监听保持 HTTP", async () => {
    const { instance, first } = setup();
    instance.mobileMdns.start = vi.fn();
    instance.config.remoteAccess = { enabled: true, host: "0.0.0.0", port: 0, allowedOrigins: [], allowApprovals: false };

    await instance.applyRemoteAccess();
    expect(instance.remoteGateway.scheme).toBe("https");
    expect(instance.remoteGateway.certificateSha256).toBeTruthy();
    const certPath = path.join(instance.userData, "runtime", "mobile-tls", "cert.pem");
    const keyPath = path.join(instance.userData, "runtime", "mobile-tls", "key.pem");
    expect(fs.existsSync(certPath)).toBe(true);
    expect(fs.existsSync(keyPath)).toBe(true);
    expect(spkiSha256(fs.readFileSync(certPath))).toBe(instance.remoteGateway.certificateSha256);

    // HTTPS 网关真实可用：无设备凭据访问 /mobile/info 应返回 401
    const status = await new Promise((resolve, reject) => {
      const request = https.request(
        { host: "127.0.0.1", port: instance.remoteGateway.port, path: "/mobile/info", method: "GET", rejectUnauthorized: false, timeout: 3000 },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      request.on("error", reject);
      request.on("timeout", () => { request.destroy(new Error("https 请求超时")); });
      request.end();
    });
    expect(status).toBe(401);

    // 配对二维码 v2 携带 scheme 与指纹；mDNS 广播带上相同信息
    const pairing = await instance.startMobilePairing();
    expect(pairing.scheme).toBe("https");
    expect(pairing.accessMode).toBe("read-only");
    expect(pairing.certificateSha256).toBe(instance.remoteGateway.certificateSha256);
    expect(pairing.qr).toContain("v=2");
    expect(pairing.qr).toContain("scheme=https");
    expect(pairing.qr).toContain(`fp=${encodeURIComponent(instance.remoteGateway.certificateSha256)}`);
    const pairingRecord = [...instance.mobileHub.pairings.values()][0];
    // 配对 scope 始终带上审批动作；allowApprovals=false 时由 RemoteGateway.pairDevice 下发前剥离。
    expect(pairingRecord.scope).toMatchObject({ projectIds: [first.id], capabilities: expect.arrayContaining(["tasks.read"]) });
    expect(pairingRecord.scope.actions).toEqual(expect.arrayContaining(["read", "approve", "reject"]));
    expect(pairingRecord.scope.capabilities).not.toContain("sessions.write");
    const writablePairing = await instance.startMobilePairing({ allowWrites: true });
    expect(writablePairing.accessMode).toBe("read-write");
    expect([...instance.mobileHub.pairings.values()][1].scope.capabilities).toContain("sessions.write");
    expect(instance.mobileMdns.start).toHaveBeenCalledWith(expect.objectContaining({
      scheme: "https",
      fingerprint: instance.remoteGateway.certificateSha256,
    }));

    // 切回仅本机监听：HTTP、无指纹
    instance.config.remoteAccess = { enabled: true, host: "127.0.0.1", port: 0, allowedOrigins: [], allowApprovals: false };
    await instance.applyRemoteAccess();
    expect(instance.remoteGateway.scheme).toBe("http");
    expect(instance.remoteGateway.certificateSha256).toBeNull();

    instance.config.remoteAccess.enabled = false;
    await instance.applyRemoteAccess();
    expect(instance.remoteGateway).toBeNull();
  });

  it("ordinary settings never expose remote credentials or accept protected fields", async () => {
    const { instance } = setup();
    instance.config.remoteAccess = { enabled: true, host: "127.0.0.1", port: 1234, token: "x".repeat(48), approvalToken: "y".repeat(48), allowApprovals: true, allowedOrigins: [] };
    instance.configStore.read = () => instance.config;
    const settings = instance.getSettings();
    expect(settings.remoteAccess).toMatchObject({ tokenConfigured: true, approvalTokenConfigured: true });
    expect(JSON.stringify(settings)).not.toContain(instance.config.remoteAccess.token);
    expect(JSON.stringify(settings)).not.toContain(instance.config.remoteAccess.approvalToken);
    instance.applyRemoteAccess = vi.fn();
    const configured = await instance.configureRemoteAccess({ enabled: false, host: "127.0.0.1", port: 0, allowApprovals: true });
    expect(configured.token).toBeUndefined();
    expect(configured.approvalToken).toBeUndefined();
    expect(JSON.stringify(configured)).not.toContain(instance.config.remoteAccess.token);
    await expect(instance.saveSettings({ engine: { path: "C:\\\\unexpected.exe" } })).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    await expect(instance.saveSettings({ remoteAccess: { token: "z".repeat(48) } })).rejects.toMatchObject({ code: "INVALID_CONFIG" });
  });

  it("workflows 未启用时服务方法明确拒绝而不是静默失败", () => {
    const { instance } = setup();
    // 默认值已改为开启，这里显式关闭以验证拒绝路径，避免依赖默认配置
    instance.config.runtime = { ...instance.config.runtime, workflows: { enabled: false } };
    instance.workflowsEnabled = false;
    let thrown;
    try {
      instance.listWorkflows();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "WORKFLOWS_DISABLED" });
  });

  it("启动失败后 startupRetry 清空 ready 缓存并开启新 attempt", async () => {
    const { instance } = setup();
    // 模拟上一次启动失败缓存了一个 rejected readyPromise
    const failedReady = Promise.reject(Object.assign(new Error("engine down"), { code: "ENGINE_UNAVAILABLE" }));
    failedReady.catch(() => {});
    instance.readyPromise = failedReady;

    expect(instance.startupStatus().status).toBe("idle");
    const snapshot = instance.startupRetry();
    expect(instance.readyPromise).not.toBe(failedReady);
    expect(snapshot.attemptId).toBeTruthy();
    expect(snapshot.status).not.toBe("idle");
    expect(snapshot.phases.some((phase) => phase.status !== "pending")).toBe(true);

    // 假 manager 缺少 ready()，新 attempt 会在 engine.start 失败并允许再次重试
    await new Promise((resolve) => setTimeout(resolve, 100));
    const final = instance.startupStatus();
    expect(final.status).toBe("failed");
    expect(final.error.code).toBeTruthy();
    // 失败后不会锁死：再次 retry 会生成新的 attemptId
    const retried = instance.startupRetry();
    expect(retried.attemptId).not.toBe(snapshot.attemptId);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  it("workflow 端到端装配：定义 → 运行 → 子任务执行 → 依赖注入 → 成功", async () => {
    const { instance, first } = setup({ workflows: true });
    // 假 runner：createTask → scheduler.enqueue 直接触发任务成功，产出 JSON 结果
    instance.runner.run = vi.fn(async (taskId) => instance.taskStore.update(taskId, (current) => ({
      ...current,
      status: "succeeded",
      sessionId: `ses_${taskId}`,
      plan: { ...(current.plan ?? { steps: [] }), steps: [{ id: "step-1", title: "run", status: "succeeded", result: '{"value":"done"}' }] },
      budget: { ...(current.budget ?? {}), usage: { steps: 1, inputTokens: 4, outputTokens: 6, costUsd: 0 } },
    })));
    instance.scheduler.enqueue = vi.fn(async (taskId) => { await instance.runner.run(taskId); });

    const nodeBudget = { maxSteps: 5, maxTokens: 500, maxCostUsd: 5 };
    const nodeRetry = { maxAttempts: 1, backoffMs: 1, maxBackoffMs: 2 };
    const definition = instance.createWorkflow({
      projectId: first.id,
      name: "装配冒烟",
      description: "e2e",
      nodes: [
        { id: "up", title: "上游", agentName: "reviewer", prompt: "执行上游", budget: nodeBudget, retry: nodeRetry, timeoutMs: 5000, idempotencyKey: "up-k" },
        { id: "down", title: "下游", agentName: "reviewer", prompt: "执行下游", dependsOn: ["up"], inputFrom: [{ stepId: "up", path: "$.value", alias: "text" }], budget: nodeBudget, retry: nodeRetry, timeoutMs: 5000, idempotencyKey: "down-k" },
      ],
      budget: { maxSteps: 20, maxDurationMs: 60_000, maxTokens: 4000, maxCostUsd: 20, maxParallel: 2 },
    });

    const started = await instance.startWorkflowRun({ definitionId: definition.id, input: { q: 1 } });
    let final = instance.workflowStore.getRun(started.id);
    for (let attempt = 0; attempt < 150 && !["succeeded", "failed", "cancelled"].includes(final.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      final = instance.workflowStore.getRun(started.id);
    }

    expect(final.status).toBe("succeeded");
    const up = final.nodes.find((node) => node.nodeId === "up");
    const down = final.nodes.find((node) => node.nodeId === "down");
    expect(up.status).toBe("succeeded");
    expect(down.status).toBe("succeeded");
    // 无 outputSchema：rawResult 保留解析后的 JSON，output=null（plan §5.4）
    expect(down.rawResult).toEqual({ value: "done" });
    expect(down.output).toBeNull();
    expect(down.validation).toMatchObject({ validated: false });

    // 子任务经 launchKey 幂等创建，且下游 goal 注入了上游结果快照
    expect(instance.taskStore.get(down.childTaskId).launchKey).toBe(`workflow:${down.launchKey}`);
    const downGoal = instance.taskStore.get(down.childTaskId).goal;
    expect(downGoal).toContain("[上游节点结果 JSON");
    // inputFrom.alias 决定注入键名（text），值来自上游 $.value
    expect(downGoal).toContain('"text": "done"');
    // 运行 usage 汇总自子任务
    expect(final.usage.steps).toBe(2);
    expect(final.usage.totalTokens).toBe(20);
  });

  it("失败运行可人工重试：run 进入 recovering、节点运行期字段重置、尝试号递增后成功", async () => {
    const { instance, first } = setup({ workflows: true });
    let failuresLeft = 1;
    instance.runner.run = vi.fn(async (taskId) => {
      const task = instance.taskStore.get(taskId);
      if (task.title === "会失败" && failuresLeft > 0) {
        failuresLeft -= 1;
        return instance.taskStore.update(taskId, (current) => ({
          ...current,
          status: "failed",
          error: { code: "BOOM", message: "第一次失败" },
        }));
      }
      return instance.taskStore.update(taskId, (current) => ({
        ...current,
        status: "succeeded",
        sessionId: `ses_${taskId}`,
        plan: { ...(current.plan ?? { steps: [] }), steps: [{ id: "step-1", status: "succeeded", result: '{"value":"ok"}' }] },
        budget: { ...(current.budget ?? {}), usage: { steps: 1, inputTokens: 2, outputTokens: 3, costUsd: 0 } },
      }));
    });
    instance.scheduler.enqueue = vi.fn(async (taskId) => { await instance.runner.run(taskId); });

    const nodeBudget = { maxSteps: 5, maxTokens: 500, maxCostUsd: 5 };
    const nodeRetry = { maxAttempts: 1, backoffMs: 1, maxBackoffMs: 2 };
    const definition = instance.createWorkflow({
      projectId: first.id,
      name: "重试冒烟",
      nodes: [{ id: "flaky", title: "会失败", agentName: "reviewer", prompt: "执行", budget: nodeBudget, retry: nodeRetry, timeoutMs: 5000, idempotencyKey: "flaky-k" }],
      budget: { maxSteps: 20, maxDurationMs: 60_000, maxTokens: 4000, maxCostUsd: 20, maxParallel: 2 },
    });

    const started = await instance.startWorkflowRun({ definitionId: definition.id });
    let failedRun = instance.workflowStore.getRun(started.id);
    for (let attempt = 0; attempt < 150 && failedRun.status !== "failed"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      failedRun = instance.workflowStore.getRun(started.id);
    }
    expect(failedRun.status).toBe("failed");
    const failedNode = failedRun.nodes[0];
    expect(failedNode.status).toBe("failed");
    expect(failedNode.attempt).toBe(1);
    expect(failedNode.launchKey).toBe(`${started.id}:flaky:1`);
    expect(failedNode.childTaskId).toBeTruthy();

    const retried = instance.retryWorkflowRun(started.id);
    // 重试必须把 run 从终态 failed 拉回 recovering（否则 runner.start 直接返回，重试是空操作）
    expect(retried.status).toBe("recovering");
    expect(retried.nodes[0].status).toBe("pending");
    expect(retried.nodes[0].childTaskId).toBeNull();
    expect(retried.nodes[0].launchKey).toBeNull();

    let final = instance.workflowStore.getRun(started.id);
    for (let attempt = 0; attempt < 150 && !["succeeded", "failed", "cancelled"].includes(final.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      final = instance.workflowStore.getRun(started.id);
    }
    expect(final.status).toBe("succeeded");
    const node = final.nodes[0];
    expect(node.attempt).toBe(2);
    expect(node.launchKey).toBe(`${started.id}:flaky:2`);
    expect(node.childTaskId).not.toBe(failedNode.childTaskId);
    // 重试走的是全新 launch，不应触发"恢复旧 child task"分支
    const events = instance.workflowStore.listEvents(started.id);
    expect(events.filter((event) => event.type === "workflow.run.retry")).toHaveLength(1);
    expect(events.some((event) => event.type === "workflow.node.recovered")).toBe(false);
  });
});
