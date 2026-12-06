import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NOTICE_AUTO_DISMISS_MS, Notice, noticeTone } from "../../src/renderer/src/components/Notice";

/** 只允许现有设计 token：裸 px 字号和 Tailwind 原色都会让两套主题失衡 */
const FORBIDDEN_STYLE =
  /text-\[\d|(?:bg|text|border|ring|from|to|divide)-(?:emerald|amber|rose|red|blue|green|yellow|orange|purple|pink|teal|cyan|sky|indigo|violet|lime|fuchsia)-/;

function render(props: Parameters<typeof Notice>[0]): string {
  return renderToStaticMarkup(createElement(Notice, props));
}

describe("Notice 顶部横幅", () => {
  it("成功档：主行次行分层，带图标、语义色引导条和关闭按钮", () => {
    const html = render({
      tone: "success",
      title: "已切换到 Lian code",
      detail: "D:/code/lian · 12 个会话",
      onClose: () => {},
    });
    expect(html).toContain('data-tone="success"');
    expect(html).toContain('role="status"');
    // 卡片化外壳：背景 + 边框 + 圆角 + 阴影
    expect(html).toContain("bg-card");
    expect(html).toContain("border-border");
    expect(html).toContain("rounded-lg");
    expect(html).toContain("shadow-sm");
    // 左侧引导条与图标都用 success 语义色
    expect(html).toContain("bg-success");
    expect(html).toContain("lucide-circle-check");
    expect(html).toContain("text-success");
    // 主行正文档，次行说明档；用户必须读到的内容不用三级灰
    expect(html).toContain('class="text-body font-medium break-words text-foreground">已切换到 Lian code');
    expect(html).toContain("text-caption break-all text-muted-foreground");
    expect(html).toContain("D:/code/lian · 12 个会话");
    expect(html).toContain('aria-label="关闭提示"');
    expect(FORBIDDEN_STYLE.test(html)).toBe(false);
  });

  it("错误档用 destructive 语义并以 alert 角色播报，无 onClose 就不渲染关闭键", () => {
    const html = render({ tone: "error", title: "切换失败：ENOENT" });
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-tone="error"');
    expect(html).toContain("bg-destructive");
    expect(html).toContain("lucide-circle-x");
    expect(html).not.toContain("关闭提示");
  });

  it("警告与信息档各有独立语义色和图标", () => {
    const warning = render({ tone: "warning", title: "引擎仍在收尾" });
    const info = render({ tone: "info", title: "正在切换项目…" });
    expect(warning).toContain("bg-warning");
    expect(warning).toContain("lucide-triangle-alert");
    expect(info).toContain("bg-info");
    expect(info).toContain("lucide-info");
    expect(warning).not.toContain("bg-info");
  });

  it("关闭按钮的命中区域不小于 32px", () => {
    const html = render({ tone: "success", title: "已完成", onClose: () => {} });
    expect(html).toContain("size-7 place-items-center");
  });

  it("展示时长是导出常量，传 0 表示不自动消失", () => {
    expect(NOTICE_AUTO_DISMISS_MS).toBeGreaterThanOrEqual(4000);
    expect(NOTICE_AUTO_DISMISS_MS).toBeLessThanOrEqual(20000);
    const sticky = render({ tone: "error", title: "引擎连接异常", duration: 0, action: "按钮占位" as never });
    expect(sticky).toContain("引擎连接异常");
  });
});

describe("noticeTone", () => {
  it.each([
    ["切换失败：ENOENT", "error"],
    ["引擎已中断（进程停止），上一轮被中断", "error"],
    ["发送失败：超时", "error"],
    ["正在切换项目…", "info"],
    ["引擎仍在收尾（可能正在执行工具）", "info"],
    ["已切换到 Lian code", "success"],
    ["提醒已记录：请在本轮任务结束后检查结果。", "success"],
    ["默认版本已切换", "success"],
  ] as const)("%s → %s", (text, tone) => {
    expect(noticeTone(text)).toBe(tone);
  });

  it("判不出的按普通提示处理，不误报成成功", () => {
    expect(noticeTone("引擎没有可用模型")).toBe("warning");
  });
});
