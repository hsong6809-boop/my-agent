import { describe, expect, it } from "vitest";
import { createChainNode } from "../../src/renderer/src/components/chain/NodePalette";
import { schemaFields } from "../../src/renderer/src/components/chain/ChainCapabilityCard";
import { CHAIN_NODE_LABELS, type ChainDraft, type ChainNodeType } from "../../src/renderer/src/lib/chain-types";
import { createDefinition } from "../../src/main/chains/models";
import { validateDefinition } from "../../src/main/chains/validation";

const draft = {
  id: "draft-contract",
  chainId: "chain-contract",
  parentVersionId: null,
  definition: {
    name: "契约测试",
    description: "",
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    nodes: [],
    edges: [],
    tests: [],
    acceptance: { minQualityScore: 0, requireHumanReview: false },
    permissions: [],
    maxParallel: 2,
  },
  conversationId: null,
  messages: [],
  testReports: [],
  validationReport: null,
  architect: {
    repairRounds: 0,
    maxRepairRounds: 3,
    noImprovementRounds: 0,
    budget: {},
    usage: { tokens: 0, costUsd: 0, durationMs: 0 },
    stopReason: null,
  },
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
} as ChainDraft;

describe("chain input schema to form fields", () => {
  it("maps integer, enum, array and object fields to typed controls", () => {
    const fields = schemaFields({
      type: "object",
      required: ["count", "items"],
      properties: {
        count: { type: "integer", description: "数量" },
        mode: { type: "string", enum: ["fast", "safe"] },
        items: { type: "array", items: { type: "string" } },
        options: { type: "object" },
        note: { type: "string", format: "textarea" },
      },
    });
    const byName = Object.fromEntries(fields.map((field) => [field.name, field.type]));
    expect(byName.count).toBe("number");
    expect(byName.mode).toBe("select");
    expect(byName.items).toBe("json");
    expect(byName.options).toBe("json");
    expect(byName.note).toBe("textarea");
    expect(fields.find((field) => field.name === "count")?.required).toBe(true);
    expect(fields.find((field) => field.name === "count")?.description).toBe("数量");
  });
});

describe("renderer node defaults match main-process validation", () => {
  for (const [type, label] of Object.entries(CHAIN_NODE_LABELS)) {
    it(`${label} defaults validate end to end`, () => {
      const node = createChainNode(draft, type as ChainNodeType);
      const definition = createDefinition({
        name: "契约测试",
        description: "",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        nodes: [node],
        edges: [],
        tests: [],
        acceptance: { minQualityScore: 0, requireHumanReview: false },
        permissions: node.permissions,
        maxParallel: 2,
      });
      const report = validateDefinition(definition, { executors: Object.keys(CHAIN_NODE_LABELS) });
      expect(report.errors).toEqual([]);
      expect(report.valid).toBe(true);
    });
  }
});
