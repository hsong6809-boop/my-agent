const fs = require("fs");
const os = require("os");
const path = require("path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { McpHttpServer } = require("../../src/main/tools/mcp-server");
const { McpConfigStore, OpencodeInlineConfig, buildOpencodeConfig } = require("../../src/main/tools/mcp-config");

let tempDirs = [];
let server;
let client;

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (client) await client.close().catch(() => {});
  if (server) await server.stop();
  client = undefined;
  server = undefined;
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("loopback MCP server", () => {
  it("requires a random bearer token and exposes injected native tools", async () => {
    const calls = [];
    server = new McpHttpServer({
      services: {
        task: {
          list: async (args) => { calls.push(["list", args]); return { tasks: [{ id: "t1" }] }; },
          get: async () => ({ id: "t1" }),
          control: async (args) => { calls.push(["control", args]); return { id: args.id, action: args.action }; },
        },
        memory: {
          search: async (args) => { calls.push(["search", args]); return { matches: [args.query] }; },
          write: async (args) => { calls.push(["write", args]); return { saved: true }; },
        },
        http: { request: async () => ({ status: 200 }) },
        diagnostics: { get: () => ({ ok: true }) },
      },
      approve: async ({ tool }) => tool === "task_control",
    });
    expect(() => new McpHttpServer({ host: "0.0.0.0" })).toThrow(/loopback/);
    const started = await server.start();
    expect(started.token).toMatch(/^[a-f0-9]{64}$/);
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    const unauthorized = await fetch(started.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain("Bearer");
    const wrong = await fetch(started.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" }, body: "{}" });
    expect(wrong.status).toBe(401);

    client = new Client({ name: "tools-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: `Bearer ${started.token}` } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "task_list", "task_get", "task_control", "memory_search", "memory_write", "http_request", "app_diagnostics",
    ]));

    const listed = await client.callTool({ name: "task_list", arguments: { limit: 5 } });
    expect(listed.isError).not.toBe(true);
    expect(JSON.parse(listed.content[0].text)).toEqual({ tasks: [{ id: "t1" }] });
    const approved = await client.callTool({ name: "task_control", arguments: { id: "t1", action: "pause" } });
    expect(approved.isError).not.toBe(true);
    expect(JSON.parse(approved.content[0].text)).toEqual({ id: "t1", action: "pause" });
    const denied = await client.callTool({ name: "memory_write", arguments: { content: "secret" } });
    expect(denied.isError).toBe(true);
    expect(denied._meta.code).toBe("TOOL_APPROVAL_REQUIRED");
    expect(calls).toEqual([["list", { limit: 5 }], ["control", { id: "t1", action: "pause" }]]);

    const invalid = await client.callTool({ name: "task_get", arguments: {} });
    expect(invalid.isError).toBe(true);
    expect(invalid._meta.code).toBe("TOOL_SCHEMA_VALIDATION_FAILED");
    expect(server.registry.getTraces({ tool: "task_get" })[0].error.code).toBe("TOOL_SCHEMA_VALIDATION_FAILED");
  });

  it("rejects cross-origin browser requests even with a token", async () => {
    server = new McpHttpServer();
    const { url, token } = await server.start();
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("MCP_ORIGIN_BLOCKED");
  });
});

describe("MCP config and opencode inline config", () => {
  it("stores CRUD and lifecycle state atomically without inline secrets", async () => {
    const filePath = path.join(tempDir(), "userData", "mcp.json");
    const changes = [];
    const store = new McpConfigStore({
      filePath,
      env: { MCP_TOKEN: "top-secret-value" },
      onChange: (change) => changes.push(change.type),
      onReconnect: async () => {},
    });
    expect(store.list()).toEqual([]);
    const created = store.upsert({
      id: "remote-one",
      name: "Remote One",
      transport: "streamable-http",
      url: "https://mcp.example.com/rpc",
      headers: { Authorization: "${MCP_TOKEN}" },
      auth: { type: "env", envRef: "MCP_TOKEN", oauthStatus: "connected" },
    });
    expect(created.auth.configured).toBe(true);
    expect(JSON.stringify(store.list())).not.toContain("top-secret-value");
    expect(() => store.upsert({
      id: "bad-secret",
      transport: "streamable-http",
      url: "https://mcp.example.com/rpc",
      headers: { Authorization: "Bearer plaintext" },
    })).toThrow(/环境变量引用/);
    expect(store.setEnabled("remote-one", false).enabled).toBe(false);
    expect(fs.existsSync(`${filePath}.bak.1`)).toBe(true);
    return store.reconnect("remote-one").then((reconnected) => {
      expect(reconnected.state.status).toBe("connected");
      expect(changes).toEqual(expect.arrayContaining(["created", "updated", "reconnecting", "reconnected"]));
      expect(store.remove("remote-one")).toBe(true);
      expect(store.list()).toEqual([]);
    });
  });

  it("merges enabled MCP servers, native auth, permissions, compaction and plugins", () => {
    const servers = [
      { id: "enabled", enabled: true, transport: "streamable-http", url: "https://mcp.example.com", headers: { Authorization: "${TOKEN}" } },
      { id: "disabled", enabled: false, transport: "stdio", command: "disabled", args: [], env: {} },
      { id: "local", enabled: true, transport: "stdio", command: "npx", args: ["-y", "example-mcp"], env: { API_TOKEN: "${API_TOKEN}" } },
    ];
    const config = buildOpencodeConfig({
      mcpServers: servers,
      nativeMcp: { url: "http://127.0.0.1:43210/mcp", headers: { Authorization: "Bearer random-token" } },
      plugins: [
        { packageName: "enabled-plugin", version: "1.2.3", enabled: true },
        { packageName: "disabled-plugin", version: "1.0.0", enabled: false },
      ],
      permission: { edit: "ask", bash: "deny" },
      agents: { "lian-readonly": { mode: "primary", permission: { "*": "deny", read: "allow" } } },
      compaction: { auto: true },
      existingConfig: { theme: "dark", mcp: { retained: { type: "remote", url: "https://retained.example" } } },
    });
    expect(config.theme).toBe("dark");
    expect(config.mcp.retained).toBeDefined();
    expect(config.mcp.disabled).toBeUndefined();
    expect(config.mcp.local).toEqual({ type: "local", command: ["npx", "-y", "example-mcp"], enabled: true, environment: { API_TOKEN: "{env:API_TOKEN}" } });
    expect(config.mcp.enabled).toEqual({ type: "remote", url: "https://mcp.example.com", enabled: true, headers: { Authorization: "{env:TOKEN}" } });
    expect(config.mcp["my-agent-native"].headers.Authorization).toBe("Bearer random-token");
    expect(config.permission).toEqual({ edit: "ask", bash: "deny" });
    expect(config.agent["lian-readonly"]).toEqual({ mode: "primary", permission: { "*": "deny", read: "allow" } });
    expect(config.compaction).toEqual({ auto: true });
    expect(config.plugin).toEqual(["enabled-plugin@1.2.3"]);

    const inline = new OpencodeInlineConfig({ mcpServers: servers, skillsDir: "C:\\userData\\skills" });
    const env = inline.environment();
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual(inline.build());
    expect(env.OPENCODE_CONFIG_DIR).toBe("C:\\userData\\skills");
    expect(() => buildOpencodeConfig({ existingConfig: "not-json" })).toThrow(/JSON/);
  });

  it("injects instruction files when provided", () => {
    const config = buildOpencodeConfig({ instructions: ["C:\\userData\\prompts\\project-rules.md"] });
    expect(config.instructions).toEqual(["C:\\userData\\prompts\\project-rules.md"]);
    expect(buildOpencodeConfig({ instructions: [] }).instructions).toBeUndefined();
  });
});
