/* global describe, it, expect, vi, beforeEach, afterEach */
const { EventStream } = require("../../src/main/events");

function sseResponse(chunks) {
  let index = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = Buffer.from(chunks[index], "utf8");
            index += 1;
            return { done: false, value };
          },
          releaseLock() {},
        };
      },
    },
  };
}

function createLogger(warnings) {
  return {
    child() {
      return this;
    },
    debug() {},
    info() {},
    warn(message, meta) {
      warnings.push({ message, meta });
    },
    error() {},
  };
}

/** 第二次 fetch 永不返回，避免用例跑完后无限重连 */
function makeStream({ chunks, maxEventBytes, onEvent, warnings }) {
  let calls = 0;
  return new EventStream({
    getBaseUrl: () => "http://127.0.0.1:1",
    fetchImpl: async () => {
      calls += 1;
      if (calls > 1) return new Promise(() => {});
      return sseResponse(chunks);
    },
    sleepImpl: async () => {},
    logger: createLogger(warnings),
    maxEventBytes,
    onEvent,
    reconnectDelayMs: 1,
  });
}

describe("EventStream oversized event handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("单条事件超上限时丢弃该段，后续事件仍能送达", async () => {
    const received = [];
    const warnings = [];
    // 前半段没有事件边界，模拟一条超大的 apply_patch 事件正在累积
    const oversizedHead = `data: {"type":"message.part.updated","pad":"${"x".repeat(4096)}`;
    const tail = '\ndata: {"type":"message.updated","ok":true}\n\n';
    const stream = makeStream({
      chunks: [oversizedHead, tail],
      maxEventBytes: 2048,
      onEvent: (payload) => {
        received.push(payload);
      },
      warnings,
    });

    stream.start();
    await vi.advanceTimersByTimeAsync(30);

    expect(warnings.some((item) => item.meta?.event === "sse.event_too_large")).toBe(true);
    expect(received.some((item) => item?.ok === true)).toBe(true);
    stream.stop();
  });

  it("丢弃后只上报一次降级信号，供上层重拉快照", async () => {
    const received = [];
    const warnings = [];
    const head = `data: {"pad":"${"y".repeat(4096)}`;
    const stream = makeStream({
      chunks: [head, '\ndata: {"type":"a"}\n\n', `\ndata: {"pad":"${"z".repeat(4096)}`, '\ndata: {"type":"b"}\n\n'],
      maxEventBytes: 2048,
      onEvent: (payload) => {
        received.push(payload.type ?? payload.ok);
      },
      warnings,
    });

    stream.start();
    await vi.advanceTimersByTimeAsync(40);

    const degraded = received.filter((type) => type === "engine.degraded");
    expect(degraded).toHaveLength(1);
    expect(received).toContain("a");
    expect(received).toContain("b");
    stream.stop();
  });

  it("半截 JSON 尾段不会污染后续正常事件", async () => {
    const received = [];
    const warnings = [];
    const head = `data: {"pad":"${"w".repeat(4096)}`;
    const stream = makeStream({
      chunks: [head, '\n{"partial":true}\n\n', 'data: {"type":"good"}\n\n'],
      maxEventBytes: 2048,
      onEvent: (payload) => {
        received.push(payload.type);
      },
      warnings,
    });

    stream.start();
    await vi.advanceTimersByTimeAsync(30);

    expect(received).toContain("good");
    stream.stop();
  });

  it("同一读取块中的完整超限事件也会丢弃并触发降级", async () => {
    const received = [];
    const warnings = [];
    const stream = makeStream({
      chunks: [`data: {"pad":"${"x".repeat(4096)}"}\n\ndata: {"type":"good"}\n\n`],
      maxEventBytes: 2048,
      onEvent: (payload) => received.push(payload),
      warnings,
    });

    stream.start();
    await vi.advanceTimersByTimeAsync(20);

    expect(warnings.some((item) => item.meta?.event === "sse.event_too_large")).toBe(true);
    expect(received.filter((item) => item.type === "engine.degraded")).toHaveLength(1);
    expect(received.map((item) => item.type)).toContain("good");
    stream.stop();
  });

  it("正常大小的事件全部送达且不触发丢弃", async () => {
    const received = [];
    const warnings = [];
    const chunks = [
      'data: {"type":"a"}\n\n',
      'data: {"type":"b"}\n\n',
      'data: {"type":"c"}\n\n',
    ];
    const stream = makeStream({
      chunks,
      maxEventBytes: 8 * 1024 * 1024,
      onEvent: (payload) => {
        received.push(payload.type);
      },
      warnings,
    });

    stream.start();
    await vi.advanceTimersByTimeAsync(20);

    expect(received).toEqual(["a", "b", "c"]);
    expect(warnings.some((item) => item.meta?.event === "sse.event_too_large")).toBe(false);
    stream.stop();
  });
});
