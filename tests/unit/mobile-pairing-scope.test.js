const { RemoteGateway } = require("../../src/main/remote-gateway");
const { MobileHub } = require("../../src/main/mobile/mobile-hub");
const { buildMobilePairingScope } = require("../../src/main/mobile/pairing-scope");

const MASTER_TOKEN = "token-".padEnd(48, "a");
const PROJECT_ID = "prj_000000000001";

function pairedScope({ allowApprovals }) {
  const gateway = new RemoteGateway({ token: MASTER_TOKEN, allowApprovals });
  const hub = new MobileHub();
  const pairing = hub.startPairing(
    { host: "192.168.1.10", port: 12345, name: "DESKTOP" },
    buildMobilePairingScope(PROJECT_ID, { allowWrites: true }),
  );
  const device = hub.confirmPairing(
    { pairId: pairing.pairId, code: pairing.code, deviceId: "phone_1", deviceName: "手机" },
    (id, name, scope) => gateway.pairDevice(id, name, scope),
  );
  hub.stop();
  return device.scope;
}

describe("手机配对授权范围", () => {
  it("配对范围包含读写与审批能力，且只授权当前项目", () => {
    const scope = buildMobilePairingScope(PROJECT_ID, { allowWrites: true });
    expect(scope.projectIds).toEqual([PROJECT_ID]);
    expect(scope.actions).toEqual(expect.arrayContaining(["read", "write", "approve", "reject"]));
    expect(scope.capabilities).toEqual(
      expect.arrayContaining(["sessions.write", "permissions.reply", "tasks.decide", "events.read"]),
    );
  });

  it("只读配对不授予 sessions.write", () => {
    const scope = buildMobilePairingScope(PROJECT_ID, { allowWrites: false });
    expect(scope.actions).toEqual(expect.arrayContaining(["read", "approve", "reject"]));
    expect(scope.capabilities).not.toContain("sessions.write");
  });

  it("allowApprovals=true 时下发后保留审批动作与能力", () => {
    const scope = pairedScope({ allowApprovals: true });
    expect(scope.actions).toEqual(expect.arrayContaining(["read", "write", "approve", "reject"]));
    expect(scope.capabilities).toEqual(
      expect.arrayContaining(["permissions.reply", "tasks.decide"]),
    );
  });

  it("allowApprovals=false 时网关剥离审批动作与能力", () => {
    const scope = pairedScope({ allowApprovals: false });
    expect(scope.actions).toEqual(["read", "write"]);
    expect(scope.capabilities).not.toContain("permissions.reply");
    expect(scope.capabilities).not.toContain("tasks.decide");
  });
});
