const { EventEmitter } = require("events");
const { OpenCodeEngineAdapter } = require("../../src/main/runtime");
const { READ_ONLY_AGENT_NAME, READ_ONLY_TOOLS } = require("../../src/main/runtime/read-only-policy");

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };

function response(data, { ok = true, status = ok ? 200 : 500 } = {}) {
  return { ok, status, data };
}

function setup(request, idleTimeoutMs = 1000) {
  const eventSource = new EventEmitter();
  const adapter = new OpenCodeEngineAdapter({ request, eventSource, logger: silentLogger, idleTimeoutMs });
  return { adapter, eventSource };
}

describe("OpenCodeEngineAdapter", () => {
  it("uses the injected request contract and waits for session.idle", async () => {
    const calls = [];
    const { adapter, eventSource } = setup(async (method, path, body, context) => {
      calls.push({ method, path, body, context });
      if (path === "/session") return response({ id: "session-1" });
      if (path.endsWith("/message")) {
        eventSource.emit("event", {
          type: "message.updated",
          properties: {
            sessionID: "session-1",
            info: { id: "assistant-1", sessionID: "session-1", role: "assistant", tokens: { input: 12, output: 3 }, cost: 0.02 },
          },
        });
        eventSource.emit("event", {
          type: "message.part.updated",
          properties: { sessionID: "session-1", part: { id: "part-1", messageID: "assistant-1", type: "text", text: "done" } },
        });
        eventSource.emit("event", { type: "session.idle", properties: { sessionID: "session-1" } });
        return response({ info: { id: "assistant-1" }, parts: [{ type: "text", text: "done" }] });
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const created = await adapter.createSession({ title: "task", projectId: "prj_a" });
    expect(created.id).toBe("session-1");
    const usage = [];
    adapter.on("usage", (event) => usage.push(event));
    const result = await adapter.sendMessage("session-1", {
      text: "execute",
      model: { providerID: "provider", modelID: "model" },
      agent: "build",
      idempotencyKey: "effect-1",
    }, { projectId: "prj_a" });
    expect(result.text).toBe("done");
    expect(calls[0].context).toEqual({ projectId: "prj_a" });
    expect(calls[1]).toEqual({
      method: "POST",
      path: "/session/session-1/message",
      body: {
        model: { providerID: "provider", modelID: "model" },
        agent: "build",
        parts: [{ type: "text", text: "execute" }],
      },
      context: { projectId: "prj_a", signal: undefined, timeoutMs: 1000 },
    });
    expect(usage).toEqual([
      expect.objectContaining({ inputTokens: 15, contextTokens: 15, costUsd: 0.02 }),
    ]);
    expect(adapter.snapshot("session-1")).toMatchObject({ status: "idle", eventCursor: 3 });
    adapter.close();
  });

  it("uses the injected read-only agent and per-message tool overrides", async () => {
    const calls = [];
    const { adapter, eventSource } = setup(async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.endsWith("/message")) {
        eventSource.emit("event", {
          type: "message.updated",
          properties: { sessionID: "session-ro", info: { id: "assistant-ro", sessionID: "session-ro", role: "assistant" } },
        });
        eventSource.emit("event", {
          type: "message.part.updated",
          properties: { sessionID: "session-ro", part: { id: "part-ro", messageID: "assistant-ro", type: "text", text: "verified" } },
        });
        eventSource.emit("event", { type: "session.idle", properties: { sessionID: "session-ro" } });
        return response({ parts: [{ type: "text", text: "verified" }] });
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const result = await adapter.sendMessage("session-ro", {
      text: "inspect only",
      agent: "build",
      readOnly: true,
      system: "Independent verifier",
    });
    expect(result.text).toBe("verified");
    expect(calls).toHaveLength(1);
    expect(calls[0].body.agent).toBe(READ_ONLY_AGENT_NAME);
    expect(calls[0].body.tools).toEqual(READ_ONLY_TOOLS);
    expect(calls[0].body.system).toBe("Independent verifier");
    adapter.close();
  });

  it("reads session messages for verification evidence", async () => {
    const { adapter } = setup(async (_method, path) => path === "/session/session-ro/message"
      ? response([{ info: { role: "assistant" }, parts: [] }])
      : response({}));
    await expect(adapter.getSessionMessages("session-ro", { projectId: "prj_a" })).resolves.toEqual([{ info: { role: "assistant" }, parts: [] }]);
    adapter.close();
  });

  it("emits only incremental usage for repeated assistant message snapshots", async () => {
    const { adapter, eventSource } = setup(async () => response({ info: { id: "assistant-1" } }));
    const usage = [];
    adapter.on("usage", (event) => usage.push(event));
    eventSource.emit("event", {
      type: "message.updated",
      properties: { sessionID: "s", info: { id: "m", role: "assistant", tokens: { input: 10, output: 2 }, cost: 0.1 } },
    });
    eventSource.emit("event", {
      type: "message.updated",
      properties: { sessionID: "s", info: { id: "m", role: "assistant", tokens: { input: 10, output: 8 }, cost: 0.3 } },
    });
    eventSource.emit("event", {
      type: "message.updated",
      properties: { sessionID: "s", info: { id: "m", role: "assistant", tokens: { input: 10, output: 8 }, cost: 0.3 } },
    });
    expect(usage.map((event) => event.inputTokens)).toEqual([12, 6]);
    expect(usage[0].costUsd).toBeCloseTo(0.1, 10);
    expect(usage[1].costUsd).toBeCloseTo(0.2, 10);
    adapter.close();
  });

  it("rejects engine errors and request failures as EngineError", async () => {
    const { adapter, eventSource } = setup(async () => response({ info: { id: "m" } }));
    const pending = adapter.sendMessage("s", { text: "work" });
    eventSource.emit("event", {
      type: "session.error",
      properties: { sessionID: "s", error: { data: { message: "model failed" } } },
    });
    await expect(pending).rejects.toMatchObject({ code: "ENGINE_ERROR", message: "model failed" });
    adapter.close();

    const failing = setup(async () => response("unavailable", { ok: false, status: 503 }));
    await expect(failing.adapter.sendMessage("s", { text: "work" })).rejects.toMatchObject({ status: 502 });
    failing.adapter.close();
  });

  it("passes cancellation and timeout to the engine HTTP request", async () => {
    const controller = new AbortController();
    let received;
    const { adapter } = setup(async (_method, _path, _body, context) => {
      received = context;
      return new Promise((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    });
    const pending = adapter.sendMessage("s", { text: "work" }, { signal: controller.signal, timeoutMs: 1234, projectId: "prj_a" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toMatchObject({ signal: controller.signal, timeoutMs: 1234, projectId: "prj_a" });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    adapter.close();
  });

  it("bounds idle waiting with a timeout", async () => {
    const { adapter } = setup(async () => response({ info: { id: "m" } }), 5);
    await expect(adapter.sendMessage("s", { text: "work" })).rejects.toMatchObject({ code: "ENGINE_IDLE_TIMEOUT" });
    expect(adapter.listenerCount("session.idle")).toBe(0);
    adapter.close();
  });

  it("supports session lookup, permission replies, abort, summarize, and close", async () => {
    const calls = [];
    const { adapter, eventSource } = setup(async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === "GET" && path === "/session/missing") return response(null, { ok: false, status: 404 });
      if (path.endsWith("/summarize")) return response({ summary: "summary" });
      return response({});
    });
    expect(await adapter.sessionExists("missing")).toBe(false);
    await adapter.replyPermission("s", "permission-1", "always");
    await adapter.abortSession("s");
    expect(await adapter.summarize("s", { providerID: "p", modelID: "m" })).toEqual({ summary: "summary" });
    expect(calls).toEqual([
      { method: "GET", path: "/session/missing", body: undefined },
      { method: "POST", path: "/session/s/permissions/permission-1", body: { response: "always" } },
      { method: "POST", path: "/session/s/abort", body: {} },
      { method: "POST", path: "/session/s/summarize", body: { providerID: "p", modelID: "m" } },
    ]);
    const before = eventSource.listenerCount("event");
    adapter.close();
    expect(eventSource.listenerCount("event")).toBe(before - 1);
  });
});
