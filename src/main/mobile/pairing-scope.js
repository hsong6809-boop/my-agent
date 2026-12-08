/**
 * 手机配对时下发的设备授权范围。
 *
 * 审批能力（permissions.reply / tasks.decide）一并下发：
 * RemoteGateway.pairDevice 在 allowApprovals=false 时会自动剥离 approve/reject 动作和这两项能力，
 * 因此这里不需要重复读取配置，最终下发的 scope 始终与网关的实际开关一致。
 *
 * @param {string} projectId 配对时桌面端当前项目
 * @param {{ allowWrites?: boolean }} [options]
 */
function buildMobilePairingScope(projectId, { allowWrites = false } = {}) {
  return {
    projectIds: [projectId],
    actions: ["read", ...(allowWrites ? ["write"] : []), "approve", "reject"],
    capabilities: [
      "mobile.info",
      "projects.read",
      "sessions.read",
      ...(allowWrites ? ["sessions.write"] : []),
      "permissions.reply",
      "tasks.decide",
      "models.read",
      "agents.read",
      "tasks.read",
      "events.read",
    ],
  };
}

module.exports = { buildMobilePairingScope };
