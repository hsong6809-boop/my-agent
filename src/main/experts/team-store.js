const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");

const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function text(value, field, max, { allowEmpty = false } = {}) {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || value.length > max) {
    throw new AppError("TEAM_INVALID", `${field} 不合法`, { status: 400 });
  }
  return value.trim();
}

function nextVersion(version) {
  const match = VERSION_PATTERN.exec(version);
  if (!match) return "1.0.0";
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function normalize(input, previous = null) {
  const id = String(input.id ?? previous?.id ?? "").trim();
  if (!ID_PATTERN.test(id)) throw new AppError("TEAM_INVALID", "团队 id 不合法", { status: 400 });
  const leaderExpertId = text(input.leaderExpertId ?? previous?.leaderExpertId, "负责人专家", 80);
  const memberSource = input.memberExpertIds ?? previous?.memberExpertIds ?? [];
  if (!Array.isArray(memberSource) || memberSource.length > 20) {
    throw new AppError("TEAM_INVALID", "团队成员不合法", { status: 400 });
  }
  const memberExpertIds = [];
  for (const item of memberSource) {
    if (typeof item !== "string" || !ID_PATTERN.test(item)) {
      throw new AppError("TEAM_INVALID", "团队成员 id 不合法", { status: 400 });
    }
    if (item !== leaderExpertId && !memberExpertIds.includes(item)) memberExpertIds.push(item);
  }
  const now = new Date().toISOString();
  const base = {
    id,
    name: text(input.name ?? previous?.name, "团队名称", 80),
    description: text(input.description ?? previous?.description ?? "", "团队描述", 512, { allowEmpty: true }),
    category: text(input.category ?? previous?.category ?? "general", "分类", 32, { allowEmpty: true }) || "general",
    leaderExpertId,
    memberExpertIds,
    instructions: text(input.instructions ?? previous?.instructions ?? "", "协作说明", 16 * 1024, { allowEmpty: true }),
    enabled: input.enabled === undefined ? (previous?.enabled ?? true) : Boolean(input.enabled),
  };
  const changed = Boolean(previous) && (
    base.name !== previous.name
    || base.description !== previous.description
    || base.category !== previous.category
    || base.leaderExpertId !== previous.leaderExpertId
    || JSON.stringify(base.memberExpertIds) !== JSON.stringify(previous.memberExpertIds)
    || base.instructions !== previous.instructions
  );
  return {
    ...base,
    version: previous ? (changed ? nextVersion(previous.version) : previous.version) : "1.0.0",
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
}

class ExpertTeamStore {
  /** @param {{ filePath: string, logger?: import("../lib/logger").LoggerLike }} options */
  constructor(options = /** @type {any} */ ({})) {
    const { filePath, logger = quietLogger } = options;
    if (!filePath) throw new Error("ExpertTeamStore 需要 filePath");
    this.logger = logger.child ? logger.child({ component: "expert-team-store" }) : logger;
    this.store = new AtomicJsonStore(filePath, { version: 1, teams: [] });
  }

  read() {
    const value = this.store.read();
    if (!value || value.version !== 1 || !Array.isArray(value.teams)) {
      throw new AppError("TEAM_CATALOG_INVALID", "专家团队索引损坏", { status: 500 });
    }
    for (const team of value.teams) {
      if (!ID_PATTERN.test(team.id)) throw new AppError("TEAM_CATALOG_INVALID", "专家团队索引损坏", { status: 500 });
    }
    return value;
  }

  write(value) {
    return this.store.write(value);
  }

  list() {
    return this.read().teams
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
      .map((team) => structuredClone(team));
  }

  get(id) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new AppError("TEAM_INVALID", "团队 id 不合法", { status: 400 });
    }
    const team = this.read().teams.find((item) => item.id === id);
    if (!team) throw new AppError("TEAM_NOT_FOUND", "专家团队不存在", { status: 404 });
    return structuredClone(team);
  }

  save(input = {}) {
    const state = this.read();
    const existingIndex = input.id ? state.teams.findIndex((item) => item.id === input.id) : -1;
    const previous = existingIndex >= 0 ? state.teams[existingIndex] : null;
    const team = normalize(input, previous);
    if (existingIndex >= 0) state.teams[existingIndex] = team;
    else {
      if (state.teams.some((item) => item.id === team.id)) {
        throw new AppError("TEAM_ALREADY_EXISTS", "专家团队已存在", { status: 409 });
      }
      state.teams.push(team);
    }
    this.write(state);
    return structuredClone(team);
  }

  setEnabled(id, enabled) {
    const state = this.read();
    const team = state.teams.find((item) => item.id === id);
    if (!team) throw new AppError("TEAM_NOT_FOUND", "专家团队不存在", { status: 404 });
    team.enabled = Boolean(enabled);
    team.updatedAt = new Date().toISOString();
    this.write(state);
    return structuredClone(team);
  }

  remove(id) {
    const state = this.read();
    const index = state.teams.findIndex((item) => item.id === id);
    if (index === -1) return false;
    state.teams.splice(index, 1);
    this.write(state);
    return true;
  }
}

module.exports = { ExpertTeamStore };
