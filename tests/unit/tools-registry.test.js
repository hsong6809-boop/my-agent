const { ToolRegistry } = require("../../src/main/tools/registry");
const { AppError } = require("../../src/main/lib/errors");

const schema = {
  type: "object",
  properties: { value: { type: "integer", minimum: 1 } },
  required: ["value"],
  additionalProperties: false,
};

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe("ToolRegistry", () => {
  it("rejects invalid definitions and invalid schemas at registration", () => {
    const registry = new ToolRegistry();
    expect(() => registry.register({ name: "../bad", inputSchema: schema, handler() {} })).toThrow(/名称/);
    expect(() => registry.register({ name: "bad_schema", inputSchema: { type: "object", properties: { x: { type: "imaginary" } } }, handler() {} })).toThrow(/Schema/);
    expect(() => registry.register({ name: "missing_handler", inputSchema: schema })).toThrow(/handler/);
    expect(registry.list()).toEqual([]);
  });

  it("rejects schema mismatches and unknown tools before invoking handlers", async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register({ name: "typed", inputSchema: schema, handler() { calls++; } });
    await expect(registry.execute("typed", { value: "1" })).rejects.toMatchObject({ code: "TOOL_SCHEMA_VALIDATION_FAILED", status: 400 });
    await expect(registry.execute("typed", { value: 1, extra: true })).rejects.toMatchObject({ code: "TOOL_SCHEMA_VALIDATION_FAILED" });
    await expect(registry.execute("missing", {})).rejects.toMatchObject({ code: "TOOL_NOT_FOUND", status: 404 });
    expect(calls).toBe(0);
    expect(registry.getTraces().map((trace) => trace.error.code)).toEqual([
      "TOOL_SCHEMA_VALIDATION_FAILED",
      "TOOL_SCHEMA_VALIDATION_FAILED",
      "TOOL_NOT_FOUND",
    ]);
  });

  it("enforces permissions and per-call high-risk approval", async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register({ name: "read", inputSchema: schema, risk: "low", permissions: ["items:read"], handler() { calls++; return "ok"; } });
    await expect(registry.execute("read", { value: 1 }, { permissions: [] })).rejects.toMatchObject({
      code: "TOOL_PERMISSION_DENIED",
      details: { missing: ["items:read"] },
    });
    await expect(registry.execute("read", { value: 1 }, { permissions: ["items:read"] })).resolves.toBe("ok");

    registry.register({ name: "write", inputSchema: schema, risk: "high", permissions: ["items:write"], handler() { calls++; return "written"; } });
    let approvals = 0;
    await expect(registry.execute("write", { value: 1 }, {
      permissions: ["items:write"],
      approve: async () => { approvals++; return false; },
    })).rejects.toMatchObject({ code: "TOOL_APPROVAL_REQUIRED" });
    await expect(registry.execute("write", { value: 1 }, {
      permissions: ["items:write"],
      approve: async () => { approvals++; return true; },
    })).resolves.toBe("written");
    expect(approvals).toBe(2);
    expect(calls).toBe(2);
  });

  it("rejects calls that exceed budget without consuming handler capacity", async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register({ name: "costly", inputSchema: schema, budget: { cost: 2 }, handler() { calls++; return calls; } });
    const budget = { maxCalls: 1, maxCost: 2 };
    await expect(registry.execute("costly", { value: 1 }, { budget })).resolves.toBe(1);
    await expect(registry.execute("costly", { value: 1 }, { budget })).rejects.toMatchObject({ code: "TOOL_BUDGET_EXCEEDED" });
    await expect(registry.execute("costly", { value: 0 }, { budget })).rejects.toMatchObject({ code: "TOOL_SCHEMA_VALIDATION_FAILED" });
    expect(calls).toBe(1);

    registry.register({ name: "slow", inputSchema: schema, timeoutMs: 1000, handler() { calls++; } });
    await expect(registry.execute("slow", { value: 1 }, { budget: { maxDurationMs: 100 } })).rejects.toMatchObject({ code: "TOOL_BUDGET_EXCEEDED" });
    expect(calls).toBe(1);
  });

  it("enforces per-tool and global concurrency limits", async () => {
    const registry = new ToolRegistry({ maxConcurrent: 1 });
    const gate = deferred();
    let calls = 0;
    registry.register({ name: "serial", inputSchema: schema, concurrency: 1, handler: async () => { calls++; await gate.promise; return "done"; } });
    const first = registry.execute("serial", { value: 1 });
    await expect(registry.execute("serial", { value: 1 })).rejects.toMatchObject({ code: "TOOL_CONCURRENCY_LIMIT", status: 429 });
    registry.register({ name: "other", inputSchema: schema, handler: () => "other" });
    await expect(registry.execute("other", { value: 1 })).rejects.toMatchObject({ code: "TOOL_CONCURRENCY_LIMIT" });
    gate.resolve();
    await expect(first).resolves.toBe("done");
    expect(calls).toBe(1);
    await expect(registry.execute("serial", { value: 1 })).resolves.toBe("done");
  });

  it("retries transient failures only up to maxAttempts and records attempts", async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register({
      name: "flaky",
      inputSchema: schema,
      retry: { maxAttempts: 3, backoffMs: 1 },
      handler: () => {
        calls++;
        if (calls < 3) throw new AppError("TEMPORARY", "try again", { status: 503 });
        return "ok";
      },
    });
    await expect(registry.execute("flaky", { value: 1 })).resolves.toBe("ok");
    expect(calls).toBe(3);
    expect(registry.getTraces({ tool: "flaky" })[0]).toMatchObject({ status: "ok", attempts: 3, truncated: false });

    let failures = 0;
    registry.register({
      name: "always_fails",
      inputSchema: schema,
      retry: { maxAttempts: 2 },
      handler: () => { failures++; throw new AppError("TEMPORARY", "still failing", { status: 503 }); },
    });
    await expect(registry.execute("always_fails", { value: 1 })).rejects.toMatchObject({ code: "TEMPORARY" });
    expect(failures).toBe(2);
    expect(registry.getTraces({ tool: "always_fails" })[0].attempts).toBe(2);
  });

  it("times out handlers and truncates oversized output with a trace", async () => {
    const registry = new ToolRegistry({ traceLimit: 2 });
    registry.register({ name: "timeout", inputSchema: schema, timeoutMs: 5, handler: () => new Promise(() => {}) });
    await expect(registry.execute("timeout", { value: 1 })).rejects.toMatchObject({ code: "TOOL_TIMEOUT", status: 408 });

    registry.register({ name: "large", inputSchema: schema, maxOutputBytes: 32, handler: () => ({ text: "x".repeat(100) }) });
    const output = await registry.execute("large", { value: 1 });
    expect(typeof output).toBe("string");
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(32);
    expect(output).toContain("[output truncated]");
    expect(registry.getTraces({ tool: "large" })[0]).toMatchObject({ status: "ok", truncated: true });
    expect(registry.getTraces().length).toBe(2);
  });

  it("does not execute disabled tools and releases slots after errors", async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register({ name: "toggle", inputSchema: schema, handler: () => { calls++; throw new Error("failure"); } });
    await expect(registry.execute("toggle", { value: 1 })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    registry.setEnabled("toggle", false);
    await expect(registry.execute("toggle", { value: 1 })).rejects.toMatchObject({ code: "TOOL_DISABLED" });
    expect(calls).toBe(1);
    registry.setEnabled("toggle", true);
    await expect(registry.execute("toggle", { value: 1 })).rejects.toThrow();
    expect(calls).toBe(2);
  });
});
