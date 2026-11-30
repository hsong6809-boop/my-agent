const fs = require("fs");
const os = require("os");
const path = require("path");
const { RemoteGateway } = require("../../src/main/remote-gateway");

const TOKEN = "token-".padEnd(48, "a");
const APPROVAL_TOKEN = "approval-".padEnd(48, "b");
const PROJECT_A = "prj_000000000001";
const PROJECT_B = "prj_000000000002";

let gateway;
afterEach(async () => {
  if (gateway) {
    gateway.stop();
    gateway = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

async function request(port, path, options = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, options);
}

describe("RemoteGateway", () => {
  it("requires a token and exposes task reads", async () => {
    gateway = new RemoteGateway({
      token: TOKEN,
      taskService: {
        list: async () => [{ id: "t1", status: "running" }],
        get: async () => ({ id: "t1" }),
        decide: async () => ({ ok: true }),
      },
    });
    const { port } = await gateway.start();
    expect((await request(port, "/tasks")).status).toBe(401);
    const headers = { Authorization: `Bearer ${TOKEN}` };
    const res = await request(port, "/tasks", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: "t1", status: "running" }]);
  });

  it("replaces weak tokens instead of honoring them", async () => {
    gateway = new RemoteGateway({
      token: "secret",
      approvalToken: "approval-secret",
      taskService: { list: async () => [], get: async () => ({}), decide: async () => ({}) },
    });
    expect(gateway.token).not.toBe("secret");
    expect(gateway.token.length).toBeGreaterThanOrEqual(32);
    const { port } = await gateway.start();
    expect((await request(port, "/tasks", { headers: { Authorization: "Bearer secret" } })).status).toBe(401);
    expect((await request(port, "/tasks", { headers: { Authorization: `Bearer ${gateway.token}` } })).status).toBe(200);
  });

  it("denies remote approvals by default", async () => {
    gateway = new RemoteGateway({
      token: TOKEN,
      taskService: { list: async () => [], get: async () => ({}), decide: async () => ({ ok: true }) },
    });
    const { port } = await gateway.start();
    const res = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    const pair = await request(port, "/devices", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "device-1" }),
    });
    expect(pair.status).toBe(403);
  });

  it("requires a separate approval token and rejects invalid json", async () => {
    gateway = new RemoteGateway({
      token: TOKEN,
      allowApprovals: true,
      approvalToken: APPROVAL_TOKEN,
      taskService: { list: async () => [], get: async () => ({ id: "t1", projectId: "prj_000000000001" }), decide: async () => ({}) },
    });
    const { port } = await gateway.start();
    const paired = await request(port, "/devices", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "X-Approval-Token": APPROVAL_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "device-1", name: "phone" }),
    });
    expect(paired.status).toBe(200);
    const device = await paired.json();
    const denied = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "X-Approval-Token": APPROVAL_TOKEN, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(403);
    const res = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "X-Approval-Token": APPROVAL_TOKEN,
        "X-Device-Id": device.id,
        "X-Device-Token": device.token,
        "Content-Type": "application/json",
      },
      body: "{bad",
    });
    expect(res.status).toBe(400);
    expect(gateway.revokeDevice(device.id)).toBe(true);
  });

  it("does not allow a paired device to approve when allowApprovals is false", async () => {
    const decide = vi.fn(async () => ({ ok: true }));
    gateway = new RemoteGateway({
      token: TOKEN,
      taskService: { list: async () => [], get: async () => ({ id: "t1", projectId: PROJECT_A }), decide },
    });
    const device = gateway.pairDevice("phone-disabled");
    expect(device.scope.actions).not.toContain("approve");
    expect(device.scope.actions).not.toContain("reject");
    expect(device.scope.capabilities).not.toContain("tasks.decide");
    expect(device.scope.capabilities).not.toContain("permissions.reply");
    const { port } = await gateway.start();
    const res = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "X-Approval-Token": "forged",
        "X-Device-Id": device.id,
        "X-Device-Token": device.token,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(decide).not.toHaveBeenCalled();
  });

  it("enforces project action and capability scope and rejects forged token claims", async () => {
    const decisions = [];
    gateway = new RemoteGateway({
      token: TOKEN,
      allowApprovals: true,
      approvalToken: APPROVAL_TOKEN,
      taskService: {
        list: async () => [],
        get: async (id) => ({ id, projectId: id === "task-b" ? PROJECT_B : PROJECT_A }),
        decide: async (id, action) => { decisions.push({ id, action }); return { ok: true }; },
      },
    });
    const { port } = await gateway.start();
    const headers = { Authorization: `Bearer ${TOKEN}`, "X-Approval-Token": APPROVAL_TOKEN, "Content-Type": "application/json" };
    const paired = await request(port, "/devices", {
      method: "POST",
      headers,
      body: JSON.stringify({
        deviceId: "scoped-phone",
        scope: { projectIds: [PROJECT_A], actions: ["approve"], capabilities: ["tasks.decide"] },
      }),
    });
    expect(paired.status).toBe(200);
    const device = await paired.json();
    const decideHeaders = { ...headers, "X-Device-Id": device.id, "X-Device-Token": device.token };
    const allowed = await request(port, "/tasks/task-a/approve", { method: "POST", headers: decideHeaders, body: "{}" });
    expect(allowed.status).toBe(200);
    expect((await request(port, "/tasks/task-b/approve", { method: "POST", headers: decideHeaders, body: "{}" })).status).toBe(403);
    expect((await request(port, "/tasks/task-a/reject", { method: "POST", headers: decideHeaders, body: "{}" })).status).toBe(403);
    expect(decisions).toEqual([{ id: "task-a", action: "approve" }]);

    const readOnly = gateway.pairDevice("read-only", "", { projectIds: [PROJECT_A], actions: ["approve"], capabilities: ["tasks.read"] });
    expect((await request(port, "/tasks/task-a/approve", {
      method: "POST",
      headers: { ...decideHeaders, "X-Device-Id": readOnly.id, "X-Device-Token": readOnly.token },
      body: "{}",
    })).status).toBe(403);

    const [, encoded, signature] = device.token.split(".");
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    payload.scope.projectIds = [PROJECT_B];
    payload.scope.actions = ["approve", "reject"];
    const forged = `ld1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;
    expect((await request(port, "/tasks/task-b/approve", {
      method: "POST",
      headers: { ...decideHeaders, "X-Device-Token": forged },
      body: "{}",
    })).status).toBe(403);
    expect(decisions).toEqual([{ id: "task-a", action: "approve" }]);
  });

  it("applies device IP and global pairing limits consistently", () => {
    gateway = new RemoteGateway({ token: TOKEN, pairRateLimit: { windowMs: 60_000, maxPerIp: 2, maxPerDevice: 1, maxGlobal: 3 } });
    const req = (address) => ({ socket: { remoteAddress: address } });
    expect(() => gateway.rateLimitPairing(req("192.0.2.1"), "phone-a")).not.toThrow();
    expect(() => gateway.rateLimitPairing(req("192.0.2.1"), "phone-b")).not.toThrow();
    expect(() => gateway.rateLimitPairing(req("192.0.2.2"), "phone-c")).not.toThrow();
    expect(() => gateway.rateLimitPairing(req("192.0.2.3"), "phone-d")).toThrowError(expect.objectContaining({ code: "PAIRING_RATE_LIMITED" }));
    expect(() => gateway.rateLimitPairing(req("192.0.2.1"), "phone-e")).toThrowError(expect.objectContaining({ code: "PAIRING_RATE_LIMITED" }));
    expect(() => gateway.rateLimitPairing(req("::ffff:192.0.2.4"), "phone-a")).toThrowError(expect.objectContaining({ code: "PAIRING_RATE_LIMITED" }));
  });

  it("stores only device token hashes on disk", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-"));
    const storePath = path.join(dir, "devices.json");
    gateway = new RemoteGateway({
      token: TOKEN,
      allowApprovals: true,
      approvalToken: APPROVAL_TOKEN,
      deviceStorePath: storePath,
      taskService: { list: async () => [], get: async () => ({}), decide: async () => ({}) },
    });
    await gateway.start();
    const device = gateway.pairDevice("device-9", "tablet");
    const raw = fs.readFileSync(storePath, "utf8");
    expect(raw).not.toContain(device.token);
    expect(JSON.parse(raw).devices[0].tokenHash).toBeTruthy();
    expect(JSON.parse(raw).devices[0].scope).toEqual(device.scope);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
