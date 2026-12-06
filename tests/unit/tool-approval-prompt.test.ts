import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalPromptView } from "../../src/renderer/src/components/ToolApprovalPrompt";
import type { ApprovalRequest } from "../../src/renderer/src/store/approval";

const queue = vi.hoisted(() => ({ items: [] as ApprovalRequest[] }));

vi.mock("../../src/renderer/src/store/approval", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/src/store/approval")>();
  return {
    ...actual,
    useApproval: (selector: (state: { queue: ApprovalRequest[] }) => unknown) => selector({ queue: queue.items }),
  };
});

const SESSIONS = [
  { id: "session-1", title: "会话 A" },
  { id: "session-2", title: "会话 B" },
];

function render(currentSessionId: string | null) {
  return renderToStaticMarkup(
    createElement(ApprovalPromptView, {
      queue: queue.items,
      currentSessionId,
      sessions: SESSIONS,
    }),
  );
}

describe("ToolApprovalPrompt 精确授权展示", () => {
  it("首行显示会话标题，参数脱敏，记住范围只有一组单选", () => {
    const args = { ref: "e1" };
    queue.items = [
      {
        id: "approval-browser",
        tool: "browser_click",
        args,
        risk: "high",
        origin: "https://example.com",
        callId: "call-1",
        parameterScope: { mode: "exact", args },
        browser: true,
        sessionId: "session-1",
      },
      {
        id: "approval-other",
        tool: "task.resume",
        args: { token: "top-secret" },
        risk: "high",
        origin: null,
        browser: false,
        sessionId: "session-1",
      },
    ];
    const html = render("session-1");
    expect(html).toContain("会话「会话 A」");
    expect(html).toContain("调用 ID：call-1");
    expect(html).toContain("仅本次");
    expect(html).toContain("本会话同参数");
    expect(html).toContain("本工具本会话");
    expect(html).toContain("参数完全一致");
    expect(html).toContain("不提供按工具整体放行");
    expect(html).toContain("disabled");
    expect(html).toContain("[已脱敏]");
    expect(html).not.toContain("top-secret");
    // 旧的两个规则相反的记住入口已合并
    expect(html).not.toContain("记住此工具与参数范围");
    expect(html).not.toContain("本次会话允许该工具");
  });

  it("非当前会话的审批折叠成一条，展开内容里仍带会话标题", () => {
    queue.items = [
      {
        id: "approval-elsewhere",
        tool: "shell.execute",
        args: { command: "ls" },
        risk: "high",
        origin: null,
        sessionId: "session-2",
      },
    ];
    const html = render("session-1");
    expect(html).toContain("其他会话 1 条待审批");
    expect(html).toContain("会话「会话 B」");
    expect(html).toContain("shell.execute");
  });

  it("当前会话的审批直接展开，不出现折叠条", () => {
    queue.items = [
      {
        id: "approval-mine",
        tool: "shell.execute",
        args: { command: "ls" },
        risk: "high",
        origin: null,
        sessionId: "session-1",
      },
    ];
    const html = render("session-1");
    expect(html).toContain("需要你确认");
    expect(html).not.toContain("其他会话");
  });
});
