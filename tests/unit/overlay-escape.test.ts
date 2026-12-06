import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "../..");

function source(relative: string): string {
  return readFileSync(path.join(root, "src/renderer/src/components", relative), "utf8");
}

/**
 * S2.0.5：Esc 只有一个通道。这几个浮层以前要么自己挂 window keydown，
 * 要么根本没接 Esc（按下去会落到「中断任务」）。这里钉住它们必须走 escape-stack。
 */
const OVERLAYS = ["MobilePairDialog.tsx", "EngineStatus.tsx", "ProjectSwitcher.tsx"];

describe("浮层 Esc 全覆盖", () => {
  it.each(OVERLAYS)("%s 经 escape-stack 注册 Esc 且会释放", (file) => {
    const code = source(file);
    expect(code).toContain("pushEscapeHandler(");
    // 必须释放：否则浮层关掉后处理器留在栈里继续吞 Esc
    expect(code).toMatch(/release\(\)|return pushEscapeHandler\(/);
  });

  it.each(OVERLAYS)("%s 不再自己挂 window keydown", (file) => {
    const code = source(file);
    expect(code).not.toMatch(/addEventListener\(\s*["']keydown["']/);
  });

  it("关闭后把焦点还给触发元素", () => {
    for (const file of OVERLAYS) {
      expect(source(file)).toContain(".focus()");
    }
  });
});

describe("内联编辑接管 Esc", () => {
  it("Messages.tsx 的编辑态与回滚确认条都注册了 Esc", () => {
    const code = source("Messages.tsx");
    const registrations = code.match(/pushEscapeHandler\(/g) ?? [];
    // 编辑取消 + 回滚确认条收起
    expect(registrations.length).toBeGreaterThanOrEqual(2);
    // Ctrl/Cmd+Enter 提交走输入框自身的 keydown，不与 Esc 通道冲突
    expect(code).toContain("event.metaKey || event.ctrlKey");
  });

  it("打开编辑后自动聚焦", () => {
    const code = source("Messages.tsx");
    expect(code).toMatch(/editRef\.current/);
    expect(code).toContain("el.focus()");
  });
});
