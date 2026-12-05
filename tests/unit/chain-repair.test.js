import { describe, expect, it } from "vitest";
import { repairDefinition } from "../../src/main/chains/repair";
import { validateDefinition } from "../../src/main/chains/validation";

function node(id, overrides = {}) {
  return {
    id,
    name: id,
    type: "processor",
    config: {},
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    dependsOn: [],
    timeout: 30_000,
    retries: 0,
    permissions: [],
    position: { x: 0, y: 0 },
    ...overrides,
  };
}

describe("architect output repair", () => {
  it("drops unknown permissions and node permissions not granted by the chain", () => {
    const { definition, warnings } = repairDefinition({
      name: "权限修复",
      permissions: ["market_data.read", "fs.read"],
      nodes: [
        node("a", { permissions: ["market_data.read", "fs.read"] }),
        node("b", { permissions: ["mcp.use"] }),
      ],
      edges: [],
    });

    expect(definition.permissions).toEqual(["fs.read"]);
    expect(definition.nodes[0].permissions).toEqual(["fs.read"]);
    expect(definition.nodes[1].permissions).toEqual([]);
    expect(warnings.map((item) => item.code)).toEqual(expect.arrayContaining([
      "REPAIRED_PERMISSION_DROPPED",
      "REPAIRED_PERMISSION_NOT_GRANTED",
    ]));
  });

  it("normalizes path/operator conditions into field/op and strips extra keys", () => {
    const { definition, warnings } = repairDefinition({
      name: "条件修复",
      permissions: [],
      nodes: [node("a"), node("b")],
      edges: [{
        id: "e1",
        from: "a",
        to: "b",
        kind: "condition",
        condition: { path: "result.ok", operator: "==", value: true, extra: "ignored" },
      }],
    });

    expect(definition.edges[0].condition).toEqual({ field: "result.ok", op: "eq", value: true });
    expect(warnings).toEqual([]);

    const unknown = repairDefinition({
      name: "未知运算符",
      permissions: [],
      nodes: [node("a"), node("b")],
      edges: [{ id: "e2", from: "a", to: "b", kind: "condition", condition: { field: "result.ok", op: "contains", value: "x" } }],
    });
    expect(unknown.definition.edges[0].condition.op).toBe("truthy");
    expect(unknown.warnings.some((item) => item.code === "REPAIRED_CONDITION_OP")).toBe(true);
  });

  it("drops ordinary cycle edges and invalid loop back edges", () => {
    const { definition, warnings } = repairDefinition({
      name: "去环",
      permissions: [],
      nodes: [node("a"), node("b"), node("c")],
      edges: [
        { id: "ab", from: "a", to: "b", kind: "depends" },
        { id: "bc", from: "b", to: "c", kind: "depends" },
        { id: "cb", from: "c", to: "b", kind: "depends" },
        { id: "loop", from: "a", to: "b", kind: "loop", condition: { field: "continue", op: "truthy" }, maxIterations: 3 },
      ],
    });

    expect(definition.edges.map((edge) => edge.id)).toEqual(["ab", "bc"]);
    expect(warnings.some((item) => item.code === "REPAIRED_CYCLE")).toBe(true);
    expect(warnings.some((item) => item.code === "REPAIRED_LOOP_DROPPED")).toBe(true);
  });

  it("turns the observed 8-node cycle/condition failure into a valid definition", () => {
    const ids = ["start", "plan", "collect", "merge", "draft", "critique", "finalize", "validate"];
    const nodes = ids.map((id) => node(id));
    const edges = [
      { id: "e1", from: "start", to: "plan", kind: "depends" },
      { id: "e2", from: "plan", to: "collect", kind: "depends" },
      { id: "e3", from: "collect", to: "merge", kind: "depends" },
      { id: "e4", from: "merge", to: "draft", kind: "depends" },
      { id: "e5", from: "draft", to: "critique", kind: "depends" },
      { id: "e6", from: "critique", to: "finalize", kind: "depends" },
      { id: "e7", from: "finalize", to: "validate", kind: "depends" },
      { id: "e8", from: "validate", to: "finalize", kind: "depends" },
      { id: "e11", from: "validate", to: "finalize", kind: "condition", condition: { path: "report.passed", operator: "==", value: true } },
    ];

    const { definition, warnings } = repairDefinition({
      name: "调研报告",
      description: "复现真实失败输出",
      permissions: ["market_data.read", "network.fetch"],
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      tests: [],
      acceptance: { minQualityScore: 0, requireHumanReview: false },
      maxParallel: 2,
      nodes,
      edges,
    });

    const report = validateDefinition(definition, { executors: ids.map(() => "processor") });
    expect(report.valid).toBe(true);
    expect(definition.permissions).toEqual(["network.fetch"]);
    expect(definition.edges.some((edge) => edge.id === "e11")).toBe(false);
    expect(warnings.some((item) => item.code === "REPAIRED_CYCLE")).toBe(true);
    expect(warnings.some((item) => item.code === "REPAIRED_PERMISSION_DROPPED")).toBe(true);
  });

  it("assigns test ids and converts meta expected assertions", () => {
    const { definition, warnings } = repairDefinition({
      name: "测试用例修复",
      permissions: [],
      nodes: [node("a")],
      edges: [],
      tests: [
        { name: "成功路径", input: {}, expected: { valid: true } },
        { name: "缺少主题", input: {}, expected: { error: true } },
      ],
    });

    expect(definition.tests[0].id).toBe("test-1");
    expect(definition.tests[0].expected).toBeUndefined();
    expect(definition.tests[1].id).toBe("test-2");
    expect(definition.tests[1].expectFailure).toBe(true);
    expect(definition.tests[1].repeatRuns).toBe(1);
    expect(warnings.some((item) => item.code === "REPAIRED_TEST_EXPECTED")).toBe(true);
  });

  it("keeps a valid definition unchanged", () => {
    const input = {
      name: "合法链路",
      permissions: ["fs.read"],
      nodes: [node("a", { permissions: ["fs.read"] }), node("b", { dependsOn: ["a"] })],
      edges: [{ id: "e1", from: "a", to: "b", kind: "depends" }],
    };
    const { definition, warnings } = repairDefinition(input);
    expect(warnings).toEqual([]);
    expect(definition.permissions).toEqual(["fs.read"]);
    expect(definition.edges.map((edge) => edge.id)).toEqual(["e1"]);
  });
});
