import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_FRAME_MS, OFFLINE_AFTER_ATTEMPTS, OFFLINE_AFTER_MS, frameInterval, freshness, readingRouter, reconnectView, sessionView } from "../web/src/core/freshness.ts";
import type { SseStatus } from "../web/src/core/sse.ts";

const NOW = 1_000_000;
const base = { capturedAtMs: NOW - 1_000, sseLive: true, reading: true, frameMs: DEFAULT_FRAME_MS, now: NOW };

describe("how current the dashboard's readings are", () => {
  it("is live while readings keep coming over a live connection from a router FengSui reads", () => {
    assert.equal(freshness(base), "live");
  });

  it("ages after three missed readings and goes stale after six", () => {
    assert.equal(freshness({ ...base, capturedAtMs: NOW - DEFAULT_FRAME_MS * 3 - 1 }), "aging");
    assert.equal(freshness({ ...base, capturedAtMs: NOW - DEFAULT_FRAME_MS * 6 - 1 }), "stale");
    // A daemon set to read every 30 s is not late after 20 s
    assert.equal(freshness({ ...base, capturedAtMs: NOW - 20_000, frameMs: 30_000 }), "live");
  });

  it("is stale at once without a live connection, while the router is not read, or before any reading", () => {
    assert.equal(freshness({ ...base, sseLive: false }), "stale");
    assert.equal(freshness({ ...base, reading: false }), "stale");
    assert.equal(freshness({ ...base, capturedAtMs: null }), "stale");
  });

  it("does not turn stale over a poll or two that did not reach the router, and does once six are missing", () => {
    const unreachable = { ...base, reading: readingRouter({ mode: "cpe_unreachable" }, null) };
    assert.equal(freshness({ ...unreachable, capturedAtMs: NOW - DEFAULT_FRAME_MS * 2 }), "live");
    assert.equal(freshness({ ...unreachable, capturedAtMs: NOW - DEFAULT_FRAME_MS * 4 }), "aging");
    assert.equal(freshness({ ...unreachable, capturedAtMs: NOW - DEFAULT_FRAME_MS * 7 }), "stale");
  });

  it("measures the reading interval from the last two readings, within bounds", () => {
    assert.equal(frameInterval(null, NOW), DEFAULT_FRAME_MS);
    assert.equal(frameInterval(NOW, NOW), DEFAULT_FRAME_MS, "the same reading twice says nothing");
    assert.equal(frameInterval(NOW - 10_000, NOW), 10_000);
    assert.equal(frameInterval(NOW - 100, NOW), 1_000, "a burst does not make every gap late");
    assert.equal(frameInterval(NOW - 600_000, NOW), 60_000, "one long outage does not become the interval");
  });

  it("counts the router as read only while the session is idle or polling and nobody else is on it", () => {
    assert.equal(readingRouter({ mode: "idle" }, null), true);
    assert.equal(readingRouter({ mode: "polling" }, { active: false }), true);
    assert.equal(readingRouter({ mode: "idle" }, { active: true }), false, "yielding to a human admin");
    for (const mode of ["yielding_browser", "circuit_tripped", "standby_peer", "paused"] as const) assert.equal(readingRouter({ mode }, null), false, mode);
    assert.equal(readingRouter({ mode: "cpe_unreachable" }, null), true, "one lost poll: how old the reading is says the rest");
    assert.equal(readingRouter(null, null), false);
  });
});

describe("the router session in words", () => {
  it("names each mode, the same words for the header and for a refresh that read nothing", () => {
    assert.deepEqual(sessionView(null, null), { tone: "none", key: "session.unknown", pulsing: false });
    assert.equal(sessionView({ mode: "idle" }, null).key, "session.idle");
    assert.equal(sessionView({ mode: "polling" }, null).key, "session.polling");
    assert.equal(sessionView({ mode: "yielding_browser" }, null).key, "session.yielding");
    assert.equal(sessionView({ mode: "idle" }, { active: true }).key, "session.yielding", "an avoidance under way is yielding too");
    assert.equal(sessionView({ mode: "circuit_tripped" }, { active: true }).key, "session.breaker", "the breaker comes first");
    assert.equal(sessionView({ mode: "cpe_unreachable" }, null).tone, "danger");
    assert.equal(sessionView({ mode: "standby_peer" }, null).key, "session.standby");
    assert.equal(sessionView({ mode: "paused" }, null).key, "session.paused");
  });
});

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
