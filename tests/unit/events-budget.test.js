/* global describe, it, expect, vi, beforeEach, afterEach */
const { EventStream } = require("../../src/main/events");
const { EVENT_MAX_BUFFER_BYTES } = require("../../src/shared/constants");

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

/** 每条事件一个 SSE 段；payload 里塞 pad 控制字节数 */
function eventChunk(type, padBytes) {
  return `data: ${JSON.stringify({ type, properties: { pad: "x".repeat(padBytes) } })}\n\n`;
}

function makeStream({ chunks, maxBufferBytes, bufferSize, onEvent, warnings = [] }) {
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
    bufferSize,
    maxBufferBytes,
    onEvent,
    reconnectDelayMs: 1,
  });
}

describe("EventStream 字节预算", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("已投递事件先被淘汰，正常情况不触发降级", async () => {
    const delivered = [];
    const warnings = [];
    const chunks = [
      eventChunk("message.updated", 60),
      eventChunk("message.updated", 60),
      eventChunk("message.updated", 60),
      eventChunk("message.updated", 60),
    ];
    const stream = makeStream({
      chunks,
      maxBufferBytes: 300,
      bufferSize: 1000,
      warnings,
      onEvent: (data) => {
        delivered.push(data.type);
      },
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(20);

    expect(delivered).toHaveLength(4);
    expect(stream.bufferBytes).toBeLessThanOrEqual(300);
    expect(stream.buffer.length).toBeLessThan(4);
    // 全部投递成功，没有触发 engine.degraded
    expect(delivered.includes("engine.degraded")).toBe(false);
    expect(warnings.some((item) => item.meta?.event === "sse.buffer_overflow")).toBe(false);
    expect(stream.closed).toBe(false);
    stream.stop();
  });

  it("超预算淘汰未投递事件时广播一次 engine.degraded 并带上丢弃条数", async () => {
    const delivered = [];
    const warnings = [];
    const chunks = [
      eventChunk("message.updated", 80),
      eventChunk("session.idle", 60),
      eventChunk("message.updated", 80),
      eventChunk("message.updated", 80),
      eventChunk("message.updated", 80),
    ];
    const stream = makeStream({
      chunks,
      maxBufferBytes: 320,
      bufferSize: 1000,
      warnings,
      // 渲染层卡住：全部投递失败 → 缓冲里的都是未投递事件
      onEvent: (data) => {
        delivered.push(data.type);
        return false;
      },
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(20);

    const degraded = delivered.filter((type) => type === "engine.degraded");
    expect(degraded.length).toBeGreaterThanOrEqual(1);
    expect(stream.bufferBytes).toBeLessThanOrEqual(320);
    // 绝不丢 session.idle
    expect(stream.buffer.some((entry) => entry.data?.type === "session.idle")).toBe(true);
    expect(stream.closed).toBe(false);
    stream.stop();
  });

  it("engine.degraded 携带丢弃条数并标记 buffer-overflow 原因", async () => {
    const events = [];
    const chunks = [
      eventChunk("message.updated", 80),
      eventChunk("message.updated", 80),
      eventChunk("message.updated", 80),
      eventChunk("message.updated", 80),
    ];
    const stream = makeStream({
      chunks,
      maxBufferBytes: 200,
      bufferSize: 1000,
      onEvent: (data) => {
        events.push(data);
        return false;
      },
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(20);

    const degraded = events.filter((event) => event.type === "engine.degraded");
    expect(degraded.length).toBeGreaterThan(0);
    expect(degraded[0].properties.reason).toBe("buffer-overflow");
    expect(degraded[0].properties.dropped).toBeGreaterThan(0);
    expect(stream.closed).toBe(false);
    stream.stop();
  });

  it("条数上限仍然生效，且字节记账在淘汰时同步扣减", async () => {
    const chunks = [
      eventChunk("message.updated", 10),
      eventChunk("message.updated", 10),
      eventChunk("message.updated", 10),
      eventChunk("message.updated", 10),
    ];
    const stream = makeStream({
      chunks,
      maxBufferBytes: EVENT_MAX_BUFFER_BYTES,
      bufferSize: 2,
      onEvent: () => {},
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(20);

    expect(stream.buffer.length).toBeLessThanOrEqual(2);
    const expected = stream.buffer.reduce((sum, entry) => sum + entry.bytes, 0);
    expect(stream.bufferBytes).toBe(expected);
    stream.stop();
  });
});
