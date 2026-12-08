const fs = require("fs");
const os = require("os");
const path = require("path");
const { ExpertStore } = require("../../src/main/experts/store");
const { ExpertService, selectKnowledgeExcerpts } = require("../../src/main/experts/service");

let tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-experts-"));
  tempDirs.push(dir);
  return dir;
}

function customExpert(overrides = {}) {
  return {
    id: "custom-expert",
    name: "自定义专家",
    description: "测试用专家",
    category: "general",
    persona: "你是一位测试专家。",
    knowledge: [{ name: "测试知识", content: "只回答测试相关的问题。" }],
    skills: [],
    tools: { allow: ["read", "grep"], deny: ["bash"] },
    model: null,
    outputContract: "先给结论。",
    enabled: true,
    ...overrides,
  };
}

function fakeSkills(ids = []) {
  const known = new Set(ids);
  return {
    get(id) {
      if (!known.has(id)) {
        const error = new Error("Skill 不存在");
        error.code = "SKILL_NOT_FOUND";
        throw error;
      }
      return { id, name: id, description: `${id} 描述`, content: `# ${id}\n先读材料再动手。` };
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("ExpertStore", () => {
  it("seeds builtin experts once and does not resurrect deleted ones", () => {
    const root = path.join(tempDir(), "experts");
    const store = new ExpertStore({ root });
    const seeded = store.list();
    expect(seeded.length).toBeGreaterThanOrEqual(5);
    expect(seeded.every((item) => item.enabled)).toBe(true);
    expect(seeded.some((item) => item.id === "gov-writing")).toBe(true);

    store.remove("gov-writing");
    const reopened = new ExpertStore({ root });
    expect(reopened.list().some((item) => item.id === "gov-writing")).toBe(false);
  });

  it("creates immutable versions and keeps enabled as catalog metadata", () => {
    const store = new ExpertStore({ root: path.join(tempDir(), "experts") });
    const created = store.create(customExpert());
    expect(created.version).toBe("1.0.0");
    expect(store.get("custom-expert").persona).toContain("测试专家");

    const updated = store.update("custom-expert", { persona: "你是一位升级后的专家。" });
    expect(updated.version).toBe("1.0.1");
    expect(store.get("custom-expert", { version: "1.0.0" }).persona).toContain("测试专家");
    expect(store.get("custom-expert").persona).toContain("升级后");

    const disabled = store.setEnabled("custom-expert", false);
    expect(disabled.enabled).toBe(false);
    expect(store.get("custom-expert").version).toBe("1.0.1");
    expect(store.list().find((item) => item.id === "custom-expert").enabled).toBe(false);
  });

  it("lists versions and can roll back to an older snapshot", () => {
    const store = new ExpertStore({ root: path.join(tempDir(), "experts") });
    store.create(customExpert());
    store.update("custom-expert", { persona: "升级后的人设。" });
    const versions = store.listVersions("custom-expert");
    expect(versions.map((item) => item.version)).toEqual(["1.0.1", "1.0.0"]);
    expect(versions[0].current).toBe(true);

    store.activateVersion("custom-expert", "1.0.0");
    expect(store.get("custom-expert").version).toBe("1.0.0");
    expect(store.get("custom-expert").persona).toContain("测试专家");
    expect(store.listVersions("custom-expert").find((item) => item.version === "1.0.0").current).toBe(true);
  });

  it("rejects invalid ids and duplicate imports", () => {
    const store = new ExpertStore({ root: path.join(tempDir(), "experts") });
    expect(() => store.create(customExpert({ id: "Bad Id" }))).toThrow(/id 不合法/);

    store.create(customExpert());
    const exported = store.export("custom-expert");
    expect(() => store.import(exported)).toThrow(/已存在/);

    const other = new ExpertStore({ root: path.join(tempDir(), "experts") });
    const imported = other.import(exported);
    expect(imported.id).toBe("custom-expert");
    expect(other.get("custom-expert").persona).toContain("测试专家");
  });

  it("removes definition, versions and catalog entry", () => {
    const root = path.join(tempDir(), "experts");
    const store = new ExpertStore({ root });
    store.create(customExpert());
    expect(fs.existsSync(path.join(root, "experts", "custom-expert", "expert.json"))).toBe(true);
    expect(store.remove("custom-expert")).toBe(true);
    expect(store.list().some((item) => item.id === "custom-expert")).toBe(false);
    expect(fs.existsSync(path.join(root, "experts", "custom-expert"))).toBe(false);
  });
});

describe("ExpertService", () => {
  function buildService(overrides = {}) {
    const store = new ExpertStore({ root: path.join(tempDir(), "experts") });
    return {
      store,
      service: new ExpertService({
        store,
        skills: fakeSkills(["ai-text-humanize"]),
        prompts: () => ({ behavior: "通用行为层：先理解再动手。" }),
        mcpServers: () => ["docs", "web"],
        ...overrides,
      }),
    };
  }

  it("registers enabled experts in all mode with composed prompts", () => {
    const { service } = buildService();
    const definitions = service.agentDefinitions();
    expect(definitions["expert-gov-writing"]).toBeTruthy();
    // all：既能作为会话主 agent，也能被专家团队负责人委派。
    expect(definitions["expert-gov-writing"].mode).toBe("all");
    expect(definitions["expert-gov-writing"].prompt).toContain("通用行为层");
    expect(definitions["expert-gov-writing"].prompt).toContain("公文写作专家");
    expect(definitions["expert-gov-writing"].prompt).toContain("领域知识");
    expect(definitions["expert-gov-writing"].prompt).toContain("交付规范");
    // 全局技能工具被关闭，绑定技能内容直接内置。
    expect(definitions["expert-gov-writing"].tools.skill).toBe(false);
  });

  it("excludes disabled experts and maps tools allow/deny", () => {
    const { store, service } = buildService();
    store.create(customExpert({ skills: [{ id: "ai-text-humanize" }] }));
    let definition = service.agentDefinitions()["expert-custom-expert"];
    expect(definition.tools).toMatchObject({ bash: false, read: true, grep: true, write: false, edit: false });
    expect(definition.prompt).toContain("ai-text-humanize");

    store.setEnabled("custom-expert", false);
    expect(service.agentDefinitions()["expert-custom-expert"]).toBeUndefined();
  });

  it("rejects missing skills and previews resolved prompt", () => {
    const { service } = buildService();
    expect(() => service.save(customExpert({ skills: [{ id: "missing-skill" }] }))).toThrow(/技能不存在/);

    const saved = service.save(customExpert({ skills: [{ id: "ai-text-humanize" }] }));
    const preview = service.preview(saved.id);
    expect(preview.agentName).toBe("expert-custom-expert");
    expect(preview.prompt).toContain("测试专家");
    expect(preview.tools).toMatchObject({ bash: false, read: true, grep: true, write: false });
  });

  it("returns architect summaries without full prompts", () => {
    const { service } = buildService();
    const summaries = service.summaries();
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries[0].agentName).toMatch(/^expert-/);
    expect(summaries[0].persona).toBeUndefined();
  });

  it("embeds bound skill content and filters unbound MCP tools", () => {
    const { service } = buildService();
    const saved = service.save(customExpert({
      skills: [{ id: "ai-text-humanize" }],
      mcpServers: ["docs"],
    }));
    expect(saved.mcpServers).toEqual(["docs"]);
    const preview = service.preview(saved.id);
    const prompt = preview.prompt;
    expect(prompt).toContain("绑定技能");
    expect(prompt).toContain("先读材料再动手");
    // 未绑定的 MCP server 用通配符整组关闭，不依赖 /mcp 工具枚举。
    expect(preview.tools["web_*"]).toBe(false);
    expect(preview.tools["docs_*"]).toBeUndefined();

    const overrides = service.toolOverrides(
      { ...saved, mcpServers: ["docs"] },
      { mcpTools: [{ name: "docs_search", server: "docs" }, { name: "web_search", server: "web" }] },
    );
    expect(overrides).toMatchObject({ skill: false, bash: false, docs_search: true, web_search: false });
  });

  it("retrieves the most relevant knowledge paragraphs for the question", () => {
    const expert = customExpert({
      knowledge: [
        { name: "公文格式", content: "公文标题由发文机关、事由和文种组成。\n\n落款写发文机关和日期。" },
        { name: "数据分析", content: "先定义指标口径，再检查缺失值。\n\n相关不等于因果。" },
      ],
    });
    const excerpt = selectKnowledgeExcerpts(expert, "公文标题应该怎么写？");
    expect(excerpt).toContain("公文标题");
    expect(excerpt).not.toContain("相关不等于因果");
  });
});
