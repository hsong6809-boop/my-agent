import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolApprovalPrompt } from "../../src/renderer/src/components/ToolApprovalPrompt";
import type { ApprovalRequest } from "../../src/renderer/src/store/approval";

const queue = vi.hoisted(() => ({ items: [] as ApprovalRequest[] }));

vi.mock("../../src/renderer/src/store/approval", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/src/store/approval")>();
  return {
    ...actual,
    useApproval: (selector: (state: { queue: ApprovalRequest[] }) => unknown) => selector({ queue: queue.items }),
  };
});

describe("ToolApprovalPrompt 精确授权展示", () => {
  it("展示 callId 和参数范围且非浏览器请求不能记住", () => {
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
      },
      {
        id: "approval-other",
        tool: "task.resume",
        args: { token: "top-secret" },
        risk: "high",
        origin: null,
        browser: false,
      },
    ];
    const html = renderToStaticMarkup(createElement(ToolApprovalPrompt));
    expect(html).toContain("调用 ID：call-1");
    expect(html).toContain("参数完全匹配");
    expect(html).toContain("记住此工具与参数范围");
    expect(html).toContain("授权范围：仅本次调用，不记住站点");
    expect(html).toContain("disabled");
    expect(html).toContain("[已脱敏]");
    expect(html).not.toContain("top-secret");
  });
});
