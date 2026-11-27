const { SidecarPool } = require("../../src/main/sidecar-pool");

function fakeSidecar() {
  return {
    healthy: true,
    stopped: false,
    port: 1,
    start: async () => {},
    stop: async () => { this.stopped = true; this.healthy = false; },
    ensureRunning: async () => { this.healthy = true; },
    snapshot: () => ({ state: this.healthy ? "running" : "stopped", healthy: this.healthy }),
  };
}

describe("SidecarPool leases", () => {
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
