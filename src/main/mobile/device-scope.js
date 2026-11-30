const { AppError } = require("../lib/errors");

const ALL_PROJECTS = "*";
const DEVICE_ACTIONS = new Set(["read", "write", "approve", "reject"]);
const DEVICE_CAPABILITIES = new Set([
  "mobile.info",
  "projects.read",
  "sessions.read",
  "sessions.write",
  "permissions.reply",
  "models.read",
  "agents.read",
  "tasks.read",
  "tasks.decide",
  "events.read",
]);

const DEFAULT_DEVICE_SCOPE = Object.freeze({
  projectIds: Object.freeze([ALL_PROJECTS]),
  actions: Object.freeze(["read", "write", "approve", "reject"]),
  capabilities: Object.freeze([...DEVICE_CAPABILITIES]),
});

const EMPTY_DEVICE_SCOPE = Object.freeze({
  projectIds: Object.freeze([]),
  actions: Object.freeze([]),
  capabilities: Object.freeze([]),
});

function scopeError(message) {
  return new AppError("DEVICE_SCOPE_INVALID", message, { status: 400 });
}

function normalizeList(value, label, allowed, projectIds = false) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) {
    throw scopeError(`${label} 必须是最多 64 项的数组`);
  }
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || item.length > 128) {
      throw scopeError(`${label} 包含非法值`);
    }
    const normalized = projectIds ? item : item.trim();
    if (projectIds ? normalized !== ALL_PROJECTS && !/^prj_[a-f0-9]{12}$/.test(normalized) : !allowed.has(normalized)) {
      throw scopeError(`${label} 包含不支持的授权项`);
    }
    if (!result.includes(normalized)) result.push(normalized);
  }
  return projectIds && result.includes(ALL_PROJECTS) ? [ALL_PROJECTS] : result.sort();
}

function normalizeDeviceScope(value = DEFAULT_DEVICE_SCOPE) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw scopeError("设备 scope 必须是对象");
  }
  return {
    projectIds: normalizeList(value.projectIds, "scope.projectIds", null, true),
    actions: normalizeList(value.actions, "scope.actions", DEVICE_ACTIONS),
    capabilities: normalizeList(value.capabilities, "scope.capabilities", DEVICE_CAPABILITIES),
  };
}

function cloneDeviceScope(scope) {
  return {
    projectIds: [...scope.projectIds],
    actions: [...scope.actions],
    capabilities: [...scope.capabilities],
  };
}

function deviceAllowsProject(scope, projectId) {
  if (scope.projectIds.includes(ALL_PROJECTS)) return true;
  return typeof projectId === "string" && scope.projectIds.includes(projectId);
}

/** @param {{ projectId?: string, action?: string, capability?: string }} [options] */
function deviceAllows(scope, options = {}) {
  const { projectId, action, capability } = options;
  if (capability && !scope.capabilities.includes(capability)) return false;
  if (action && !scope.actions.includes(action)) return false;
  if (projectId !== undefined && !deviceAllowsProject(scope, projectId)) return false;
  return true;
}

module.exports = {
  ALL_PROJECTS,
  DEFAULT_DEVICE_SCOPE,
  EMPTY_DEVICE_SCOPE,
  DEVICE_ACTIONS,
  DEVICE_CAPABILITIES,
  normalizeDeviceScope,
  cloneDeviceScope,
  deviceAllowsProject,
  deviceAllows,
};
