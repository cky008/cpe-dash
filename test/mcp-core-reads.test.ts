import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cachedOrFresh } from "../src/mcp-core-tools.ts";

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
