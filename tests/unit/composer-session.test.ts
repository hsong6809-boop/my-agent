import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../../src/renderer/src/components/Composer";
import {
  NO_SESSION_KEY,
  draftKeyOf,
  dropQueue,
  enqueueTurn,
  queueCountLabel,
  queuedTurns,
  readDraft,
  takeQueuedTurn,
  writeDraft,
  type DraftMap,
  type QueueMap,
} from "../../src/renderer/src/components/Composer";

const attachment = { name: "a.png", mime: "image/png", url: "data:image/png;base64,AA", size: 12 };

describe("Composer 渲染", () => {
  it("首帧能正常渲染出输入框与发送按钮", () => {
    const html = renderToStaticMarkup(createElement(Composer));
    expect(html).toContain("输入消息");
    expect(html).toContain("发送");
    expect(html).not.toContain("加入队列");
  });
});

describe("Composer 草稿按会话隔离", () => {
  it("没有会话时的输入落独立的一格，不和任何会话混", () => {
    expect(draftKeyOf("session-1")).toBe("session-1");
    expect(draftKeyOf(null)).toBe(NO_SESSION_KEY);
    expect(draftKeyOf(undefined)).toBe(NO_SESSION_KEY);
  });

  it("A 会话的正文与附件不会被带进 B 会话", () => {
    let drafts: DraftMap = {};
    drafts = writeDraft(drafts, draftKeyOf("session-a"), { text: "给 A 的草稿" });
    drafts = writeDraft(drafts, draftKeyOf("session-a"), {
      attachments: [attachment],
    });

    // 切到 B：B 是空白草稿
    expect(readDraft(drafts, draftKeyOf("session-b"))).toEqual({ text: "", attachments: [] });
    drafts = writeDraft(drafts, draftKeyOf("session-b"), { text: "给 B 的草稿" });

    // 切回 A：正文与附件都还在
    expect(readDraft(drafts, draftKeyOf("session-a")).text).toBe("给 A 的草稿");
    expect(readDraft(drafts, draftKeyOf("session-a")).attachments).toEqual([attachment]);
    expect(readDraft(drafts, draftKeyOf("session-b")).text).toBe("给 B 的草稿");
  });

  it("清空只清当前会话那一格", () => {
    let drafts: DraftMap = {};
    drafts = writeDraft(drafts, "session-a", { text: "a" });
    drafts = writeDraft(drafts, "session-b", { text: "b" });
    drafts = writeDraft(drafts, "session-a", { text: "", attachments: [] });
    expect(readDraft(drafts, "session-a").text).toBe("");
    expect(readDraft(drafts, "session-b").text).toBe("b");
  });

  it("没变化时返回原引用，避免无意义的整树重渲染", () => {
    const drafts: DraftMap = { "session-a": { text: "a", attachments: [] } };
    expect(writeDraft(drafts, "session-a", { text: "a" })).toBe(drafts);
  });
});

describe("Composer 运行中排队", () => {
  it("队列按会话存，本轮结束先发一条，其余等下一次空闲", () => {
    let queues: QueueMap = {};
    queues = enqueueTurn(queues, "session-a", { text: "第一条", attachments: [] });
    queues = enqueueTurn(queues, "session-a", { text: "第二条", attachments: [attachment] });
    queues = enqueueTurn(queues, "session-b", { text: "别的会话", attachments: [] });

    expect(queuedTurns(queues, "session-a").map((turn) => turn.text)).toEqual(["第一条", "第二条"]);

    const first = takeQueuedTurn(queues, "session-a");
    expect(first.turn?.text).toBe("第一条");
    expect(queuedTurns(first.queues, "session-a").map((turn) => turn.text)).toEqual(["第二条"]);
    // B 的队列不受影响
    expect(queuedTurns(first.queues, "session-b").map((turn) => turn.text)).toEqual(["别的会话"]);

    const second = takeQueuedTurn(first.queues, "session-a");
    expect(second.turn?.attachments).toEqual([attachment]);
    expect(queuedTurns(second.queues, "session-a")).toEqual([]);

    const empty = takeQueuedTurn(second.queues, "session-a");
    expect(empty.turn).toBeNull();
    expect(empty.queues).toBe(second.queues);
  });

  it("取消队列只清当前会话", () => {
    let queues: QueueMap = {};
    queues = enqueueTurn(queues, "session-a", { text: "a", attachments: [] });
    queues = enqueueTurn(queues, "session-b", { text: "b", attachments: [] });
    const after = dropQueue(queues, "session-a");
    expect(queuedTurns(after, "session-a")).toEqual([]);
    expect(queuedTurns(after, "session-b").map((turn) => turn.text)).toEqual(["b"]);
  });

  it("按钮文案带上点下去之后的排队条数", () => {
    expect(queueCountLabel(0, false)).toBe("加入队列（0）");
    expect(queueCountLabel(0, true)).toBe("加入队列（1）");
    expect(queueCountLabel(2, true)).toBe("加入队列（3）");
  });
});
