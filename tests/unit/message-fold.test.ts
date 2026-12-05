import { describe, expect, it } from "vitest";
import { splitAssistantParts } from "../../src/renderer/src/lib/message-fold";

const text = (id: string, value: string) => ({ id, type: "text", text: value }) as any;
const reasoning = (id: string, value = "想一想") => ({ id, type: "reasoning", text: value }) as any;
const tool = (id: string) => ({ id, type: "tool", tool: "read", state: { status: "completed" } }) as any;

describe("splitAssistantParts", () => {
  it("does not fold when there is no process part", () => {
    const parts = [text("t1", "直接回答")];
    const split = splitAssistantParts(parts);
    expect(split.folding).toBe(false);
    expect(split.visibleParts).toEqual(parts);
  });

  it("folds thinking and tool calls into one process block before the answer", () => {
    const parts = [reasoning("r1"), tool("x1"), text("t1", "最终结论")];
    const split = splitAssistantParts(parts);
    expect(split.folding).toBe(true);
    expect(split.processParts.map((part) => part.id)).toEqual(["r1", "x1"]);
    expect(split.visibleParts.map((part) => part.id)).toEqual(["t1"]);
  });

  it("uses the last process part as the boundary, hiding earlier narration too", () => {
    const parts = [
      reasoning("r1"),
      text("t1", "我先看下文件"),
      tool("x1"),
      text("t2", "最终结论"),
      text("t3", "补充一句"),
    ];
    const split = splitAssistantParts(parts);
    expect(split.folding).toBe(true);
    expect(split.processParts.map((part) => part.id)).toEqual(["r1", "t1", "x1"]);
    expect(split.visibleParts.map((part) => part.id)).toEqual(["t2", "t3"]);
  });

  it("does not fold a process-only turn without a final answer", () => {
    const parts = [reasoning("r1"), tool("x1")];
    const split = splitAssistantParts(parts);
    expect(split.folding).toBe(false);
    expect(split.visibleParts).toEqual(parts);
  });

  it("does not expose a fold when only non-text parts follow the process", () => {
    const parts = [reasoning("r1"), { id: "f1", type: "file", filename: "a.txt" } as any];
    expect(splitAssistantParts(parts).folding).toBe(false);
  });

  it("treats step markers as process parts", () => {
    const parts = [
      { id: "s1", type: "step-start" } as any,
      reasoning("r1"),
      { id: "s2", type: "step-finish" } as any,
      text("t1", "结论"),
    ];
    const split = splitAssistantParts(parts);
    expect(split.folding).toBe(true);
    expect(split.processParts).toHaveLength(3);
    expect(split.visibleParts.map((part) => part.id)).toEqual(["t1"]);
  });
});
