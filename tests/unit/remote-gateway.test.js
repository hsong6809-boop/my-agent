const fs = require("fs");
const os = require("os");
const path = require("path");
const { RemoteGateway } = require("../../src/main/remote-gateway");

const TOKEN = "token-".padEnd(48, "a");
const APPROVAL_TOKEN = "approval-".padEnd(48, "b");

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
      taskService: { list: async () => [], get: async () => ({}), decide: async () => ({}) },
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
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
