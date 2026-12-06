import { describe, expect, it } from "vitest";
import {
  MCP_STATUS_LABELS,
  MCP_TYPE_LABELS,
  MEMORY_MODE_LABELS,
  MEMORY_SCOPE_LABELS,
  MEMORY_TYPE_LABELS,
  SIDECAR_STATE_LABELS,
  STEP_STATUS_LABELS,
  TASK_STATUS_LABELS,
  VERIFICATION_STATUS_LABELS,
  labelOf,
} from "../../src/renderer/src/lib/labels";

/** 界面只允许出现中文标签，英文枚举值一旦漏掉映射就会原样漏出去 */
const CJK = /[\u4e00-\u9fff]/;

describe("labelOf", () => {
  it("maps a known enum value to its Chinese label", () => {
    expect(labelOf(TASK_STATUS_LABELS, "running")).toBe("运行中");
    expect(labelOf(MCP_STATUS_LABELS, "connected")).toBe("已连接");
    expect(labelOf(MEMORY_SCOPE_LABELS, "project")).toBe("项目");
  });

  it("falls back to the raw value for enums the renderer has not seen yet", () => {
    expect(labelOf(TASK_STATUS_LABELS, "brand_new_status")).toBe("brand_new_status");
  });

  it("renders a dash for missing values", () => {
    expect(labelOf(TASK_STATUS_LABELS, null)).toBe("—");
    expect(labelOf(TASK_STATUS_LABELS, undefined)).toBe("—");
    expect(labelOf(TASK_STATUS_LABELS, "")).toBe("—");
  });
});

describe("enum label coverage", () => {
  const cases: Array<[string, Record<string, string>, string[]]> = [
    ["task status", TASK_STATUS_LABELS, ["queued", "creating", "planning", "running", "waiting_permission", "paused", "succeeded", "failed", "cancelled"]],
    ["step status", STEP_STATUS_LABELS, ["pending", "running", "completed", "failed", "skipped"]],
    ["verification status", VERIFICATION_STATUS_LABELS, ["running", "passed", "failed", "replanning"]],
    ["mcp status", MCP_STATUS_LABELS, ["connected", "connecting", "disabled", "failed", "unknown"]],
    ["mcp type", MCP_TYPE_LABELS, ["local", "remote"]],
    ["memory scope", MEMORY_SCOPE_LABELS, ["user", "project", "agent"]],
    ["memory type", MEMORY_TYPE_LABELS, ["fact", "preference", "episode", "document", "relation"]],
    ["memory mode", MEMORY_MODE_LABELS, ["hybrid", "lexical", "unavailable"]],
    ["sidecar state", SIDECAR_STATE_LABELS, ["starting", "running", "stopping", "stopped", "failed"]],
  ];

  it.each(cases)("covers every %s value with a Chinese label", (_name, labels, values) => {
    for (const value of values) {
      expect(labels[value], `${value} 缺少中文标签`).toBeTruthy();
      expect(labels[value], `${value} 未本地化，界面会直接印出英文枚举`).not.toBe(value);
    }
  });

  it("keeps latin letters only for the product name Agent", () => {
    const latin = Object.entries(MEMORY_SCOPE_LABELS).filter(([, label]) => !CJK.test(label));
    expect(latin).toEqual([["agent", "Agent"]]);
  });

  it("keeps memory scope labels distinct so the write-scope buttons stay readable", () => {
    const labels = Object.values(MEMORY_SCOPE_LABELS);
    expect(new Set(labels).size).toBe(labels.length);
  });
});
