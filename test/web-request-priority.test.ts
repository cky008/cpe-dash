import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiClient } from "../web/src/core/api.ts";
import { createEndpoints } from "../web/src/core/endpoints.ts";

/**
 * The daemon speaks HTTP/1.1 and the event stream holds one of the browser's six connections, so reads nobody
 * is waiting on (the version label, the status poll, the history refresh) go out at low priority and queue
 * behind what the console is drawing.
 */

/** RequestInit with Fetch priority, which TypeScript's fetch types leave out. */
type SentInit = (RequestInit & { priority?: string }) | undefined;

function recordingFetch(): { fetchImpl: typeof fetch; inits: SentInit[] } {
  const inits: SentInit[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    inits.push(init);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetchImpl, inits };
}

describe("background requests at low priority", () => {
  it("passes a priority to fetch only when one is asked for", async () => {
    const { fetchImpl, inits } = recordingFetch();
    const api = new ApiClient({ fetchImpl });
    await api.get("/api/x", { priority: "low" });
    await api.get("/api/x");
    await api.post("/api/y", {}, { priority: "high" });
    assert.equal(inits[0]?.priority, "low");
    assert.equal("priority" in (inits[1] ?? {}), false, "the browser's own default when none is asked for");
    assert.equal(inits[2]?.priority, "high");
  });

  it("asks for the version at low priority, and the status and history at low priority when a poll asks", async () => {
    const { fetchImpl, inits } = recordingFetch();
    const ep = createEndpoints(new ApiClient({ fetchImpl }));
    await ep.health();
    await ep.sessionStatus();
    await ep.sessionStatus({ priority: "low" });
    await ep.timeseries("preset=1h");
    await ep.timeseries("preset=1h", { priority: "low" });
    assert.deepEqual(
      inits.map((init) => init?.priority),
      ["low", undefined, "low", undefined, "low"]
    );
  });
});
