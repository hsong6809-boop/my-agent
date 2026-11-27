const { SidecarPool } = require("../../src/main/sidecar-pool");

function fakeSidecar() {
  return {
    healthy: true,
    stopped: false,
    port: 1,
    start: async () => {},
    stop: async function () { this.stopped = true; this.healthy = false; },
    ensureRunning: async function () { this.healthy = true; },
    snapshot() { return { state: this.healthy ? "running" : "stopped", healthy: this.healthy }; },
  };
}

describe("SidecarPool leases", () => {
  it("emits a lifecycle event when a sidecar stops", async () => {
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => fakeSidecar() });
    const project = { id: "a", name: "a", path: process.cwd() };
    await pool.getOrCreate(project);
    const stopped = vi.fn();
    pool.on("stopped", stopped);
    await pool.stop("a");
    expect(stopped).toHaveBeenCalledWith("a");
  });

  it("does not evict a sidecar while a background request holds a lease", async () => {
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => fakeSidecar() });
    const projectA = { id: "a", name: "a", path: process.cwd() };
    const projectB = { id: "b", name: "b", path: process.cwd() };
    const sidecarA = await pool.getOrCreate(projectA);
    const release = pool.acquire("a");
    await pool.getOrCreate(projectB);
    expect(pool.peek("a")).toBe(sidecarA);
    expect(sidecarA.healthy).toBe(true);
    release();
    expect(pool.leases.has("a")).toBe(false);
    await pool.stopAll();
  });
});
