import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SelfHealStatus } from "../src/self-heal-status.ts";
import { REBOOT_SHOWN_MS, lockWatchView, rebootView } from "../web/src/core/progress-view.ts";

describe("rebootView", () => {
  const since = Date.parse("2026-11-29T10:00:00.000Z");

  it("says nothing without a reboot, or once its time is up", () => {
    assert.equal(rebootView(null, "polling", since), null);
    assert.equal(rebootView({ sinceMs: since, sawDown: true }, "cpe_unreachable", since + REBOOT_SHOWN_MS), null);
  });

  it("counts the seconds while the router has not gone yet, and marks it once it has", () => {
    assert.deepEqual(rebootView({ sinceMs: since, sawDown: false }, "polling", since + 4_500), { watch: { sinceMs: since, sawDown: false }, seconds: 4 });
    assert.deepEqual(rebootView({ sinceMs: since, sawDown: false }, "cpe_unreachable", since + 20_000), { watch: { sinceMs: since, sawDown: true }, seconds: 20 });
    assert.deepEqual(rebootView({ sinceMs: since, sawDown: true }, "cpe_unreachable", since + 60_000), { watch: { sinceMs: since, sawDown: true }, seconds: 60 });
  });

  it("ends once the router is back after it was seen gone", () => {
    assert.equal(rebootView({ sinceMs: since, sawDown: true }, "polling", since + 70_000), null);
  });
});

describe("lockWatchView", () => {
  const now = Date.parse("2026-11-29T10:00:00.000Z");
  const status = (watch: SelfHealStatus["lockRollback"]["watch"]): SelfHealStatus => ({
    lockRollback: { afterMin: 10, watch },
    reconnect: { afterMin: null, redialsLast24h: 0, maxPer24h: 4, nextAllowedAtIso: null, wanDownSinceIso: null },
  });

  it("says nothing without a lock being watched", () => {
    assert.equal(lockWatchView(null, now), null);
    assert.equal(lockWatchView(status(null), now), null);
  });

  it("counts down to the deadline while the internet is not back", () => {
    assert.deepEqual(lockWatchView(status({ lockUpdatedAtIso: "2026-11-29T09:58:00.000Z", deadlineIso: "2026-11-29T10:08:00.500Z", wanUpSinceIso: null, undo: "unlock" }), now), {
      state: "watching",
      atMs: Date.parse("2026-11-29T10:08:00.500Z"),
      secondsLeft: 481,
      undo: "unlock",
    });
    // A watch that writes the setting from before the lock back says so
    assert.equal(lockWatchView(status({ lockUpdatedAtIso: "x", deadlineIso: "2026-11-29T10:03:00.000Z", wanUpSinceIso: null, undo: "restore" }), now)?.undo, "restore");
  });

  it("waits for the daemon after the deadline instead of promising an immediate rollback or a confirmed lock", () => {
    for (const since of [null, "2026-11-29T09:57:00.000Z"]) {
      const current = status({
        lockUpdatedAtIso: "2026-11-29T09:55:00.000Z", deadlineIso: "2026-11-29T09:59:00.000Z",
        wanUpSinceIso: since, undo: "restore",
        probe: { checkedAtIso: "2026-11-29T09:59:59.000Z", failures: since ? 0 : 1, pending: true },
      });
      assert.equal(lockWatchView(current, now)?.state, "pending");
      assert.equal(lockWatchView(current, now)?.undo, "restore");
    }
  });

  it("counts down to when the lock is kept once the internet is back, never below zero", () => {
    const view = lockWatchView(status({ lockUpdatedAtIso: "2026-11-29T09:58:00.000Z", deadlineIso: "2026-11-29T10:08:00.000Z", wanUpSinceIso: "2026-11-29T09:59:30.000Z", undo: "unlock" }), now);
    assert.deepEqual(view, { state: "confirming", atMs: Date.parse("2026-11-29T10:01:30.000Z"), secondsLeft: 90, undo: "unlock" });
    assert.equal(lockWatchView(status({ lockUpdatedAtIso: "x", deadlineIso: "2026-11-29T09:59:00.000Z", wanUpSinceIso: null, undo: "unlock" }), now)?.secondsLeft, 0);
    assert.equal(lockWatchView(status({ lockUpdatedAtIso: "x", deadlineIso: "not a time", wanUpSinceIso: null, undo: "unlock" }), now), null);
  });
});
