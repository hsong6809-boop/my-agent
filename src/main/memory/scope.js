const { AppError } = require("../lib/errors");
const { SCOPES } = require("./constants");

function forbidden(message = "无权访问该记忆范围") {
  return new AppError("MEMORY_FORBIDDEN", message, { status: 403 });
}

function normalizeActor(actor) {
  if (!actor || typeof actor !== "object") throw forbidden("缺少记忆访问身份");
  if (typeof actor.ownerId !== "string" || !actor.ownerId) throw forbidden("ownerId 不能为空");
  if (typeof actor.tenantId !== "string" || !actor.tenantId) throw forbidden("tenantId 不能为空");
  return {
    ownerId: actor.ownerId,
    tenantId: actor.tenantId,
    projectId: typeof actor.projectId === "string" && actor.projectId ? actor.projectId : null,
    agentId: typeof actor.agentId === "string" && actor.agentId ? actor.agentId : null,
    capabilities: Array.isArray(actor.capabilities)
      ? actor.capabilities.filter((item) => typeof item === "string")
      : [],
  };
}

function normalizeScope(input, actor) {
  const identity = normalizeActor(actor);
  const ownerId = input.ownerId ?? identity.ownerId;
  const tenantId = input.tenantId ?? identity.tenantId;
  if (ownerId !== identity.ownerId || tenantId !== identity.tenantId) {
    throw forbidden("不能跨 owner 或 tenant 写入记忆");
  }

  const scope = input.scope ?? (
    input.agentId ? "agent" : input.projectId || identity.projectId ? "project" : "user"
  );
  if (!SCOPES.has(scope)) throw new AppError("MEMORY_INVALID_SCOPE", "scope 必须是 user、project 或 agent", { status: 400 });

  let projectId = null;
  let agentId = null;
  if (scope === "project") {
    projectId = input.projectId ?? identity.projectId;
    if (!projectId || projectId !== identity.projectId) throw forbidden("不能写入其他项目范围");
  } else if (scope === "agent") {
    projectId = input.projectId ?? identity.projectId;
    agentId = input.agentId;
    if (!agentId) throw new AppError("MEMORY_INVALID_SCOPE", "agent 范围需要 agentId", { status: 400 });
    const canManage = identity.capabilities.includes("memory:manage-agents");
    if (agentId !== identity.agentId && !canManage) throw forbidden("不能写入其他 Agent 的范围");
    if (projectId && projectId !== identity.projectId) throw forbidden("不能写入其他项目的 Agent 范围");
  } else {
    if (input.projectId) throw forbidden("user 范围不能绑定项目");
    agentId = input.agentId ?? null;
    if (agentId && agentId !== identity.agentId && !identity.capabilities.includes("memory:manage-agents")) {
      throw forbidden("不能写入其他 Agent 的用户级记忆");
    }
  }

  return { ownerId, tenantId, scope, projectId, agentId };
}

function normalizeAcl(acl) {
  if (acl == null) return { allow: [], deny: [] };
  if (typeof acl !== "object" || Array.isArray(acl)) {
    throw new AppError("MEMORY_INVALID_ACL", "acl 必须是对象", { status: 400 });
  }
  const normalizeList = (value, name) => {
    if (value == null) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
      throw new AppError("MEMORY_INVALID_ACL", `acl.${name} 必须是字符串数组`, { status: 400 });
    }
    return [...new Set(value)];
  };
  return { allow: normalizeList(acl.allow, "allow"), deny: normalizeList(acl.deny, "deny") };
}

function parseAcl(value) {
  try {
    return normalizeAcl(JSON.parse(value || "{}"));
  } catch {
    return { allow: [], deny: [] };
  }
}

function principalMatches(pattern, principal) {
  return pattern === "*" || pattern === principal || (
    pattern.endsWith(":*") && principal.startsWith(pattern.slice(0, -1))
  );
}

function aclAllows(row, actor) {
  const identity = normalizeActor(actor);
  const acl = parseAcl(row.acl_json ?? row.aclJson);
  const principals = [
    `user:${identity.ownerId}`,
    `tenant:${identity.tenantId}`,
    `project:${identity.projectId ?? ""}`,
    `agent:${identity.agentId ?? ""}`,
  ];
  if (acl.deny.some((pattern) => principals.some((principal) => principalMatches(pattern, principal)))) {
    return false;
  }
  if (acl.allow.length && !acl.allow.some((pattern) => principals.some((principal) => principalMatches(pattern, principal)))) {
    return false;
  }
  if (identity.agentId && row.sensitivity && row.sensitivity !== "normal") {
    return acl.allow.some((pattern) => principalMatches(pattern, `agent:${identity.agentId}`));
  }
  return true;
}

function canAccess(row, actor, { now = Date.now(), includeExpired = false } = {}) {
  const identity = normalizeActor(actor);
  if (!row || row.owner_id !== identity.ownerId || row.tenant_id !== identity.tenantId) return false;
  if (row.deleted_at != null) return false;
  if (!includeExpired && row.expires_at != null && row.expires_at <= now) return false;

  if (identity.agentId && row.agent_id && row.agent_id !== identity.agentId) return false;
  if (row.scope === "project") {
    if (!identity.projectId || row.project_id !== identity.projectId) return false;
  } else if (row.scope === "agent") {
    if (!identity.agentId || row.agent_id !== identity.agentId) return false;
    if (row.project_id && row.project_id !== identity.projectId) return false;
  } else if (row.scope !== "user") {
    return false;
  }
  return aclAllows(row, identity);
}

function registerAccessFunctions(db) {
  db.function("memory_acl_allowed", { deterministic: true }, (acl, sensitivity, ownerId, agentId, actorOwnerId, actorAgentId) => {
    const actor = { ownerId: actorOwnerId, tenantId: "", agentId: actorAgentId || null };
    const row = { acl_json: acl, sensitivity: sensitivity || "normal", owner_id: ownerId, agent_id: agentId || null };
    return aclAllows(row, actor) ? 1 : 0;
  });
}

function accessPredicate(alias, actor, { now = Date.now(), includeExpired = false } = {}) {
  const identity = normalizeActor(actor);
  const params = [identity.ownerId, identity.tenantId];
  const parts = [
    `${alias}.owner_id = ?`,
    `${alias}.tenant_id = ?`,
    `${alias}.deleted_at IS NULL`,
  ];
  if (!includeExpired) {
    parts.push(`(${alias}.expires_at IS NULL OR ${alias}.expires_at > ?)`);
    params.push(now);
  }
  parts.push(`memory_acl_allowed(${alias}.acl_json, ${alias}.sensitivity, ${alias}.owner_id, ${alias}.agent_id, ?, ?) = 1`);
  params.push(identity.ownerId, identity.agentId);

  if (identity.agentId) {
    parts.push(`(${alias}.agent_id IS NULL OR ${alias}.agent_id = ?)`);
    params.push(identity.agentId);
    parts.push(`(${alias}.scope = 'user' OR (${alias}.scope = 'project' AND ${alias}.project_id = ?) OR (${alias}.scope = 'agent' AND ${alias}.agent_id = ? AND (${alias}.project_id IS NULL OR ${alias}.project_id = ?)))`);
    params.push(identity.projectId, identity.agentId, identity.projectId);
  } else {
    parts.push(`(${alias}.scope = 'user' OR (${alias}.scope = 'project' AND ${alias}.project_id = ?))`);
    params.push(identity.projectId);
  }
  return { sql: `(${parts.join(" AND ")})`, params };
}

module.exports = {
  forbidden,
  normalizeActor,
  normalizeScope,
  normalizeAcl,
  parseAcl,
  aclAllows,
  canAccess,
  registerAccessFunctions,
  accessPredicate,
};
