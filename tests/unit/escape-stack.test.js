import { afterEach, describe, expect, it, vi } from "vitest";

// 模块只依赖 window 上的一个 keydown 监听，用假 window 就能在纯 node 下驱动
function fakeWindow() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, handler, options) {
      listeners.push({ type, handler, options });
    },
    removeEventListener(type, handler) {
      const at = listeners.findIndex((item) => item.type === type && item.handler === handler);
      if (at >= 0) listeners.splice(at, 1);
    },
  };
}

async function load() {
  const win = fakeWindow();
  vi.stubGlobal("window", win);
  vi.resetModules();
  const mod = await import("../../src/renderer/src/lib/escape-stack");
  return { win, ...mod };
}

function press(win, init = {}) {
  const event = {
    key: "Escape",
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...init,
  };
  for (const item of [...win.listeners]) item.handler(event);
  return event;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("escape-stack 分层消费", () => {
  it("只装一个 capture 阶段的 window 监听", async () => {
    const { win, pushEscapeHandler } = await load();
    const offA = pushEscapeHandler(() => true);
    const offB = pushEscapeHandler(() => true);
    expect(win.listeners).toHaveLength(1);
    expect(win.listeners[0].type).toBe("keydown");
    expect(win.listeners[0].options).toBe(true);
    offA();
    offB();
  });

  it("后压入的处理器优先，返回 true 后不再问下层", async () => {
    const { win, pushEscapeHandler } = await load();
    const calls = [];
    const offLower = pushEscapeHandler(() => {
      calls.push("lower");
      return true;
    });
    const offUpper = pushEscapeHandler(() => {
      calls.push("upper");
      return true;
    });

    const event = press(win);
    expect(calls).toEqual(["upper"]);
    expect(event.defaultPrevented).toBe(true);
    offUpper();
    offLower();
  });

  it("上层放行时继续往下问，直到有一层消费", async () => {
    const { win, pushEscapeHandler } = await load();
    const calls = [];
    const offLower = pushEscapeHandler(() => {
      calls.push("lower");
      return true;
    });
    const offUpper = pushEscapeHandler(() => {
      calls.push("upper");
      return false;
    });

    press(win);
    expect(calls).toEqual(["upper", "lower"]);
    offUpper();
    offLower();
  });

  it("空栈时 fallback 才触发", async () => {
    const { win, setEscapeFallback } = await load();
    let aborted = 0;
    setEscapeFallback(() => {
      aborted += 1;
    });

    press(win);
    expect(aborted).toBe(1);
  });

  it("全部未消费时 fallback 触发，堆栈不为空也一样", async () => {
    const { win, pushEscapeHandler, setEscapeFallback } = await load();
    let aborted = 0;
    setEscapeFallback(() => {
      aborted += 1;
    });
    const off = pushEscapeHandler(() => false);

    press(win);
    expect(aborted).toBe(1);
    off();
  });

  it("有人消费时 fallback 不触发（关面板不会连带中断任务）", async () => {
    const { win, pushEscapeHandler, setEscapeFallback } = await load();
    let aborted = 0;
    setEscapeFallback(() => {
      aborted += 1;
    });
    const off = pushEscapeHandler(() => true);

    press(win);
    expect(aborted).toBe(0);
    off();
    press(win);
    expect(aborted).toBe(1);
  });

  it("释放函数幂等，重复调用不报错也不会误删别的处理器", async () => {
    const { win, pushEscapeHandler } = await load();
    const calls = [];
    const offLower = pushEscapeHandler(() => {
      calls.push("lower");
      return true;
    });
    const offUpper = pushEscapeHandler(() => {
      calls.push("upper");
      return true;
    });

    offUpper();
    expect(() => offUpper()).not.toThrow();
    press(win);
    expect(calls).toEqual(["lower"]);
    offLower();
    offLower();
    press(win);
    expect(calls).toEqual(["lower"]);
  });

  it("叠层按打开顺序恢复：上层释放后下层重新生效", async () => {
    const { win, pushEscapeHandler } = await load();
    const calls = [];
    const offA = pushEscapeHandler(() => {
      calls.push("A");
      return true;
    });
    const offB = pushEscapeHandler(() => {
      calls.push("B");
      return true;
    });

    press(win);
    offB();
    press(win);
    expect(calls).toEqual(["B", "A"]);
    offA();
  });

  it("非 Esc 键与输入法组字中的 Esc 都不参与消费", async () => {
    const { win, pushEscapeHandler, setEscapeFallback } = await load();
    const calls = [];
    pushEscapeHandler(() => {
      calls.push("handler");
      return true;
    });
    setEscapeFallback(() => calls.push("fallback"));

    press(win, { key: "Enter" });
    press(win, { isComposing: true });
    expect(calls).toEqual([]);
    press(win, { key: "Esc" });
    expect(calls).toEqual(["handler"]);
  });
});
