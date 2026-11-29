import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FengSuiCore } from "../src/core.ts";
import { CoreMcpTools, cachedOrFresh } from "../src/mcp-core-tools.ts";

/** What an agent's read tool gives: the last snapshot FengSui read, or the router read now. */

describe("an agent's read: the cache, or the router now", () => {
  const read = (fresh: string | null) => {
    let reads = 0;
    return { refresh: async () => (reads++, fresh), reads: () => reads };
  };

  it("reads the router when asked, and keeps the cache when that read gives nothing", async () => {
    const asked = read("fresh");
    assert.equal(await cachedOrFresh("cached", asked.refresh, "always"), "fresh");
    const skipped = read(null);
    assert.equal(await cachedOrFresh("cached", skipped.refresh, "always"), "cached", "a skipped session leaves the cache");
    assert.equal(skipped.reads(), 1);
  });

  it("reads the router only while the cache is empty, unless told never to", async () => {
    const full = read("fresh");
    assert.equal(await cachedOrFresh("cached", full.refresh, "ifEmpty"), "cached");
    assert.equal(full.reads(), 0);
    const empty = read("fresh");
    assert.equal(await cachedOrFresh(null, empty.refresh, "ifEmpty"), "fresh");
    const never = read("fresh");
    assert.equal(await cachedOrFresh(null, never.refresh, "never"), null);
    assert.equal(never.reads(), 0);
  });
});

describe("an agent's read names the scheduler's status as REST does", () => {
  const STATUS = { mode: "idle" };
  const core = {
    monitor: {
      getCachedTelemetry: () => null,
      refreshTelemetry: async () => null,
      getCachedNeighbors: () => null,
      refreshNeighbors: async () => null,
      getCachedTopology: () => null,
      refreshTopology: async () => null,
      getCachedSettings: () => null,
      refreshSettings: async () => null,
    },
    scheduler: { getStatus: () => STATUS },
    controls: { getPersistedLockState: () => null, getLockVerification: () => null },
  } as unknown as FengSuiCore;
  const tools = new CoreMcpTools(core);

  for (const [tool, args] of [
    ["get_cpe_telemetry", {}],
    ["list_neighbor_cells", {}],
    ["list_terminal_topology", {}],
    ["get_router_settings", {}],
  ] as const) {
    it(`${tool} gives schedulerStatus, and sessionStatus with the same value until it goes`, async () => {
      const result = await tools.execute(tool, { ...args });
      assert.deepEqual(result["schedulerStatus"], STATUS);
      assert.equal(result["sessionStatus"], result["schedulerStatus"]);
    });
  }
});
