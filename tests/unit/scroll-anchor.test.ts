import { describe, expect, it } from "vitest";
import {
  anchorShowsJump,
  anchorWritesOffset,
  resolveAfterSend,
  resolveInitialAnchor,
} from "../../src/renderer/src/lib/scroll-anchor";

describe("resolveInitialAnchor", () => {
  it("a) 进入会话且数据就绪：目标为末条并吸底", () => {
    const decision = resolveInitialAnchor({
      sessionKey: "ses_a",
      ready: true,
      rowCount: 7,
      anchoredForKey: null,
    });
    expect(decision).toEqual({ kind: "end", index: 6, pinned: true });
  });

  it("a) 从别的会话切过来：重新定位到新会话末条", () => {
    const decision = resolveInitialAnchor({
      sessionKey: "ses_b",
      ready: true,
      rowCount: 3,
      anchoredForKey: "ses_a",
    });
    expect(decision.kind).toBe("end");
    expect(decision).toMatchObject({ index: 2, pinned: true });
  });

  it("b) 数据未就绪：不产生定位请求（哪怕上一会话留下过下标）", () => {
    expect(
      resolveInitialAnchor({ sessionKey: null, ready: false, rowCount: 0, anchoredForKey: "ses_a" }),
    ).toEqual({ kind: "none" });
    expect(
      resolveInitialAnchor({ sessionKey: null, ready: false, rowCount: 12, anchoredForKey: "ses_a" }),
    ).toEqual({ kind: "none" });
    expect(
      resolveInitialAnchor({ sessionKey: "ses_b", ready: false, rowCount: 12, anchoredForKey: "ses_a" }),
    ).toEqual({ kind: "none" });
  });

  it("同一会话只定位一次，不会每帧都往底部拽", () => {
    expect(
      resolveInitialAnchor({
        sessionKey: "ses_a",
        ready: true,
        rowCount: 7,
        anchoredForKey: "ses_a",
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("resolveAfterSend", () => {
  const base = {
    sessionKey: "ses_a",
    previousSessionKey: "ses_a",
    lastUserId: "u2",
    previousUserId: "u1",
    rowCount: 9,
    pinned: false,
  };

  it("c) 发送后：目标为末条且 pinned=true（上翻读历史也要吸底）", () => {
    const decision = resolveAfterSend(base);
    expect(decision).toEqual({ kind: "end", index: 8, pinned: true });
    expect(anchorWritesOffset(decision)).toBe(true);
  });

  it("c) 新会话里的第一条消息也算自己发的", () => {
    expect(
      resolveAfterSend({ ...base, previousUserId: null, rowCount: 1, pinned: false }),
    ).toEqual({ kind: "end", index: 0, pinned: true });
  });

  it("d) 用户上翻历史时新消息到达：不改位置", () => {
    const decision = resolveAfterSend({
      ...base,
      lastUserId: "u1",
      previousUserId: "u1",
      pinned: false,
    });
    expect(decision).toEqual({ kind: "keep", pinned: false });
    expect(anchorWritesOffset(decision)).toBe(false);
    expect(anchorShowsJump(decision)).toBe(true);
  });

  it("d) 已吸底时新内容到达：跟随，不打扰", () => {
    const decision = resolveAfterSend({
      ...base,
      lastUserId: "u1",
      previousUserId: "u1",
      pinned: true,
    });
    expect(decision).toEqual({ kind: "follow", pinned: true });
    expect(anchorWritesOffset(decision)).toBe(true);
    expect(anchorShowsJump(decision)).toBe(false);
  });

  it("换会话不是「又发了一条」：让位给 resolveInitialAnchor", () => {
    expect(
      resolveAfterSend({
        sessionKey: "ses_b",
        previousSessionKey: "ses_a",
        lastUserId: "u9",
        previousUserId: "u1",
        rowCount: 5,
        pinned: false,
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveAfterSend({
        sessionKey: "ses_a",
        previousSessionKey: null,
        lastUserId: "u1",
        previousUserId: null,
        rowCount: 5,
        pinned: true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("没有消息时什么都不做", () => {
    expect(
      resolveAfterSend({ ...base, sessionKey: null, rowCount: 0, lastUserId: null }),
    ).toEqual({ kind: "none" });
  });
});
