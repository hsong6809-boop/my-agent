const { AppError } = require("../lib/errors");
const { expertAgentName } = require("./service");

const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function teamAgentName(teamId) {
  return `expert-team-${teamId}`;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

class ExpertTeamService {
  /**
   * @param {{
   *   store: import("./team-store").ExpertTeamStore,
   *   experts: import("./service").ExpertService,
   *   logger?: import("../lib/logger").LoggerLike,
   * }} options
   */
  constructor(options = /** @type {any} */ ({})) {
    const { store, experts, logger = quietLogger } = options;
    if (!store || !experts) throw new AppError("TEAM_SERVICE_INCOMPLETE", "专家团队服务未初始化", { status: 500 });
    this.store = store;
    this.experts = experts;
    this.logger = logger.child ? logger.child({ component: "expert-team-service" }) : logger;
  }

  detail(team) {
    const expertNames = {};
    for (const expert of this.experts.list()) expertNames[expert.id] = expert.name;
    return {
      ...team,
      agentName: teamAgentName(team.id),
      leaderName: expertNames[team.leaderExpertId] ?? team.leaderExpertId,
      memberNames: team.memberExpertIds.map((id) => expertNames[id] ?? id),
    };
  }

  list() {
    return this.store.list().map((team) => this.detail(team));
  }

  get(id) {
    return this.detail(this.store.get(id));
  }

  validateExperts(team) {
    const ids = unique([team.leaderExpertId, ...team.memberExpertIds]);
    const missing = [];
    for (const id of ids) {
      try {
        this.experts.store.get(id);
      } catch {
        missing.push(id);
      }
    }
    if (missing.length) {
      throw new AppError("TEAM_EXPERT_NOT_FOUND", `团队成员专家不存在：${missing.join("、")}`, { status: 400 });
    }
  }

  save(input = {}) {
    const previous = input.id ? (() => {
      try { return this.store.get(input.id); } catch { return null; }
    })() : null;
    const saved = this.store.save(input);
    try {
      this.validateExperts(saved);
    } catch (error) {
      // 校验失败回滚到上一个状态，避免留下引用不存在专家的团队。
      if (previous) this.store.save(previous);
      else this.store.remove(saved.id);
      throw error;
    }
    return this.detail(saved);
  }

  delete(id) {
    return this.store.remove(id);
  }

  setEnabled(id, enabled) {
    return this.detail(this.store.setEnabled(id, enabled));
  }

  /** 团队负责人 = 某个专家；成员通过 agent 的 all 模式作为子 agent 被委派。 */
  agentDefinitions() {
    const definitions = {};
    for (const team of this.store.list()) {
      if (!team.enabled) continue;
      let leader;
      try {
        leader = this.experts.store.get(team.leaderExpertId);
      } catch {
        this.logger.warn("team leader missing", { event: "experts.team_leader_missing", teamId: team.id });
        continue;
      }
      if (leader.enabled === false) {
        this.logger.warn("team leader disabled", { event: "experts.team_leader_disabled", teamId: team.id });
        continue;
      }
      const resolved = this.experts.resolve(leader);
      const memberSummaries = [];
      const memberAgents = [];
      for (const memberId of team.memberExpertIds) {
        try {
          const member = this.experts.store.get(memberId);
          if (member.enabled === false) continue;
          memberAgents.push(expertAgentName(member.id));
          memberSummaries.push(`- ${expertAgentName(member.id)}：${member.name}${member.description ? ` — ${member.description}` : ""}`);
        } catch {
          // 成员被删除时跳过，不影响团队本身启动。
        }
      }
      const taskPermission = { "*": "deny" };
      for (const agentName of memberAgents) taskPermission[agentName] = "allow";
      const collaboration = [
        "## 团队协作",
        "你是团队负责人。先判断任务需要哪些成员，再把子任务委派出去；每个子任务都要说明目标、边界、验收标准。",
        "成员完成后，你负责交叉检查、整合结论，并给出统一的交付结果；不要把自己的判断伪装成成员结论。",
        team.instructions?.trim() ? `### 团队约定\n${team.instructions.trim()}` : "",
        memberSummaries.length ? `### 团队成员\n${memberSummaries.join("\n")}\n使用可用的子 agent / 委派工具调用成员（expert-<id>），不要再创建新的专家名。` : "",
      ].filter(Boolean).join("\n\n");
      definitions[teamAgentName(team.id)] = {
        description: team.description || `${team.name}（专家团队）`,
        // all：负责人既能直接作为会话主 agent，也保留被其他 agent 委派的能力。
        mode: "all",
        prompt: `${resolved.prompt}\n\n${collaboration}`,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.tools ? { tools: resolved.tools } : {}),
        // 负责人只能委派给本团队成员，避免团队 agent 被当成通用编排入口。
        permission: { task: taskPermission },
      };
    }
    return definitions;
  }

  /** 给运行时用：agentName -> { team, leader }。 */
  resolveAgent(agentName) {
    if (typeof agentName !== "string" || !agentName.startsWith("expert-team-")) return null;
    const id = agentName.slice("expert-team-".length);
    try {
      const team = this.store.get(id);
      const leader = this.experts.store.get(team.leaderExpertId);
      return { team, leader };
    } catch {
      return null;
    }
  }

  summaries() {
    return this.store.list()
      .filter((team) => team.enabled)
      .map((team) => ({
        agentName: teamAgentName(team.id),
        id: team.id,
        name: team.name,
        description: team.description,
        category: team.category,
        enabled: team.enabled,
      }));
  }
}

module.exports = { ExpertTeamService, teamAgentName };
