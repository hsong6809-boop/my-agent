const fs = require("fs");
const os = require("os");
const path = require("path");
const { RemoteGateway } = require("../../src/main/remote-gateway");
const { MobileHub } = require("../../src/main/mobile/mobile-hub");
const { createMobileExtension } = require("../../src/main/mobile/mobile-routes");

const MASTER_TOKEN = "token-".padEnd(48, "a");

let gateway;
let hub;

afterEach(async () => {
  hub?.stop();
  hub = null;
  if (gateway) {
    gateway.stop();
    gateway = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

function canonical(value) {
  return String(value).replaceAll("\\", "/").toLowerCase();
}

async function request(port, requestPath, options = {}) {
  return fetch(`http://127.0.0.1:${port}${requestPath}`, options);
}

/** 构造带手机扩展的网关 + 可控的假 manager */
function setupGateway({ managerOverrides = {}, sendMessageAckWaitMs, allowApprovals = false, tasks, pairRateLimit, serviceOverrides = {} } = {}) {
  hub = new MobileHub();
  const project = { id: "prj_000000000001", name: "demo", path: "D:\\work\\demo", pinned: false };
  const sidecar = {
    request: async (method, enginePath) => {
      if (method === "GET" && enginePath === "/session/ses_1") {
        return { ok: true, status: 200, data: { id: "ses_1", directory: "D:\\work\\demo" } };
      }
      if (method === "GET" && enginePath === "/session/ses_other") {
        return { ok: true, status: 200, data: { id: "ses_other", directory: "D:\\work\\elsewhere" } };
      }
      return { ok: false, status: 404, data: "not found", error: { code: "NOT_FOUND", message: "not found", status: 404 } };
    },
  };
  const manager = {
    store: {
      get: (id) => (id === project.id ? project : null),
      list: () => [project],
      upsertByPath: (dir) => (canonical(dir) === canonical(project.path) ? project : { ...project, id: "prj_ffffffffffff", path: dir }),
    },
    pool: { get: (id) => (id === project.id ? sidecar : null) },
    activeProject: project,
    eventStream: { connected: true },
    list: () => ({ projects: [project], activeProjectId: project.id }),
    listAllSessions: async () => ({
      ok: true,
      source: "index",
      sessions: [
        { id: "ses_1", title: "demo 会话", directory: "D:\\work\\demo", time: { created: 1, updated: 2 } },
        { id: "ses_other", title: "别处会话", directory: "D:\\work\\elsewhere", time: { created: 1, updated: 3 } },
        { id: "ses_child", title: "子会话", parentID: "ses_1", directory: "D:\\work\\demo", time: { created: 1, updated: 4 } },
      ],
    }),
    request: async (method, enginePath, body) => ({ ok: true, status: 200, data: { method, enginePath, body } }),
    ...managerOverrides,
  };
  gateway = new RemoteGateway({
    token: MASTER_TOKEN,
    allowApprovals,
    onRevokeDevice: (deviceId) => hub.disconnectDevice(deviceId),
    deviceStorePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mobile-")), "devices.json"),
    pairRateLimit,
    taskService: { list: async () => [], get: async () => ({}), decide: async () => ({}) },
  });
  const extension = createMobileExtension({
    gateway,
    hub,
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    services: {
      manager,
      listTasks: async () => tasks ?? [{ id: "task_1", projectId: project.id, status: "running" }],
      decideTask: serviceOverrides.decideTask ?? (async (id, action, body) => ({ id, action, body })),
      getEndpoint: () => ({ host: "192.168.1.10", port: 12345, name: "DESKTOP", version: "1.0.0" }),
      ...(sendMessageAckWaitMs !== undefined ? { sendMessageAckWaitMs } : {}),
    },
  });
  gateway.apiExtensions.push(extension);
  return { manager, project, sidecar };
}

async function pairDeviceOn(port, { pairId, code, deviceId = "phone_1", deviceName = "我的手机", scope, requestedScope } = {}) {
  const pairing = pairId && code ? { pairId, code } : hub.startPairing({ host: "192.168.1.10", port, name: "DESKTOP" }, scope);
  const res = await request(port, "/mobile/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: pairing.pairId, code: pairing.code, deviceId, deviceName, ...(requestedScope ? { scope: requestedScope } : {}) }),
  });
  return { res, body: res.headers.get("content-type")?.includes("json") ? await res.json() : null };
}

function deviceHeaders(token, deviceId = "phone_1") {
  return { Authorization: `Bearer ${token}`, "X-Device-Id": deviceId, "Content-Type": "application/json" };
}

describe("MobileHub 配对码", () => {
  it("生成 6 位一次性配对码和二维码内容", () => {
    hub = new MobileHub();
    const pairing = hub.startPairing({ host: "192.168.1.10", port: 12345, name: "DESKTOP" });
    expect(pairing.code).toMatch(/^\d{6}$/);
    expect(pairing.qr).toContain("liancode://pair");
    expect(pairing.qr).toContain("host=192.168.1.10");
    expect(pairing.qr).toContain("port=12345");
    expect(pairing.qr).not.toContain(pairing.code);
    expect(pairing.expiresAt).toBeGreaterThan(Date.now());
  });

  it("v2 二维码携带 scheme 与证书 SPKI 指纹", () => {
    hub = new MobileHub();
    const pairing = hub.startPairing({
      host: "192.168.1.10",
      port: 12345,
      name: "DESKTOP",
      scheme: "https",
      certificateSha256: "abc123_base64url",
    });
    expect(pairing.qr).toContain("v=2");
    expect(pairing.qr).toContain("scheme=https");
    expect(pairing.qr).toContain("fp=abc123_base64url");
    const withoutTls = hub.startPairing({ host: "127.0.0.1", port: 1, name: "local" });
    expect(withoutTls.qr).toContain("v=2");
    expect(withoutTls.qr).not.toContain("scheme=");
    expect(withoutTls.qr).not.toContain("fp=");
  });

  it("配置远程组网地址时二维码携带 altHost/altPort", () => {
    hub = new MobileHub();
    const pairing = hub.startPairing({
      host: "192.168.1.10",
      port: 12345,
      name: "DESKTOP",
      remoteHost: "100.101.102.103",
      remotePort: 12345,
    });
    expect(pairing.qr).toContain("altHost=100.101.102.103");
    expect(pairing.qr).toContain("altPort=12345");
    const sameAddress = hub.startPairing({ host: "192.168.1.10", port: 1, name: "n", remoteHost: "192.168.1.10", remotePort: 1 });
    expect(sameAddress.qr).not.toContain("altHost");
  });

  it("配对成功后配对码作废，签发的设备 token 存盘只留 hash", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-pair-"));
    const storePath = path.join(dir, "devices.json");
    gateway = new RemoteGateway({ token: MASTER_TOKEN, deviceStorePath: storePath });
    hub = new MobileHub();
    const pairing = hub.startPairing({ host: "h", port: 1, name: "n" });
    const device = hub.confirmPairing(
      { pairId: pairing.pairId, code: pairing.code, deviceId: "phone_1", deviceName: "手机" },
      (id, name) => gateway.pairDevice(id, name),
    );
    expect(device.token).toBeTruthy();
    const raw = fs.readFileSync(storePath, "utf8");
    expect(raw).not.toContain(device.token);
    expect(() =>
      hub.confirmPairing(
        { pairId: pairing.pairId, code: pairing.code, deviceId: "phone_2", deviceName: "" },
        (id, name) => gateway.pairDevice(id, name),
      ),
    ).toThrow(/不存在|已过期/);
  });

  it("配对码错误 5 次后作废", () => {
    gateway = new RemoteGateway({ token: MASTER_TOKEN });
    hub = new MobileHub();
    const pairing = hub.startPairing({ host: "h", port: 1, name: "n" });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(() =>
        hub.confirmPairing({ pairId: pairing.pairId, code: "000000", deviceId: "p", deviceName: "" }, (id, name) => gateway.pairDevice(id, name)),
      ).toThrow(/不正确/);
    }
    expect(() =>
      hub.confirmPairing({ pairId: pairing.pairId, code: "000000", deviceId: "p", deviceName: "" }, (id, name) => gateway.pairDevice(id, name)),
    ).toThrow(/作废/);
  });

  it("过期配对码被拒绝", () => {
    gateway = new RemoteGateway({ token: MASTER_TOKEN });
    hub = new MobileHub();
    const pairing = hub.startPairing({ host: "h", port: 1, name: "n" });
    const pending = hub.pairings.get(pairing.pairId);
    pending.expiresAt = Date.now() - 1;
    expect(() =>
      hub.confirmPairing({ pairId: pairing.pairId, code: pairing.code, deviceId: "p", deviceName: "" }, (id, name) => gateway.pairDevice(id, name)),
    ).toThrow(/过期/);
  });

  it("手动连接：不带 pairId 时按配对码反向匹配", () => {
    gateway = new RemoteGateway({ token: MASTER_TOKEN });
    hub = new MobileHub();
    const pairing = hub.startPairing({ host: "h", port: 1, name: "n" });
    const device = hub.confirmPairing(
      { code: pairing.code, deviceId: "phone_manual", deviceName: "手动手机" },
      (id, name) => gateway.pairDevice(id, name),
    );
    expect(device.id).toBe("phone_manual");
    expect(device.token).toBeTruthy();
    // 配对码一次性：同样的码再试已无待配对请求
    expect(() =>
      hub.confirmPairing({ code: pairing.code, deviceId: "phone_manual2", deviceName: "" }, (id, name) => gateway.pairDevice(id, name)),
    ).toThrow(/不存在|已过期/);
  });

  it("手动连接：多个待配对请求同码时要求扫码", () => {
    gateway = new RemoteGateway({ token: MASTER_TOKEN });
    hub = new MobileHub();
    // 1000 次内让两个请求配对码相同概率极低，这里直接构造同码请求
    const first = hub.startPairing({ host: "h", port: 1, name: "n" });
    const second = hub.startPairing({ host: "h", port: 1, name: "n" });
    hub.pairings.get(second.pairId).code = first.code;
    expect(() =>
      hub.confirmPairing({ code: first.code, deviceId: "p", deviceName: "" }, (id, name) => gateway.pairDevice(id, name)),
    ).toThrow(/扫码/);
  });
});

describe("Mobile 路由", () => {
  it("配对端点不需要主令牌，其余端点需要设备凭据", async () => {
    setupGateway();
    const { port } = await gateway.start();
    const denied = await request(port, "/mobile/info");
    expect(denied.status).toBe(401);
    const forged = await request(port, "/mobile/info", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } });
    expect(forged.status).toBe(401);
    const pairing = hub.startPairing({ host: "192.168.1.10", port, name: "DESKTOP" });
    const bad = await pairDeviceOn(port, { pairId: pairing.pairId, code: "999999" });
    expect(bad.res.status).toBe(403);
  });

  it("配对换 token 后可以访问 info / projects", async () => {
    setupGateway();
    const { port } = await gateway.start();
    const { res, body } = await pairDeviceOn(port);
    expect(res.status).toBe(200);
    expect(body.token).toBeTruthy();
    const info = await request(port, "/mobile/info", { headers: deviceHeaders(body.token) });
    expect(info.status).toBe(200);
    const infoBody = await info.json();
    expect(infoBody.ok).toBe(true);
    expect(infoBody.name).toBe("DESKTOP");
    expect(infoBody.activeProjectId).toBe("prj_000000000001");
    const projects = await request(port, "/mobile/projects", { headers: deviceHeaders(body.token) });
    const projectsBody = await projects.json();
    expect(projectsBody.projects[0].id).toBe("prj_000000000001");
    const revoked = await request(port, "/mobile/info", { headers: deviceHeaders(body.token) });
    gateway.revokeDevice("phone_1");
    expect(revoked.status).toBe(200);
    const after = await request(port, "/mobile/info", { headers: deviceHeaders(body.token) });
    expect(after.status).toBe(401);
  });

  it("info 返回传输协议与证书指纹供手机端校验", async () => {
    setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const info = await request(port, "/mobile/info", { headers: deviceHeaders(body.token) });
    const infoBody = await info.json();
    expect(infoBody.scheme).toBe("http");
    expect(infoBody.certificateSha256).toBeNull();
  });

  it("sessions 按项目目录过滤且排除子会话", async () => {
    setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const res = await request(port, "/mobile/sessions?projectId=prj_000000000001", { headers: deviceHeaders(body.token) });
    const result = await res.json();
    expect(result.ok).toBe(true);
    expect(result.sessions.map((item) => item.id)).toEqual(["ses_1"]);
    const all = await request(port, "/mobile/sessions", { headers: deviceHeaders(body.token) });
    const allBody = await all.json();
    expect(allBody.sessions).toHaveLength(2);
  });

  it("messages 转发引擎并校验会话归属", async () => {
    const { manager } = setupGateway({ allowApprovals: true });
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const ok = await request(port, "/mobile/sessions/ses_1/messages?projectId=prj_000000000001", { headers: deviceHeaders(body.token) });
    expect(ok.status).toBe(200);
    const okBody = await ok.json();
    expect(okBody.data.enginePath).toBe("/session/ses_1/message");
    const mismatch = await request(port, "/mobile/sessions/ses_other/messages?projectId=prj_000000000001", { headers: deviceHeaders(body.token) });
    expect(mismatch.status, JSON.stringify(await mismatch.clone().json())).toBe(403);
    const send = await request(port, "/mobile/sessions/ses_1/messages", {
      method: "POST",
      headers: deviceHeaders(body.token),
      body: JSON.stringify({ projectId: "prj_000000000001", text: "你好", model: { providerID: "p", modelID: "m" } }),
    });
    expect(send.status).toBe(200);
    const sendBody = await send.json();
    expect(sendBody.data.body.model).toEqual({ providerID: "p", modelID: "m" });
    expect(sendBody.data.body.parts[0]).toEqual({ type: "text", text: "你好" });
    const badResponse = await request(port, "/mobile/sessions/ses_1/permissions/perm_1", {
      method: "POST",
      headers: deviceHeaders(body.token),
      body: JSON.stringify({ projectId: "prj_000000000001", response: "maybe" }),
    });
    expect(badResponse.status).toBe(400);
    expect(manager.request).toBeDefined();
  });

  it("慢引擎发送返回 202 受理", async () => {
    // 引擎比受理窗口更慢时应立即确认受理；窗口经 services 可配置以便测试
    setupGateway({
      managerOverrides: {
        request: () => new Promise(() => {}), // 永不结束，模拟长任务
      },
      sendMessageAckWaitMs: 200,
    });
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const send = await request(port, "/mobile/sessions/ses_1/messages", {
      method: "POST",
      headers: deviceHeaders(body.token),
      body: JSON.stringify({ projectId: "prj_000000000001", text: "跑个长任务", model: { providerID: "p", modelID: "m" } }),
    });
    expect(send.status).toBe(202);
    const result = await send.json();
    expect(result.accepted).toBe(true);
  });

  it("任务列表与决策走服务层", async () => {
    setupGateway({ allowApprovals: true });
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const tasks = await request(port, "/mobile/tasks", { headers: deviceHeaders(body.token) });
    const tasksBody = await tasks.json();
    expect(tasksBody.tasks[0].id).toBe("task_1");
    const decide = await request(port, "/mobile/tasks/task_1/decide", {
      method: "POST",
      headers: deviceHeaders(body.token),
      body: JSON.stringify({ action: "approve", permissionId: "perm_1", response: "once" }),
    });
    const decideBody = await decide.json();
    expect(decideBody.task.action).toBe("approve");
    expect(decideBody.task.body.permissionId).toBe("perm_1");
  });

  it("手机任务和会话审批在 allowApprovals=false 时均被拒绝", async () => {
    const decideTask = vi.fn(async () => ({ ok: true }));
    setupGateway({ decideTask });
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const decide = await request(port, "/mobile/tasks/task_1/decide", {
      method: "POST",
      headers: deviceHeaders(body.token),
      body: JSON.stringify({ action: "approve" }),
    });
    expect(decide.status).toBe(403);
    expect(await decide.json()).toMatchObject({ code: "REMOTE_APPROVALS_DISABLED" });
    const permission = await request(port, "/mobile/sessions/ses_1/permissions/perm_1", {
      method: "POST",
      headers: deviceHeaders(body.token),
      body: JSON.stringify({ projectId: "prj_000000000001", response: "once" }),
    });
    expect(permission.status).toBe(403);
    expect(await permission.json()).toMatchObject({ code: "REMOTE_APPROVALS_DISABLED" });
    expect(decideTask).not.toHaveBeenCalled();
  });

  it("设备 scope 限制项目 action capability 且手机不能自行扩大配对权限", async () => {
    const projectA = "prj_000000000001";
    const projectB = "prj_000000000002";
    const tasks = [
      { id: "task-a", projectId: projectA, status: "running" },
      { id: "task-b", projectId: projectB, status: "running" },
    ];
    setupGateway({ allowApprovals: true, tasks });
    const { port } = await gateway.start();
    const scope = { projectIds: [projectA], actions: ["read", "approve"], capabilities: ["tasks.read", "tasks.decide"] };
    const { res, body } = await pairDeviceOn(port, {
      deviceId: "scoped-phone",
      scope,
      requestedScope: { projectIds: [projectB], actions: ["approve", "reject"], capabilities: ["tasks.read", "tasks.decide"] },
    });
    expect(res.status).toBe(200);
    expect(body.scope).toEqual({ ...scope, actions: [...scope.actions].sort(), capabilities: [...scope.capabilities].sort() });
    const headers = deviceHeaders(body.token, body.deviceId);
    const listed = await request(port, "/mobile/tasks", { headers });
    expect((await listed.json()).tasks.map((task) => task.id)).toEqual(["task-a"]);
    expect((await request(port, "/mobile/tasks/task-a/decide", {
      method: "POST", headers, body: JSON.stringify({ action: "approve" }),
    })).status).toBe(200);
    expect((await request(port, "/mobile/tasks/task-b/decide", {
      method: "POST", headers, body: JSON.stringify({ action: "approve" }),
    })).status).toBe(403);
    expect((await request(port, "/mobile/tasks/task-a/decide", {
      method: "POST", headers, body: JSON.stringify({ action: "reject" }),
    })).status).toBe(403);
    expect((await request(port, "/mobile/info", { headers })).status).toBe(403);
  });

  it("受限设备的 SSE 事件流按项目过滤且丢弃无项目事件", async () => {
    const projectA = "prj_000000000001";
    const projectB = "prj_000000000002";
    setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port, {
      deviceId: "stream-phone",
      scope: { projectIds: [projectA], actions: ["read"], capabilities: ["events.read"] },
    });
    const response = await fetch(`http://127.0.0.1:${port}/mobile/stream`, { headers: deviceHeaders(body.token, body.deviceId) });
    expect(response.status).toBe(200);
    hub.publish({ type: "test", properties: { projectId: projectA, marker: "allowed-first" } });
    hub.publish({ type: "test", properties: { projectId: projectB, marker: "blocked-project" } });
    hub.publish({ type: "test", properties: { marker: "blocked-missing-project" } });
    hub.publish({ type: "test", properties: { projectId: projectA, marker: "allowed-last" } });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !seen.includes("allowed-last")) {
      const { value } = await reader.read();
      seen += decoder.decode(value ?? new Uint8Array());
      if (!value) break;
    }
    await reader.cancel();
    expect(seen).toContain("allowed-first");
    expect(seen).toContain("allowed-last");
    expect(seen).not.toContain("blocked-project");
    expect(seen).not.toContain("blocked-missing-project");
  });

  it("撤销设备会立即关闭已建立的 SSE 流", async () => {
    setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port, { deviceId: "revoked-stream-phone" });
    const response = await fetch(`http://127.0.0.1:${port}/mobile/stream`, {
      headers: { ...deviceHeaders(body.token, body.deviceId), Accept: "text/event-stream" },
    });
    expect(response.status).toBe(200);
    const reader = response.body.getReader();
    await reader.read();
    expect(gateway.revokeDevice(body.deviceId)).toBe(true);
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });

  it("桌面与手机配对路径共享设备级限速", async () => {
    setupGateway({ allowApprovals: true, pairRateLimit: { windowMs: 60_000, maxPerIp: 50, maxPerDevice: 1, maxGlobal: 50 } });
    const { port } = await gateway.start();
    const adminHeaders = { Authorization: `Bearer ${MASTER_TOKEN}`, "X-Approval-Token": gateway.approvalToken, "Content-Type": "application/json" };
    const first = await pairDeviceOn(port, { deviceId: "shared-device" });
    expect(first.res.status).toBe(200);
    const blockedDesktop = await request(port, "/devices", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ deviceId: "shared-device" }),
    });
    expect(blockedDesktop.status).toBe(429);
    expect(await blockedDesktop.json()).toMatchObject({ code: "PAIRING_RATE_LIMITED" });

    const desktopFirst = await request(port, "/devices", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ deviceId: "desktop-first" }),
    });
    expect(desktopFirst.status).toBe(200);
    const blockedMobile = await pairDeviceOn(port, { deviceId: "desktop-first" });
    expect(blockedMobile.res.status).toBe(429);
    expect(blockedMobile.body).toMatchObject({ code: "PAIRING_RATE_LIMITED" });
  });

  it("projectId 缺省时按会话目录自动定位已注册项目", async () => {
    const { manager } = setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const ok = await request(port, "/mobile/sessions/ses_1/messages", { headers: deviceHeaders(body.token) });
    expect(ok.status).toBe(200);
    const okBody = await ok.json();
    expect(okBody.data.enginePath).toBe("/session/ses_1/message");
    expect(manager.store.get).toBeDefined();
  });

  it("未注册目录的会话在索引不可用时走 sidecar 回退定位", async () => {
    // ses_other 属于 D:\work\elsewhere(未注册);fake sidecar 能查到它的目录,
    // 但没有匹配的注册项目 → 应 404 而不是误投递到别的项目
    setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const mismatch = await request(port, "/mobile/sessions/ses_other/messages", { headers: deviceHeaders(body.token) });
    expect(mismatch.status).toBe(404);
  });

  it("SSE 流推送事件并支持 Last-Event-ID 补发", async () => {
    setupGateway();
    const { port } = await gateway.start();
    const { body } = await pairDeviceOn(port);
    const first = await fetch(`http://127.0.0.1:${port}/mobile/stream`, {
      headers: { ...deviceHeaders(body.token), Accept: "text/event-stream" },
    });
    expect(first.status).toBe(200);
    hub.publish({ type: "engine.event", properties: { event: { type: "message.part.delta" } } });
    hub.publish({ type: "engine.event", properties: { event: { type: "session.updated" } } });
    const reader = first.body.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !seen.includes("session.updated")) {
      const { value } = await reader.read();
      seen += decoder.decode(value ?? new Uint8Array());
      if (!value) break;
    }
    expect(seen).toContain("retry: 3000");
    expect(seen).toContain("event: engine");
    expect(seen).toContain("message.part.delta");
    expect(seen).toContain("session.updated");
    const idLine = /^id: (\d+)$/m.exec(seen);
    expect(idLine).toBeTruthy();
    const lastId = Number(idLine[1]);
    await reader.cancel();

    // 新客户端从 lastId 之后补发（不会再收到旧事件）
    const second = await fetch(`http://127.0.0.1:${port}/mobile/stream?since=${lastId}`, {
      headers: { ...deviceHeaders(body.token), Accept: "text/event-stream" },
    });
    const secondReader = second.body.getReader();
    const secondDecoder = new TextDecoder();
    let secondSeen = "";
    const secondDeadline = Date.now() + 5000;
    hub.publish({ type: "engine.event", properties: { event: { type: "after.reconnect" } } });
    while (Date.now() < secondDeadline && !secondSeen.includes("after.reconnect")) {
      const { value } = await secondReader.read();
      secondSeen += secondDecoder.decode(value ?? new Uint8Array());
      if (!value) break;
    }
    expect(secondSeen).not.toContain("message.part.delta");
    expect(secondSeen).toContain("after.reconnect");
    await secondReader.cancel();
  });
});
