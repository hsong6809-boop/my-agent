import { describe, expect, it } from "vitest";
import { createChainNode } from "../../src/renderer/src/components/chain/NodePalette";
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
