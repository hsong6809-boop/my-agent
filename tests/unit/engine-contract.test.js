const { assertEngineVersion, probeEngine } = require("../../src/main/engine-contract");

describe("engine contract", () => {
  it("accepts supported 1.x versions and rejects unknown majors", () => {
    expect(() => assertEngineVersion({ major: 1, minor: 3, patch: 13, raw: "1.3.13" })).not.toThrow();
    expect(() => assertEngineVersion({ major: 2, minor: 0, patch: 0, raw: "2.0.0" })).toThrow(/仅支持 opencode 1/);
  });

  it("checks required endpoints through the sidecar contract", async () => {
    const calls = [];
    const sidecar = {
      exe: "unused",
      request: async (method, path) => {
        calls.push([method, path]);
        return { ok: true, status: 200, data: {} };
      },
    };
    const result = await probeEngine(sidecar, { versionReader: async () => ({ major: 1, minor: 3, patch: 13, raw: "1.3.13" }) });
    expect(result.ok).toBe(true);
    expect(calls.map(([, path]) => path)).toEqual(["/provider", "/config/providers", "/agent", "/mcp"]);
  });
});
