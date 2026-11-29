import { describe, expect, it, vi } from "vitest";
import { McpToolBroker, resolveHeaders, resolveStdioEnv } from "../../src/main/chains/mcp-broker";

function configStore(server) {
  return { get: vi.fn(() => server) };
}

describe("McpToolBroker", () => {
  it("resolves only explicit environment references", () => {
    const env = { API_TOKEN: "secret", OTHER: "ignored" };
    expect(resolveHeaders({
      headers: { Authorization: "${API_TOKEN}", "X-Mode": "safe" },
      auth: { type: "none" },
    }, env)).toEqual({ Authorization: "secret", "X-Mode": "safe" });
    expect(() => resolveHeaders({ headers: { Authorization: "${MISSING}" }, auth: { type: "none" } }, env))
      .toThrow(/MISSING/);
    expect(resolveStdioEnv({ env: { SERVICE_KEY: "${API_TOKEN}" } }, env).SERVICE_KEY).toBe("secret");
  });

  it("rejects disabled servers and missing tools", async () => {
    const close = vi.fn();
    const client = {
      connect: vi.fn(),
      listTools: vi.fn(async () => ({ tools: [{ name: "known" }] })),
      callTool: vi.fn(),
      close,
    };
    const broker = new McpToolBroker({
      configStore: configStore({ id: "demo", enabled: true, transport: "streamable-http", url: "https://example.com/mcp", headers: {}, auth: { type: "none" } }),
      clientFactory: () => client,
    });
    await expect(broker.call("demo", "missing", {})).rejects.toMatchObject({ code: "MCP_TOOL_NOT_FOUND" });
    expect(close).toHaveBeenCalledOnce();

    const disabled = new McpToolBroker({ configStore: configStore({ id: "demo", enabled: false }) });
    await expect(disabled.call("demo", "known", {})).rejects.toMatchObject({ code: "MCP_SERVER_DISABLED" });
  });

  it("calls a known tool and closes the transport", async () => {
    const close = vi.fn();
    const client = {
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({ tools: [{ name: "known" }] })),
      callTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] })),
      close,
    };
    const broker = new McpToolBroker({
      configStore: configStore({ id: "demo", enabled: true, transport: "streamable-http", url: "https://example.com/mcp", headers: {}, auth: { type: "none" } }),
      clientFactory: () => client,
    });
    const result = await broker.call("demo", "known", { value: 1 }, { timeoutMs: 1000 });
    expect(result.content[0].text).toBe("ok");
    expect(client.callTool).toHaveBeenCalledWith(
      { name: "known", arguments: { value: 1 } },
      expect.objectContaining({ timeout: 1000, maxTotalTimeout: 1000 }),
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it("surfaces MCP tool errors", async () => {
    const client = {
      connect: vi.fn(),
      listTools: vi.fn(async () => ({ tools: [{ name: "known" }] })),
      callTool: vi.fn(async () => ({ isError: true, content: [] })),
      close: vi.fn(),
    };
    const broker = new McpToolBroker({
      configStore: configStore({ id: "demo", enabled: true, transport: "streamable-http", url: "https://example.com/mcp", headers: {}, auth: { type: "none" } }),
      clientFactory: () => client,
    });
    await expect(broker.call("demo", "known", {})).rejects.toMatchObject({ code: "MCP_TOOL_EXECUTION_FAILED" });
  });
});
