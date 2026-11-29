import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AvoidanceBroadcastPayload, SchedulerStatusSnapshot } from "../src/api-contract.ts";
import { controlsBlock } from "../web/src/core/controls-block.ts";

interface Flags {
  tripped?: boolean;
  standby?: boolean;
  paused?: boolean;
  unreachable?: boolean;
}

/** The fields the drawer reads, the rest left out on purpose. */
const scheduler = (flags: Flags = {}): SchedulerStatusSnapshot =>
  ({
    mode: flags.unreachable ? "cpe_unreachable" : "polling",
    circuitBreaker: { tripped: flags.tripped === true },
    peerStandby: { active: flags.standby === true },
    pause: { active: flags.paused === true },
  }) as unknown as SchedulerStatusSnapshot;

const yielded = { active: true } as unknown as AvoidanceBroadcastPayload;
const free = { active: false } as unknown as AvoidanceBroadcastPayload;

describe("controlsBlock", () => {
  it("blocks nothing while the daemon may write, or before it reports", () => {
    assert.equal(controlsBlock(scheduler(), free), null);
    assert.equal(controlsBlock(null, null), null);
  });

  it("names each reason the daemon would refuse a write for", () => {
    assert.equal(controlsBlock(scheduler({ tripped: true }), free), "breaker");
    assert.equal(controlsBlock(scheduler({ standby: true }), free), "peer_standby");
    assert.equal(controlsBlock(scheduler({ paused: true }), free), "paused");
    assert.equal(controlsBlock(scheduler(), yielded), "yielded");
    assert.equal(controlsBlock(scheduler({ unreachable: true }), null), "unreachable");
  });

  it("gives the first that holds when several do", () => {
    assert.equal(controlsBlock(scheduler({ tripped: true, paused: true, unreachable: true }), yielded), "breaker");
    assert.equal(controlsBlock(scheduler({ paused: true, unreachable: true }), yielded), "paused");
    assert.equal(controlsBlock(scheduler({ unreachable: true }), yielded), "yielded");
  });
});
