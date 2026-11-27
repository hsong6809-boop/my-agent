const { RemoteGateway } = require("../../src/main/remote-gateway");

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
      token: "secret",
      taskService: {
        list: async () => [{ id: "t1", status: "running" }],
        get: async () => ({ id: "t1" }),
        decide: async () => ({ ok: true }),
      },
    });
    const { port } = await gateway.start();
    expect((await request(port, "/tasks")).status).toBe(401);
    const headers = { Authorization: "Bearer secret" };
    const res = await request(port, "/tasks", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: "t1", status: "running" }]);
  });

  it("denies remote approvals by default", async () => {
    gateway = new RemoteGateway({
      token: "secret",
      taskService: { list: async () => [], get: async () => ({}), decide: async () => ({ ok: true }) },
    });
    const { port } = await gateway.start();
    const res = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    const pair = await request(port, "/devices", {
      method: "POST",
      headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "device-1" }),
    });
    expect(pair.status).toBe(403);
  });

  it("requires a separate approval token and rejects invalid json", async () => {
    gateway = new RemoteGateway({
      token: "secret",
      allowApprovals: true,
      approvalToken: "approval-secret",
      taskService: { list: async () => [], get: async () => ({}), decide: async () => ({}) },
    });
    const { port } = await gateway.start();
    const paired = await request(port, "/devices", {
      method: "POST",
      headers: { Authorization: "Bearer secret", "X-Approval-Token": "approval-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "device-1", name: "phone" }),
    });
    expect(paired.status).toBe(200);
    const device = await paired.json();
    const denied = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: { Authorization: "Bearer secret", "X-Approval-Token": "approval-secret", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(403);
    const res = await request(port, "/tasks/t1/approve", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret",
        "X-Approval-Token": "approval-secret",
        "X-Device-Id": device.id,
        "X-Device-Token": device.token,
        "Content-Type": "application/json",
      },
      body: "{bad",
    });
    expect(res.status).toBe(400);
    expect(gateway.revokeDevice(device.id)).toBe(true);
  });
});
