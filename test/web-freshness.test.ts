import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OFFLINE_AFTER_ATTEMPTS, OFFLINE_AFTER_MS, reconnectView } from "../web/src/core/freshness.ts";
import type { SseStatus } from "../web/src/core/sse.ts";

const NOW = 1_000_000;

describe("the lost-connection banner", () => {
  const sse = (over: Partial<SseStatus>): SseStatus => ({ state: "reconnecting", attempt: 1, nextRetryAtMs: NOW + 4_200, downSinceMs: NOW - 5_000, ...over });

  it("is a warning with a countdown while it reconnects", () => {
    assert.deepEqual(reconnectView(sse({}), NOW), { tone: "warn", offline: false, seconds: 5 });
  });

  it("says it is checking rather than counting down from 0 while it has no next try yet", () => {
    assert.equal(reconnectView(sse({ nextRetryAtMs: null }), NOW).seconds, null);
    assert.equal(reconnectView(sse({ nextRetryAtMs: NOW - 10 }), NOW).seconds, 0);
  });

  it("turns into offline after many attempts or a minute down", () => {
    assert.equal(reconnectView(sse({ attempt: OFFLINE_AFTER_ATTEMPTS }), NOW).tone, "danger");
    assert.equal(reconnectView(sse({ downSinceMs: NOW - OFFLINE_AFTER_MS }), NOW).offline, true);
    assert.equal(reconnectView(sse({ downSinceMs: null }), NOW).offline, false);
  });
});
