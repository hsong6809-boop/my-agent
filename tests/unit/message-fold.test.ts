import { describe, expect, it } from "vitest";
import { foldMessages, splitAssistantParts } from "../../src/renderer/src/lib/message-fold";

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

  it("treats step markers as process parts but never as the boundary", () => {
    const parts = [
      { id: "s1", type: "step-start" } as any,
      reasoning("r1"),
      { id: "s2", type: "step-finish" } as any,
      text("t1", "结论"),
    ];
    const split = splitAssistantParts(parts);
    expect(split.folding).toBe(true);
    // 边界是最后一段思考；step-finish 排在它后面，不能拿来当分界
    expect(split.processParts.map((part) => part.id)).toEqual(["s1", "r1"]);
    expect(split.visibleParts.map((part) => part.id)).toEqual(["s2", "t1"]);
  });
});

/* ------------------------- 跨消息折叠 ------------------------- */

const message = (id: string, role: "user" | "assistant", parts: any[]) =>
  ({ info: { id, sessionID: "ses_1", role, time: { created: 1 } }, parts }) as any;

describe("foldMessages", () => {
  it("merges every assistant message of a finished turn into one folded row", () => {
    // 真实形态：一次工具调用一条消息，最后一条才有正文
    const messages = [
      message("m_user", "user", [text("u1", "了解下这个项目")]),
      message("m_a1", "assistant", [reasoning("r1"), tool("x1")]),
      message("m_a2", "assistant", [reasoning("r2"), tool("x2")]),
      message("m_a3", "assistant", [text("t1", "这是结论")]),
    ];
    const rows = foldMessages(messages);
    expect(rows).toHaveLength(2);
    expect(rows[0].kind).toBe("message");
    const folded = rows[1];
    expect(folded.kind).toBe("folded");
    if (folded.kind !== "folded") return;
    expect(folded.processParts.map((part) => part.id)).toEqual(["r1", "x1", "r2", "x2"]);
    // 折叠行挂在边界消息上，后面的纯正文消息并进这一行的回答里
    expect(folded.answer.info.id).toBe("m_a2");
    expect(folded.answerParts.map((part) => part.id)).toEqual(["t1"]);
    expect(folded.hiddenIds).toEqual(["m_a1", "m_a3"]);
  });

  it("keeps the answer message's own reasoning inside the fold", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [tool("x1")]),
      message("m_a2", "assistant", [reasoning("r2"), text("t1", "结论"), text("t2", "补充")]),
    ];
    const rows = foldMessages(messages);
    const folded = rows[1];
    if (folded.kind !== "folded") throw new Error("expected folded");
    expect(folded.processParts.map((part) => part.id)).toEqual(["x1", "r2"]);
    expect(folded.answerParts.map((part) => part.id)).toEqual(["t1", "t2"]);
  });

  it("leaves a turn without any final answer untouched", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [reasoning("r1"), tool("x1")]),
    ];
    const rows = foldMessages(messages);
    expect(rows.map((row) => row.kind)).toEqual(["message", "message"]);
  });

  it("keeps the in-flight turn expanded while streaming", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [reasoning("r1"), tool("x1")]),
      message("m_a2", "assistant", [text("t1", "进行中")]),
    ];
    const rows = foldMessages(messages, { foldingDisabled: true });
    expect(rows.every((row) => row.kind === "message")).toBe(true);
  });

  it("still folds earlier turns while the latest one is streaming", () => {
    const messages = [
      message("m_u1", "user", [text("u1", "第一问")]),
      message("m_a1", "assistant", [tool("x1")]),
      message("m_a2", "assistant", [text("t1", "第一个结论")]),
      message("m_u2", "user", [text("u2", "第二问")]),
      message("m_a3", "assistant", [reasoning("r3"), tool("x2")]),
    ];
    const rows = foldMessages(messages, { foldingDisabled: true });
    expect(rows.map((row) => row.kind)).toEqual([
      "message",
      "folded",
      "message",
      "message",
    ]);
  });

it("folds a tool call that comes after a mid-answer narration", () => {
    // 模型常先写一句「现在改 X」，再调工具，最后才给结论：整段都算过程
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [tool("x1")]),
      message("m_a2", "assistant", [text("t0", "现在改 service.js"), tool("x2"), text("t1", "结论")]),
    ];
    const rows = foldMessages(messages);
    const folded = rows[1];
    if (folded.kind !== "folded") throw new Error("expected folded");
    expect(folded.processParts.map((part) => part.id)).toEqual(["x1", "t0", "x2"]);
    expect(folded.answerParts.map((part) => part.id)).toEqual(["t1"]);
  });

  it("reuses the same folded object so memoized rows are not re-rendered", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [tool("x1")]),
      message("m_a2", "assistant", [text("t1", "结论")]),
    ];
    const first = foldMessages(messages);
    const second = foldMessages(messages);
    expect(second[1]).toBe(first[1]);
  });
});
/* ---------------------- 中断 / 失败的回合 ---------------------- */

import { foldSummaryTone, foldTerminalLabel, turnTerminal } from "../../src/renderer/src/lib/message-fold";

describe("被中断的回合也要折叠", () => {
  it("报错终止的回合折成一块，摘要带失败语义", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [reasoning("r1"), tool("x1")]),
      {
        info: {
          id: "m_a2",
          sessionID: "ses_1",
          role: "assistant",
          time: { created: 2 },
          error: { name: "AI_APICallError", message: "429 exhausted" },
        },
        parts: [tool("x2")],
      } as any,
    ];
    const rows = foldMessages(messages);
    const folded = rows[1];
    if (folded.kind !== "folded") throw new Error("expected folded");
    expect(folded.terminal).toBe("failed");
    expect(folded.answerless).toBe(true);
    expect(folded.processParts.map((part) => part.id)).toEqual(["r1", "x1", "x2"]);
    expect(folded.answerParts).toEqual([]);
    expect(foldSummaryTone(folded.terminal)).toBe("destructive");
    expect(foldTerminalLabel(folded.terminal)).toBe("失败");
  });

  it("手动终止（finish=aborted）用 warning，且与正常回合同样折成一块", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [tool("x1")]),
      {
        info: { id: "m_a2", sessionID: "ses_1", role: "assistant", time: { created: 2 }, finish: "aborted" },
        parts: [reasoning("r2")],
      } as any,
    ];
    const rows = foldMessages(messages);
    const folded = rows[1];
    if (folded.kind !== "folded") throw new Error("expected folded");
    expect(rows).toHaveLength(2);
    expect(folded.terminal).toBe("aborted");
    expect(folded.processParts.map((part) => part.id)).toEqual(["x1", "r2"]);
    expect(foldSummaryTone(folded.terminal)).toBe("warning");
    expect(foldTerminalLabel(folded.terminal)).toBe("已中断");
  });

  it("引擎中断没有 error 标记时，靠 interruptedMessageIds 认出来", () => {
    const turn = [message("m_a1", "assistant", [reasoning("r1"), tool("x1")])];
    expect(turnTerminal(turn)).toBeNull();
    expect(turnTerminal(turn, new Set(["m_a1"]))).toBe("aborted");
    const rows = foldMessages([message("m_user", "user", [text("u1", "问题")]), ...turn], {
      interruptedMessageIds: new Set(["m_a1"]),
    });
    const folded = rows[1];
    if (folded.kind !== "folded") throw new Error("expected folded");
    expect(folded.answerless).toBe(true);
    expect(folded.processParts.map((part) => part.id)).toEqual(["r1", "x1"]);
  });

  it("正常回合（有结论、没报错）不受影响，仍是成功态", () => {
    const messages = [
      message("m_user", "user", [text("u1", "问题")]),
      message("m_a1", "assistant", [tool("x1")]),
      message("m_a2", "assistant", [text("t1", "结论")]),
    ];
    const folded = foldMessages(messages)[1];
    if (folded.kind !== "folded") throw new Error("expected folded");
    expect(folded.terminal).toBeNull();
    expect(folded.answerless).toBe(false);
    expect(foldSummaryTone(folded.terminal)).toBeNull();
  });
});
