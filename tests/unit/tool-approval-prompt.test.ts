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

/** 只允许现有设计 token：裸 px 字号和 Tailwind 原色都会让两套主题失衡 */
const FORBIDDEN_STYLE =
  /text-\[\d|(?:bg|text|border|ring|from|to|divide)-(?:emerald|amber|rose|red|blue|green|yellow|orange|purple|pink|teal|cyan|sky|indigo|violet|lime|fuchsia)-/;

describe("ToolApprovalPrompt 视觉层级", () => {
  it("高风险带风险条与徽标，影响对象单独成块且不在参数里重复", () => {
    queue.items = [
      {
        id: "approval-shell",
        tool: "shell.execute",
        args: { command: "rm -rf build", note: "清理产物" },
        risk: "high",
        origin: null,
        sessionId: "session-1",
      },
    ];
    const html = render("session-1");
    expect(html).toContain("需要你确认");
    expect(html).toContain("高风险");
    // 风险条底色 + 左侧引导条，一眼能看出这不是普通确认
    expect(html).toContain("bg-warning/10");
    expect(html).toContain("absolute inset-y-0 left-0 w-1 bg-warning");
    expect(html).toContain("影响对象 · 要执行的命令");
    expect(html).toContain("调用参数");
    expect(html.match(/rm -rf build/g)).toHaveLength(1);
    // 命令体走等宽，普通参数值仍是正文字体
    expect(/font-mono[^<]*>rm -rf build/.test(html)).toBe(true);
    expect(/font-mono[^<]*>清理产物/.test(html)).toBe(false);
  });

  it("长文本折叠可展开，写入内容按内容体单独成块", () => {
    queue.items = [
      {
        id: "approval-write",
        tool: "project_agents_write",
        args: { path: "src/a.ts", mode: "overwrite", content: "x".repeat(2500) },
        risk: "high",
        origin: null,
        sessionId: "session-1",
      },
    ];
    const html = render("session-1");
    expect(html).toContain("影响对象 · 目标文件");
    expect(html).toContain("src/a.ts");
    expect(html).toContain("写入内容全文");
    expect(html).toContain("展开全部（共 2500 字符）");
    // 路径不是内容体，不进等宽；正文才是等宽内容块
    expect(/font-mono[^<]*>src\/a\.ts/.test(html)).toBe(false);
    expect(/font-mono[^<]*>x{10}/.test(html)).toBe(true);
    expect(FORBIDDEN_STYLE.test(html)).toBe(false);
  });

  it("允许/拒绝按钮命中区域不小于 32px，三档记住范围齐全", () => {
    queue.items = [
      {
        id: "approval-buttons",
        tool: "task.resume",
        args: {},
        risk: "high",
        origin: null,
        sessionId: "session-1",
      },
    ];
    const html = render("session-1");
    expect(html).toContain("允许（仅本次）");
    expect(html).toContain("拒绝");
    expect((html.match(/min-h-8/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(html).toContain("记住范围");
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).toContain("该工具没有附加参数");
    expect(FORBIDDEN_STYLE.test(html)).toBe(false);
  });
});
