import { describe, expect, it, vi } from "vitest";
import { ArchitectService, parseJsonObject } from "../../src/main/chains/architect";
import { validateDefinition } from "../../src/main/chains/validation";

function rawDefinition(name = "起草链路", overrides = {}) {
  return {
    name,
    description: "测试链路",
    nodes: [
      { id: "start", type: "input", name: "收集输入", config: {}, dependsOn: [] },
      {
        id: "work",
        type: "processor",
        name: "整理输入",
        config: { operation: "template", template: "{{input}}" },
        dependsOn: ["start"],
      },
    ],
    edges: [{ id: "edge-start-work", from: "start", to: "work", kind: "depends" }],
    maxParallel: 2,
    ...overrides,
  };
}

function fakeEngine(raw = JSON.stringify(rawDefinition())) {
  return {
    createSession: vi.fn(async () => ({ id: "architect-session" })),
    sendMessage: vi.fn(async () => ({ text: raw, usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.05 } })),
    abortSession: vi.fn(async () => {}),
  };
}

function generatorFor(handler) {
  return vi.fn(async (prompt, meta) => {
    if (handler) return handler(prompt, meta);
    return { raw: JSON.stringify(rawDefinition()), usage: {} };
  });
}

describe("ArchitectService construction", () => {
  it("keeps the prototype generate method and stores the adapter on generator", async () => {
    const generate = generatorFor();
    const service = new ArchitectService({ generate });
    expect(Object.prototype.hasOwnProperty.call(service, "generate")).toBe(false);
    expect(service.generate).toBe(ArchitectService.prototype.generate);
    expect(service.generator).toBe(generate);

    const result = await service.generate({ requirement: "搭建链路" });
    expect(result.definition.nodes.map((node) => node.id)).toEqual(["start", "work"]);
    expect(result.definition.name).toBe("起草链路");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("also accepts the generator option and an engine fallback", async () => {
    const generator = generatorFor();
    const viaGenerator = new ArchitectService({ generator });
    expect(viaGenerator.generator).toBe(generator);

    const engine = fakeEngine();
    const viaEngine = new ArchitectService({ engine });
    expect(viaEngine.generator).toBeNull();
    const result = await viaEngine.generate({ requirement: "搭建链路" });
    expect(result.sessionId).toBe("architect-session");
    expect(result.usage).toMatchObject({ costUsd: 0.05 });
  });

  it("reuses the existing architect session and passes bounded history", async () => {
    const engine = fakeEngine();
    const service = new ArchitectService({ engine });

    const result = await service.generate({
      requirement: "把验收标准补充得更严格",
      sessionId: "architect-session",
      history: [
        { role: "user", content: "先做一版漫剧链路" },
        { role: "architect", content: "已拆成三个节点" },
      ],
    });

    expect(engine.createSession).not.toHaveBeenCalled();
    expect(engine.sendMessage).toHaveBeenCalledOnce();
    const [, payload] = engine.sendMessage.mock.calls[0];
    expect(payload.text).not.toContain("## 之前的对话");
    expect(result.sessionId).toBe("architect-session");
  });

  it("includes bounded recent history when starting a fresh session", async () => {
    const engine = fakeEngine();
    const service = new ArchitectService({ engine });

    await service.generate({
      requirement: "继续修改",
      history: [{ role: "user", content: "先做一版漫剧链路" }],
    });

    expect(engine.createSession).toHaveBeenCalledOnce();
    const [, payload] = engine.sendMessage.mock.calls[0];
    expect(payload.text).toContain("## 之前的对话");
    expect(payload.text).toContain("先做一版漫剧链路");
  });

  it("requires an engine or a generator", () => {
    expect(() => new ArchitectService()).toThrow(expect.objectContaining({ code: "ARCHITECT_ENGINE_REQUIRED" }));
  });
});

describe("parseJsonObject", () => {
  it("parses bare, fenced and prose-wrapped JSON", () => {
    const definition = rawDefinition();
    expect(parseJsonObject(JSON.stringify(definition))).toMatchObject({ name: "起草链路" });

    const fenced = "```json\n" + JSON.stringify(definition) + "\n```";
    expect(parseJsonObject(fenced)).toMatchObject({ name: "起草链路" });

    const wrapped = `好的，下面是链路定义：\n\`\`\`json\n${JSON.stringify(definition)}\n\`\`\`\n如果还需要调整节点数量请告诉我。`;
    expect(parseJsonObject(wrapped)).toMatchObject({ name: "起草链路", maxParallel: 2 });

    const inline = "我建议如下：{\"name\":\"说明文字包裹\",\"nodes\":[],\"edges\":[]} 以上，请确认。";
    expect(parseJsonObject(inline)).toMatchObject({ name: "说明文字包裹" });
  });

  it("ignores braces inside strings and unwraps model envelopes", () => {
    expect(parseJsonObject("提示 {\"name\":\"a}b\",\"nodes\":[],\"edges\":[]} 结束")).toMatchObject({ name: "a}b" });
    expect(parseJsonObject({ definition: rawDefinition() })).toMatchObject({ name: "起草链路" });
    expect(parseJsonObject({ text: JSON.stringify(rawDefinition("来自文本")) })).toMatchObject({ name: "来自文本" });
    expect(parseJsonObject({ raw: JSON.stringify(rawDefinition("来自 raw")) })).toMatchObject({ name: "来自 raw" });
    expect(parseJsonObject({ output: JSON.stringify(rawDefinition("来自输出")) })).toMatchObject({ name: "来自输出" });
  });

  it("rejects payloads without an object", () => {
    expect(() => parseJsonObject("完全没有 JSON 的回答")).toThrow(expect.objectContaining({ code: "ARCHITECT_INVALID_JSON" }));
    expect(() => parseJsonObject("[1,2,3]")).toThrow(expect.objectContaining({ code: "ARCHITECT_INVALID_JSON" }));
    expect(() => parseJsonObject(42)).toThrow(expect.objectContaining({ code: "ARCHITECT_INVALID_JSON" }));
  });

  it("generates a definition from prose-wrapped model output", async () => {
    const service = new ArchitectService({
      generate: generatorFor(() => "好的：\n{\"name\":\"散文包裹\",\"nodes\":[{\"id\":\"only\",\"type\":\"processor\",\"name\":\"处理\",\"config\":{},\"dependsOn\":[]}],\"edges\":[]}\n完毕。"),
    });
    const result = await service.generate({ requirement: "只放一个节点" });
    expect(result.definition.name).toBe("散文包裹");
    expect(result.definition.nodes).toHaveLength(1);
  });
});

describe("ArchitectService repair budget", () => {
  it("counts a repair round after every generation", async () => {
    const service = new ArchitectService({ generate: generatorFor(), repairBudget: 3 });
    expect(service.repairBudget).toMatchObject({
      repairRounds: 0,
      maxRepairRounds: 3,
      noImprovementRounds: 0,
      stopReason: null,
      budget: { maxCostUsd: 3 },
    });
    await service.repair({ currentDefinition: rawDefinition(), feedback: { failedTestCaseIds: ["case-1"] }, previousScore: 0.2 });
    expect(service.repairBudget.repairRounds).toBe(1);
    await service.repair({ feedback: { failedTestCaseIds: [] } });
    expect(service.repairBudget.repairRounds).toBe(2);
  });

  it("stops after three rounds and rejects the next repair", async () => {
    const generate = generatorFor();
    const service = new ArchitectService({ generate, maxRepairRounds: 3, repairBudget: { maxCostUsd: 100 } });
    for (let round = 0; round < 3; round += 1) {
      await service.repair({ feedback: { failedTestCaseIds: [`case-${round}`] }, previousScore: round / 10 });
    }
    expect(service.repairBudget.repairRounds).toBe(3);
    expect(service.repairBudget.stopReason).toBe("max_rounds");
    expect(service.canRepair()).toBe(false);
    await expect(service.repair({})).rejects.toMatchObject({ code: "ARCHITECT_REPAIR_STOPPED" });
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("stops after two consecutive rounds without improvement", async () => {
    const service = new ArchitectService({ generate: generatorFor(), repairBudget: { maxRounds: 9, maxCostUsd: 100 } });
    await service.repair({ feedback: { report: { passRate: 0.5 } } });
    service.recordRepairOutcome({ score: 0.5, improved: false });
    expect(service.repairBudget.noImprovementRounds).toBe(1);
    await service.repair({ feedback: { report: { passRate: 0.5 } } });
    service.recordRepairOutcome({ score: 0.5, improved: false });
    expect(service.repairBudget.noImprovementRounds).toBe(2);
    expect(service.repairBudget.stopReason).toBe("no_improvement");
    await expect(service.repair({ feedback: { report: { passRate: 0.9 } } }))
      .rejects.toMatchObject({ code: "ARCHITECT_REPAIR_STOPPED" });
  });

  it("resets the no-improvement counter when the score improves", async () => {
    const service = new ArchitectService({ generate: generatorFor(), repairBudget: { maxRounds: 9, maxCostUsd: 100 } });
    await service.repair({ feedback: { report: { passRate: 0.5 } } });
    service.recordRepairOutcome({ score: 0.5, improved: false });
    expect(service.repairBudget.noImprovementRounds).toBe(1);
    await service.repair({ feedback: { report: { passRate: 0.9 } } });
    service.recordRepairOutcome({ score: 0.9, improved: true });
    expect(service.repairBudget.noImprovementRounds).toBe(0);
    expect(service.repairBudget.stopReason).toBeNull();
  });

  it("stops when the cost budget is exceeded", async () => {
    const service = new ArchitectService({
      generate: generatorFor(() => ({ raw: JSON.stringify(rawDefinition()), usage: { costUsd: 0.6 } })),
      repairBudget: { maxRounds: 9, budget: { maxCostUsd: 0.5 } },
    });
    await service.repair({ feedback: { failedTestCaseIds: ["case-1"] } });
    expect(service.repairBudget.usage.costUsd).toBeCloseTo(0.6);
    expect(service.repairBudget.stopReason).toBe("budget_exceeded");
    await expect(service.repair({})).rejects.toMatchObject({ code: "ARCHITECT_REPAIR_STOPPED" });
  });

  it("stops when the token budget is exceeded", async () => {
    const service = new ArchitectService({
      generate: generatorFor(() => ({ raw: JSON.stringify(rawDefinition()), usage: { inputTokens: 60, outputTokens: 60 } })),
      repairBudget: { maxRounds: 9, budget: { maxTokens: 100 } },
    });
    await service.repair({});
    expect(service.repairBudget.usage.tokens).toBe(120);
    expect(service.repairBudget.stopReason).toBe("budget_exceeded");
  });

  it("surfaces a clear error when repair output is not a definition", async () => {
    const service = new ArchitectService({ generate: generatorFor(() => ({ raw: "抱歉，我无法完成" })) });
    await expect(service.repair({})).rejects.toMatchObject({ code: "ARCHITECT_INVALID_JSON" });
    expect(service.repairBudget.repairRounds).toBe(0);
  });
});

describe("ArchitectService definition normalization", () => {
  it("validates requirements and node limits", async () => {
    const service = new ArchitectService({ generate: generatorFor() });
    await expect(service.generate({ requirement: "  " })).rejects.toMatchObject({ code: "ARCHITECT_REQUIREMENT_REQUIRED" });
    await expect(service.generate({ requirement: "x", maxNodes: 0 })).rejects.toMatchObject({ code: "ARCHITECT_NODE_LIMIT" });

    const tooMany = new ArchitectService({
      generate: generatorFor(() => JSON.stringify(rawDefinition("多节点", {
        edges: [],
        nodes: [
          { id: "a", type: "processor", name: "a", config: {}, dependsOn: [] },
          { id: "b", type: "processor", name: "b", config: {}, dependsOn: ["a"] },
        ],
      }))),
    });
    await expect(tooMany.generate({ requirement: "x", maxNodes: 1 })).rejects.toMatchObject({ code: "ARCHITECT_NODE_LIMIT" });
  });

  it("merges an incremental modification into the current definition", async () => {
    const service = new ArchitectService({
      generate: generatorFor(() => JSON.stringify({
        changedNodeIds: ["work"],
        nodes: [{ id: "work", type: "processor", name: "改写后", config: { operation: "format", format: "text" }, dependsOn: ["start"] }],
      })),
    });
    const result = await service.generate({ requirement: "改写 work 节点", currentDefinition: rawDefinition() });
    const work = result.definition.nodes.find((node) => node.id === "work");
    expect(work.name).toBe("改写后");
    expect(work.config).toMatchObject({ operation: "format", format: "text" });
    expect(result.definition.nodes.map((node) => node.id).sort()).toEqual(["start", "work"]);
    expect(result.changedNodeIds).toContain("work");
  });
});

describe("permission and node compatibility with real model output", () => {
  async function generateWith(overrides) {
    const service = new ArchitectService({
      generate: generatorFor(() => ({ raw: JSON.stringify(rawDefinition("回归链路", overrides)), usage: {} })),
    });
    return service.generate({ requirement: "构建回归链路" });
  }

  it("accepts permission tokens written in natural language", async () => {
    const result = await generateWith({ permissions: ["读取文件", "网络访问"] });
    const validation = validateDefinition(result.definition);
    expect(validation.errors.filter((e) => e.code === "UNKNOWN_PERMISSION")).toEqual([]);
  });

  it("accepts the boolean permission object the renderer sends back", async () => {
    // 前端把权限归一化成布尔对象；不接受会让"修改已有链路"直接失败。
    const result = await generateWith({ permissions: { fileRead: true, network: true } });
    expect(result.definition.permissions).toEqual(expect.arrayContaining(["fs.read", "network.fetch"]));
    const validation = validateDefinition(result.definition);
    expect(validation.errors.filter((e) => e.code.includes("PERMISSION"))).toEqual([]);
  });

  it("folds tool grants into mcp.use instead of treating tool names as permissions", async () => {
    const result = await generateWith({ permissions: { fileRead: true, tools: ["bash"] } });
    expect(result.definition.permissions).toContain("mcp.use");
    expect(result.definition.permissions).not.toContain("bash");
  });

  it("tolerates nodes without dependsOn", async () => {
    // 根节点通常不带 dependsOn，字段缺失不应被判为非法。
    const service = new ArchitectService({
      generate: generatorFor(() => ({
        raw: JSON.stringify({
          name: "无依赖链路",
          description: "单节点",
          nodes: [{ id: "only", type: "agent", name: "唯一节点", config: { prompt: "p" } }],
          edges: [],
          permissions: [],
          tests: [],
          acceptance: {},
        }),
        usage: {},
      })),
    });
    const result = await service.generate({ requirement: "单节点链路" });
    expect(result.definition.nodes[0].dependsOn).toEqual([]);
  });

  it("drops unknown permissions with an explicit repair warning instead of failing the whole chain", async () => {
    const result = await generateWith({ permissions: ["something_else"] });
    expect(result.definition.permissions).toEqual([]);
    expect(result.warnings.some((item) => item.code === "REPAIRED_PERMISSION_DROPPED")).toBe(true);
    const validation = validateDefinition(result.definition);
    expect(validation.errors.filter((e) => e.code === "UNKNOWN_PERMISSION")).toEqual([]);
  });

  it("documents node configs and edges so the model does not have to guess", async () => {
    // 模型看不到执行器实现；提示词里缺少字段说明就只能猜，猜出的 config
    // 能保存但在运行期失败，所以这份说明书是功能的一部分。
    let captured = "";
    const service = new ArchitectService({
      generate: generatorFor((prompt) => {
        captured = prompt;
        return { raw: JSON.stringify(rawDefinition()), usage: {} };
      }),
    });
    await service.generate({ requirement: "任意需求" });
    expect(captured).toContain("config.prompt 必填");
    expect(captured).toContain("map、filter、merge、template、format");
    expect(captured).toContain("depends、condition、loop");
    expect(captured).toContain("maxItems");
    expect(captured).toContain("fs.read");
    expect(captured).toContain("示例链路");
  });
});
