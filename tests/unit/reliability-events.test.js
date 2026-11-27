/* global describe, it, expect */
const { EventStream, parseSseChunk } = require("../../src/main/events");

function streamOf(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("reliability SSE parsing and recovery", () => {
  it("parses id, event, retry and multiline data", () => {
    expect(parseSseChunk("id: 42\r\nevent: message.part.delta\r\nretry: 2500\r\ndata: {\"a\":\r\ndata: 1}\r\n")).toEqual({
      id: "42",
      event: "message.part.delta",
      retry: 2500,
      data: '{"a":\n1}',
    });
    expect(parseSseChunk(": heartbeat")).toEqual({ id: null, event: "heartbeat", retry: null, data: null });
    expect(parseSseChunk("retry: nope")).toBeNull();
  });

  it("sends Last-Event-ID and deduplicates replayed IDs", async () => {
    const calls = [];
    const events = [];
    const stream = new EventStream({
      projectId: "prj_test",
      getBaseUrl: () => "http://127.0.0.1:1234",
      reconnectDelayMs: 5,
      heartbeatTimeoutMs: 1000,
      streamTimeoutMs: 10000,
      fetchImpl: async (_url, options) => {
        calls.push(options);
        const text = calls.length === 1
          ? 'id: evt-1\nevent: test\ndata: {"n":1}\n\n'
          : 'id: evt-1\nevent: test\ndata: {"n":1}\n\nid: evt-2\nevent: test\ndata: {"n":2}\n\n';
        return new Response(streamOf(text), { status: 200 });
      },
      onEvent(payload, meta) { events.push({ payload, id: meta.id }); },
    });
    stream.start();
    await waitFor(() => calls.length >= 2 && events.length === 2);
    expect(calls[1].headers["Last-Event-ID"]).toBe("evt-1");
    expect(events).toEqual([{ payload: { n: 1 }, id: "evt-1" }, { payload: { n: 2 }, id: "evt-2" }]);
    expect(stream.cursor).toEqual({ id: "evt-2", seq: 2 });
    stream.stop();
  });

  it("keeps a failed delivery pending and replays it before later events", async () => {
    const events = [];
    let calls = 0;
    let rejectFirst = true;
    const stream = new EventStream({
      projectId: "prj_test",
      getBaseUrl: () => "http://127.0.0.1:1234",
      reconnectDelayMs: 5,
      heartbeatTimeoutMs: 1000,
      streamTimeoutMs: 10000,
      fetchImpl: async () => {
        calls += 1;
        return new Response(streamOf('id: a\ndata: {"n":1}\n\nid: b\ndata: {"n":2}\n\n'), { status: 200 });
      },
      onEvent(payload) {
        if (rejectFirst) {
          rejectFirst = false;
          return false;
        }
        events.push(payload.n);
        return true;
      },
    });
    stream.start();
    await waitFor(() => calls >= 2 && events.length === 2);
    expect(events).toEqual([1, 2]);
    expect(stream.pendingEvents()).toEqual([]);
    expect(stream.cursor.seq).toBe(2);
    stream.stop();
  });

  it("treats comments as heartbeats and resets the inactivity timeout", async () => {
    let calls = 0;
    let heartbeats = 0;
    let controller;
    const stream = new EventStream({
      projectId: "prj_test",
      getBaseUrl: () => "http://127.0.0.1:1234",
      heartbeatTimeoutMs: 30,
      streamTimeoutMs: 10000,
      fetchImpl: async () => {
        calls += 1;
        return new Response(new ReadableStream({
          start(value) {
            controller = value;
            value.enqueue(new TextEncoder().encode(": ping\n\n"));
          },
        }), { status: 200 });
      },
      onHeartbeat() { heartbeats += 1; },
    });
    stream.start();
    await waitFor(() => heartbeats === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(1);
    expect(stream.connected).toBe(true);
    stream.stop();
    controller?.close();
  });

  it("times out while waiting for SSE response headers", async () => {
    let aborted = false;
    const warnings = [];
    const logger = {
      child() { return this; },
      debug() {}, info() {},
      warn(message, fields) { warnings.push({ message, ...fields }); },
      error() {},
    };
    const stream = new EventStream({
      projectId: "prj_test",
      getBaseUrl: () => "http://127.0.0.1:1234",
      heartbeatTimeoutMs: 20,
      streamTimeoutMs: 1000,
      logger,
      fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      }),
    });
    stream.start();
    await waitFor(() => aborted);
    expect(warnings.some((item) => item.event === "sse.heartbeat_timeout")).toBe(true);
    stream.stop();
  });

  it("logs malformed JSON without advancing the cursor", async () => {
    const warnings = [];
    const events = [];
    const logger = {
      child() { return this; },
      debug() {}, info() {},
      warn(message, fields) { warnings.push({ message, ...fields }); },
      error() {},
    };
    const stream = new EventStream({
      projectId: "prj_test",
      getBaseUrl: () => "http://127.0.0.1:1234",
      logger,
      fetchImpl: async () => new Response(streamOf('id: bad\ndata: {oops}\n\nid: good\ndata: {"ok":true}\n\n'), { status: 200 }),
      onEvent(payload) { events.push(payload); },
    });
    stream.start();
    await waitFor(() => events.length === 1);
    expect(warnings.some((item) => item.event === "sse.bad_json")).toBe(true);
    expect(stream.cursor).toEqual({ id: "good", seq: 1 });
    stream.stop();
  });
});
