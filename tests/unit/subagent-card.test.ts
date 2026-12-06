import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeSubagentCard } from "../../src/renderer/src/lib/runtime-types";
import { SubagentBranch } from "../../src/renderer/src/components/Messages";

describe("子代理卡片的命名", () => {
  it("标题是「委派子代理 · <名字>」，用 agent 名", () => {
    const card = describeSubagentCard({ agent: "代码审查", status: "running" });
    expect(card.title).toBe("委派子代理 · 代码审查");
    expect(card.title).not.toContain("task");
    expect(card.tone).toBe("running");
    expect(card.statusLabel).toBe("运行中");
  });

  it("拿不到 agent 名时用描述，都没有就只写「委派子代理」", () => {
    expect(describeSubagentCard({ description: "补测试" }).title).toBe("委派子代理 · 补测试");
    expect(describeSubagentCard({}).title).toBe("委派子代理");
  });

  it("状态映射到三种语义色", () => {
    expect(describeSubagentCard({ status: "running" }).tone).toBe("running");
    expect(describeSubagentCard({ status: "completed" }).tone).toBe("success");
    expect(describeSubagentCard({ status: "error" }).tone).toBe("failed");
    expect(describeSubagentCard({ status: "pending" }).tone).toBe("idle");
  });

  it("步数与终态耗时从 metadata / time 里取", () => {
    const card = describeSubagentCard({
      status: "completed",
      metadata: { steps: 7 },
      time: { start: 1000, end: 3200 },
    });
    expect(card.steps).toBe(7);
    expect(card.ended).toBe(true);
    expect(card.endedAt).toBe(3200);
    expect(card.elapsedMs).toBe(2200);
  });
});

describe("被中断的委派", () => {
  it("徽标读作「已结束」，不再显示运行中", () => {
    const card = describeSubagentCard({
      status: "running",
      agent: "代码审查",
      interrupted: true,
      time: { start: 1000 },
    });
    expect(card.statusLabel).toBe("已结束");
    expect(card.tone).not.toBe("running");
    expect(card.ended).toBe(true);
    // 没有终态时间就不编数字，宁可不显示
    expect(card.elapsedMs).toBeUndefined();
  });

  it("中断但拿到了终态时间时，耗时定为终态时间 - 开始时间", () => {
    const card = describeSubagentCard({
      status: "error",
      interrupted: true,
      time: { start: 1000, end: 5200 },
    });
    expect(card.statusLabel).toBe("已结束");
    expect(card.elapsedMs).toBe(4200);
  });
});

describe("子代理分支块的形态", () => {
  const taskPart = (state: Record<string, unknown>) =>
    ({ id: "p1", type: "tool", tool: "task", state }) as any;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("渲染成「委派子代理 · …」分支块，不出现 task 字样与工具卡外壳", () => {
    const html = renderToStaticMarkup(
      createElement(SubagentBranch, {
        part: taskPart({
          status: "running",
          input: { subagent_type: "代码审查", description: "看看这份补丁" },
          metadata: { steps: 3 },
          time: { start: Date.now() },
        }),
      }),
    );
    expect(html).toContain("委派子代理 · 代码审查");
    expect(html).not.toContain("task");
    expect(html).toContain("运行中");
    expect(html).toContain("3 步");
    expect(html).toContain("text-brand");
  });

  it("失败态用 destructive", () => {
    const html = renderToStaticMarkup(
      createElement(SubagentBranch, {
        part: taskPart({
          status: "error",
          input: { subagent_type: "代码审查" },
          error: "子代理超时",
        }),
      }),
    );
    expect(html).toContain("失败");
    expect(html).toContain("text-destructive");
  });

  it("运行中的耗时跟着时间走（对照项）", () => {
    vi.useFakeTimers();
    const part = taskPart({ status: "running", input: { subagent_type: "代码审查" }, time: { start: 1000 } });
    vi.setSystemTime(11_000);
    const first = renderToStaticMarkup(createElement(SubagentBranch, { part }));
    vi.setSystemTime(41_000);
    const second = renderToStaticMarkup(createElement(SubagentBranch, { part }));
    expect(first).toContain("10s");
    expect(second).toContain("40s");
    expect(second).not.toBe(first);
  });

  it("终态耗时是定值：同一对象隔一段时间再渲染，输出完全一致", () => {
    vi.useFakeTimers();
    const part = taskPart({
      status: "completed",
      input: { subagent_type: "代码审查" },
      time: { start: 1000, end: 4200 },
    });
    vi.setSystemTime(20_000);
    const first = renderToStaticMarkup(createElement(SubagentBranch, { part }));
    vi.setSystemTime(90_000);
    const second = renderToStaticMarkup(createElement(SubagentBranch, { part }));
    expect(second).toBe(first);
    expect(first).toContain("3s");
  });

  it("被中断的委派：徽标「已结束」，耗时冻结不再跳", () => {
    vi.useFakeTimers();
    const part = taskPart({ status: "running", input: { subagent_type: "代码审查" }, time: { start: 1000 } });
    vi.setSystemTime(20_000);
    const first = renderToStaticMarkup(createElement(SubagentBranch, { part, interrupted: true }));
    vi.setSystemTime(90_000);
    const second = renderToStaticMarkup(createElement(SubagentBranch, { part, interrupted: true }));
    expect(second).toBe(first);
    expect(first).toContain("已结束");
    expect(first).not.toContain("运行中");
    // 没有终态时间：不显示耗时，也就没有任何会跳的数字
    expect(first).not.toContain("19s");
    expect(first).not.toContain("89s");
  });
});
