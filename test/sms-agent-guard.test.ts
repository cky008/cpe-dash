import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentSmsGuard, AgentSmsRefusal } from "../src/sms/agent-guard.ts";

describe("AgentSmsGuard: the send policy and budget agents and tokens share", () => {
  const known = new Set(["+353830000001", "+353830000002"]);

  it("refuses any recipient the owner never saved or messaged under `known`, and none under `any`", () => {
    let policy: "known" | "any" = "known";
    const guard = new AgentSmsGuard({ knowsRecipient: (p) => known.has(p), sendPolicy: () => policy, sendLimitPerHour: 10 });
    assert.throws(
      () => guard.admit(["+353830000001", "+353830000009"]),
      (err: unknown) => err instanceof AgentSmsRefusal && err.code === "RECIPIENT_NOT_ALLOWED" && err.statusCode === 403
    );
    // Refused before taking a slot: the full budget is still there
    for (let i = 0; i < 10; i += 1) guard.admit(["+353830000001"]);
    policy = "any";
    assert.equal(guard.sendPolicy, "any");
    assert.throws(() => guard.admit(["+353830000009"]), (err: unknown) => err instanceof AgentSmsRefusal && err.code === "SMS_RATE_LIMITED" && err.statusCode === 429);
  });

  it("counts one slot per recipient, frees slots after an hour, and refunds a reservation once", () => {
    let now = 1_000_000;
    const guard = new AgentSmsGuard({ knowsRecipient: () => true, sendPolicy: "known", sendLimitPerHour: 3, now: () => now });
    assert.equal(guard.sendLimitPerHour, 3);
    const two = guard.admit(["+353830000001", "+353830000002"]);
    assert.throws(() => guard.admit(["+353830000001", "+353830000002"]), /3 per hour/);
    two.refund();
    two.refund();
    const three = guard.admit(["+353830000001", "+353830000002", "+353830000001"]);
    assert.throws(() => guard.admit(["+353830000001"]), AgentSmsRefusal);
    now += 3_600_000;
    guard.admit(["+353830000001"]);
    three.refund(); // slots that already aged out are not handed back twice
    guard.admit(["+353830000001", "+353830000002"]);
    assert.throws(() => guard.admit(["+353830000001"]), AgentSmsRefusal);
  });

  it("sends nothing at all with a budget of 0", () => {
    const guard = new AgentSmsGuard({ knowsRecipient: () => true, sendPolicy: "any", sendLimitPerHour: () => 0 });
    assert.throws(() => guard.admit(["+353830000001"]), /0 per hour/);
  });
});
