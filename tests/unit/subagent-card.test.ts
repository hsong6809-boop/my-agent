import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeSubagentCard } from "../../src/renderer/src/lib/runtime-types";
import { SubagentBranch } from "../../src/renderer/src/components/Messages";

describe("子代理卡片的命名", () => {
  it("标题统一是「委派给 <名字>」，用 agent 名", () => {
    const card = describeSubagentCard({ agent: "代码审查", status: "running" });
    expect(card.title).toBe("委派给 代码审查");
    expect(card.title).not.toContain("task");
    expect(card.tone).toBe("running");
    expect(card.statusLabel).toBe("运行中");
  });

  it("拿不到 agent 名时用描述，都没有才回退「子代理」", () => {
    expect(describeSubagentCard({ description: "补测试" }).title).toBe("委派给 补测试");
    expect(describeSubagentCard({}).title).toBe("委派给 子代理");
  });

  it("状态映射到三种语义色", () => {
    expect(describeSubagentCard({ status: "running" }).tone).toBe("running");
    expect(describeSubagentCard({ status: "completed" }).tone).toBe("success");
    expect(describeSubagentCard({ status: "error" }).tone).toBe("failed");
    expect(describeSubagentCard({ status: "pending" }).tone).toBe("idle");
  });

  it("步数与耗时从 metadata / time 里取", () => {
    const card = describeSubagentCard({
      status: "completed",
      metadata: { steps: 7 },
      time: { start: 1000, end: 3200 },
    });
    expect(card.steps).toBe(7);
    expect(card.elapsedMs).toBe(2200);
  });
});

describe("子代理分支块的形态", () => {
  const taskPart = (state: Record<string, unknown>) =>
    ({ id: "p1", type: "tool", tool: "task", state }) as any;

  it("渲染成「委派给 …」分支块，不出现 task 字样与工具卡外壳", () => {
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
    expect(html).toContain("委派给 代码审查");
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
});
