const fs = require("fs");
const os = require("os");
const path = require("path");
const { ExpertStore } = require("../../src/main/experts/store");
const { ExpertService } = require("../../src/main/experts/service");
const { ExpertTeamStore } = require("../../src/main/experts/team-store");
const { ExpertTeamService } = require("../../src/main/experts/team-service");
const { SessionAgentStore } = require("../../src/main/experts/session-store");
const { ExpertUsageStore } = require("../../src/main/experts/usage-store");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-expert-teams-"));
  tempDirs.push(dir);
  return dir;
}

function expert(id, name) {
  return {
    id,
    name,
    description: `${name}描述`,
    category: "general",
    persona: `你是${name}。`,
    knowledge: [],
    skills: [],
    tools: { allow: ["read"], deny: [] },
    model: null,
    outputContract: "先给结论。",
    enabled: true,
  };
}

function build() {
  const root = tempDir();
  const expertStore = new ExpertStore({ root: path.join(root, "experts") });
  const expertService = new ExpertService({
    store: expertStore,
    prompts: () => ({ behavior: "通用行为层" }),
  });
  expertService.save(expert("leader", "负责人"));
  expertService.save(expert("writer", "写作成员"));
  expertService.save(expert("reviewer", "审校成员"));
  const teamStore = new ExpertTeamStore({ filePath: path.join(root, "experts", "teams.json") });
  const teamService = new ExpertTeamService({ store: teamStore, experts: expertService });
  return { root, expertStore, expertService, teamStore, teamService };
}

function team(overrides = {}) {
  return {
    id: "content-team",
    name: "内容团队",
    description: "负责内容生产",
    category: "writing",
    leaderExpertId: "leader",
    memberExpertIds: ["writer", "reviewer"],
    instructions: "先由负责人拆题，再让成员分别写作和审校。",
    enabled: true,
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("ExpertTeamStore / ExpertTeamService", () => {
  it("creates, updates and toggles teams", () => {
    const { teamStore } = build();
    const created = teamStore.save(team());
    expect(created.version).toBe("1.0.0");
    expect(created.memberExpertIds).toEqual(["writer", "reviewer"]);

    const updated = teamStore.save({ ...created, instructions: "先审校再交付。" });
    expect(updated.version).toBe("1.0.1");
    expect(teamStore.list()).toHaveLength(1);

    const disabled = teamStore.setEnabled("content-team", false);
    expect(disabled.enabled).toBe(false);
    teamStore.remove("content-team");
    expect(teamStore.list()).toHaveLength(0);
  });

  it("rejects teams that reference missing experts and rolls back", () => {
    const { teamStore, teamService } = build();
    expect(() => teamService.save(team({ leaderExpertId: "missing" }))).toThrow(/不存在/);
    expect(teamStore.list()).toHaveLength(0);

    expect(() => teamService.save(team({ memberExpertIds: ["writer", "missing"] }))).toThrow(/不存在/);
    expect(teamStore.list()).toHaveLength(0);
  });

  it("registers a team agent with leader prompt and member catalog", () => {
    const { teamService } = build();
    teamService.save(team());
    const definitions = teamService.agentDefinitions();
    const agent = definitions["expert-team-content-team"];
    expect(agent).toBeTruthy();
    expect(agent.mode).toBe("all");
    expect(agent.prompt).toContain("负责人");
    expect(agent.prompt).toContain("expert-writer");
    expect(agent.prompt).toContain("expert-reviewer");
    expect(agent.prompt).toContain("先由负责人拆题");
    expect(agent.prompt).toContain("expert-writer");
    expect(agent.permission.task).toMatchObject({ "*": "deny", "expert-writer": "allow", "expert-reviewer": "allow" });
    expect(teamService.resolveAgent("expert-team-content-team").leader.name).toBe("负责人");
    expect(teamService.summaries()[0].agentName).toBe("expert-team-content-team");
  });
});

describe("SessionAgentStore", () => {
  it("binds, reads and clears session agents", () => {
    const store = new SessionAgentStore({ filePath: path.join(tempDir(), "session-agents.json") });
    expect(store.get("s1")).toBeNull();
    store.set("s1", "expert-leader");
    expect(store.get("s1")).toBe("expert-leader");
    store.set("s1", null);
    expect(store.get("s1")).toBeNull();
  });
});

describe("ExpertUsageStore", () => {
  it("counts runs and unique sessions per agent", () => {
    const store = new ExpertUsageStore({ filePath: path.join(tempDir(), "usage.json") });
    expect(store.record("lian", "s1")).toBeNull();
    store.record("expert-leader", "s1");
    store.record("expert-leader", "s1");
    store.record("expert-leader", "s2");
    const stats = store.list()["expert-leader"];
    expect(stats.runs).toBe(3);
    expect(stats.sessions).toBe(2);
    expect(stats.lastUsedAt).toBeTruthy();
  });
});
