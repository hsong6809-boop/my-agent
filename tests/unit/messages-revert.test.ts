import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MessageList,
  rollbackSummaries,
} from "../../src/renderer/src/components/Messages";

const userMessage = (id: string, text = "问一句") =>
  ({
    info: { id, role: "user", time: { created: 1 } },
    parts: [{ id: `${id}-text`, type: "text", text }],
  }) as any;

const assistantMessage = (id: string, parts: any[] = []) =>
  ({
    info: { id, role: "assistant", time: { created: 1 } },
    parts: parts.length ? parts : [{ id: `${id}-text`, type: "text", text: "答一句" }],
  }) as any;

const patch = (id: string, files: string[]) =>
  ({ id, type: "patch", hash: `h-${id}`, files }) as any;

describe("rollbackSummaries「撤销到此处」的后果", () => {
  it("从这条算起（含）到末尾计入回滚条数", () => {
    const messages = [
      userMessage("u1"),
      assistantMessage("a1"),
      userMessage("u2"),
      assistantMessage("a2"),
    ];
    const summaries = rollbackSummaries(messages);
    expect(summaries.get("u1")?.messages).toBe(4);
    expect(summaries.get("a1")?.messages).toBe(3);
    expect(summaries.get("a2")?.messages).toBe(1);
  });

  it("只统计会被一起回滚的那些消息里的改动文件，并去重", () => {
    const messages = [
      userMessage("u1"),
      assistantMessage("a1", [patch("p1", ["src/a.ts", "src/b.ts"])]),
      userMessage("u2"),
      assistantMessage("a2", [
        patch("p2", ["src/b.ts", "src/c.ts"]),
        // 非 patch 的 part 不计入文件数
        { id: "tool1", type: "tool", tool: "read", state: { status: "completed" } },
      ]),
    ];
    const summaries = rollbackSummaries(messages);
    expect(summaries.get("u1")).toEqual({ messages: 4, files: 3 });
    expect(summaries.get("u2")).toEqual({ messages: 2, files: 2 });
    expect(summaries.get("a2")).toEqual({ messages: 1, files: 2 });
  });

  it("没有改动快照时文件数为 0（文案据此改成「不涉及文件改动」）", () => {
    const summaries = rollbackSummaries([userMessage("u1"), assistantMessage("a1")]);
    expect(summaries.get("a1")).toEqual({ messages: 1, files: 0 });
  });

  it("空列表不产出任何条目", () => {
    expect(rollbackSummaries([]).size).toBe(0);
  });
});

describe("消息区的无障碍与撤销入口", () => {
  it("消息容器是 role=log + polite 的 live region", () => {
    const html = renderToStaticMarkup(
      createElement(MessageList, { messages: [], busy: false }),
    );
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
  });
});
