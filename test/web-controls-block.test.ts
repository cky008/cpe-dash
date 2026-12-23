import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccessControlSnapshot, AvoidanceBroadcastPayload, GlobalTelemetrySnapshot, RouterSettingsSnapshot, SchedulerStatusSnapshot } from "../src/api-contract.ts";
import { REDIAL_SHOWN_MS, REDIAL_WINDOW_MS, acceptedRedial, acceptedWrite, observeSetting } from "../src/write-effect.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";
import { agedRedial, controlsBlock, firewallActivation, notReadText, mobileDataUnsure, redialNote, redialSeen, settingWriteNote, shownRedial, activatesUnseen } from "../web/src/core/controls-block.ts";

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

describe("firewallActivation", () => {
  const off = { mainSwitch: true, ipFilterSwitch: false, wanPortPingSwitch: false, macFilterSwitch: false, urlFilterSwitch: false };
  const gate = (features: Record<string, string> = { firewallMacFilter: "enabled" }, lanSections: string[] = []) => ({ device: { model: "H168-383", features, lanSections } }) as unknown as SchedulerStatusSnapshot;
  const row = (last: string, active = true) => ({ macAddress: `02:00:5E:10:00:${last}`, name: "", active });
  const list = (policy: "allow" | "deny", entries = [row("03"), row("04"), row("05", false)]) =>
    ({ routerRevision: "router", firewallMacFilter: { policy, entries, revision: "list", mainSwitch: true, macFilterSwitch: false } }) as unknown as AccessControlSnapshot;
  const reviewed = { expectedRouter: "router", expectedRevision: "list" };

  it("carries the list it read, and says how many saved entries take effect", () => {
    assert.deepEqual(firewallActivation("macFilterSwitch", off, list("deny"), gate()), { reviewed, note: { key: "ctl.fw_list_deny", count: 2 } }, "the entry that is off stays off");
    assert.deepEqual(firewallActivation("macFilterSwitch", off, list("allow", []), gate()).note, { key: "ctl.fw_list_allow", count: 0 }, "an empty allow list cuts everyone off");
    assert.deepEqual(firewallActivation("macFilterSwitch", off, list("deny", []), gate()), { reviewed, note: null });
    assert.deepEqual(firewallActivation("mainSwitch", { ...off, mainSwitch: false, macFilterSwitch: true }, list("deny"), gate()).note, { key: "ctl.fw_list_deny", count: 2 });
    // The other of the two still off: nothing takes effect yet
    assert.deepEqual(firewallActivation("mainSwitch", { ...off, mainSwitch: false }, list("deny"), gate()), { reviewed, note: null });
    assert.deepEqual(firewallActivation("macFilterSwitch", { ...off, mainSwitch: false }, list("deny"), gate()), { reviewed, note: null });
  });

  it("carries nothing where the list was not read or its write is closed, and still says what it read", () => {
    const counted = { reviewed: null, note: { key: "ctl.fw_list_deny", count: 2 } };
    for (const state of ["disabled", "unsupported", "unknown", "not_implemented"]) assert.deepEqual(firewallActivation("macFilterSwitch", off, list("deny"), gate({ firewallMacFilter: state })), counted, state);
    const unread = { reviewed: null, note: { key: "ctl.fw_list_unread", count: 0 } };
    assert.deepEqual(firewallActivation("macFilterSwitch", off, null, gate()), unread);
    assert.deepEqual(firewallActivation("macFilterSwitch", off, { ...list("deny"), firewallMacFilter: null }, gate()), unread);
    // The console does not know whether the daemon checks the list, so no sentence claims either
    for (const text of [zhCN, en]) for (const key of ["ctl.fw_list_unread", "ctl.fw_list_deny", "ctl.fw_list_allow"] as const) assert.doesNotMatch(text[key], /检查|check/i);
  });

  it("speaks of lists the router may hide for either filter, and for the firewall only over one that is on", () => {
    for (const key of ["ipFilterSwitch", "urlFilterSwitch"] as const) {
      assert.equal(activatesUnseen(key, off), true);
      assert.equal(activatesUnseen("mainSwitch", { ...off, mainSwitch: false, [key]: true }), true);
    }
    for (const key of ["mainSwitch", "macFilterSwitch", "wanPortPingSwitch"] as const) assert.equal(activatesUnseen(key, { ...off, macFilterSwitch: true }), false, key);
  });

  it("does not let a closed IP or domain filter write keep the firewall itself from being turned on", () => {
    const main = { ...off, mainSwitch: false, macFilterSwitch: true, ipFilterSwitch: true };
    assert.equal(firewallActivation("mainSwitch", main, list("deny"), gate({ firewallMacFilter: "enabled", ipFilter: "disabled" }, ["ipFilter"])).reviewed, null);
    assert.deepEqual(firewallActivation("mainSwitch", main, list("deny"), gate({ firewallMacFilter: "enabled", ipFilter: "enabled" }, ["ipFilter"])).reviewed, reviewed);
    assert.equal(firewallActivation("mainSwitch", { ...main, urlFilterSwitch: true }, list("deny"), gate({ firewallMacFilter: "enabled", ipFilter: "enabled" }, ["ipFilter"])).reviewed, null);
  });
});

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

describe("what is said when the router could not be read before a change", () => {
  it("gives the reason the daemon stands back for, and a plain line when it names none", () => {
    assert.equal(notReadText(scheduler(), yielded), "err.yielded");
    assert.equal(notReadText(scheduler({ paused: true }), free), "ctl.blocked_paused");
    assert.equal(notReadText(scheduler({ tripped: true }), free), "err.breaker");
    assert.equal(notReadText(scheduler(), free), "ctl.not_read");
    assert.equal(notReadText(null, null), "ctl.not_read");
    for (const texts of [en, zhCN]) assert.ok(texts["ctl.not_read"].length > 10);
  });
});

describe("what the drawer says of a setting's last write", () => {
  const T = 1_000_000;
  const write = acceptedWrite("mloEnable", false, true, T);

  it("calls an unread one submitted, says how the last try to read went, and offers a read", () => {
    assert.deepEqual(settingWriteNote(write), { key: "ctl.write_unread", tone: "pending", check: true, otherSession: false });
    assert.equal(settingWriteNote({ ...write, missedRead: "failed" }).key, "ctl.write_missed");
    assert.equal(settingWriteNote({ ...write, missedRead: "skipped" }).key, "ctl.write_skipped");
  });

  it("goes by the reading once there is one, and offers another only where the earlier value still stands", () => {
    const confirmed = observeSetting(write, false, T + 5);
    assert.deepEqual(settingWriteNote(confirmed), { key: "ctl.write_confirmed", atMs: T + 5, tone: "ok", check: false, otherSession: false });
    assert.deepEqual(settingWriteNote(observeSetting({ ...write, otherSession: true }, true, T + 6)), { key: "ctl.write_unchanged", atMs: T + 6, tone: "warn", check: true, otherSession: true });
    assert.deepEqual([settingWriteNote(observeSetting(confirmed, true, T + 9))].map((n) => [n.key, n.check]), [["ctl.write_changed_later", false]]);
    // A read-back that only said "another value": the time of its own session
    assert.deepEqual(settingWriteNote({ ...write, state: "differs" }), { key: "ctl.write_differs", atMs: T, tone: "warn", check: true, otherSession: false });
  });

  it("offers mobile data both ways while its state is not known", () => {
    const settings = (...writes: Array<ReturnType<typeof acceptedWrite>>): RouterSettingsSnapshot => ({ mobileDataEnabled: true, writes }) as unknown as RouterSettingsSnapshot;
    const off = acceptedWrite("mobileDataEnabled", false, true, T);
    assert.deepEqual([mobileDataUnsure(null), mobileDataUnsure(settings(off)), mobileDataUnsure(settings(write)), mobileDataUnsure(settings(observeSetting(off, false, T + 1)))], [true, true, false, false]);
    assert.equal(mobileDataUnsure({ mobileDataEnabled: true } as RouterSettingsSnapshot), false);
  });
});

describe("what the drawer says of a redial", () => {
  const T = 1_000_000;
  const asked = acceptedRedial("request", T, null);
  const polled = (capturedAtMs: number, redial?: typeof asked): GlobalTelemetrySnapshot => ({ capturedAtMs, ...(redial ? { redial } : {}) }) as GlobalTelemetrySnapshot;

  it("never takes accepted for done: a drop, a return and no evidence each have their own words", () => {
    assert.deepEqual(redialNote(asked), { key: "ctl.redial_watching", tone: "pending", selfHeal: false });
    assert.deepEqual(redialNote({ ...asked, effect: "observed", wan: "down" }), { key: "ctl.redial_down", tone: "warn", selfHeal: false });
    assert.deepEqual(redialNote({ ...asked, effect: "observed", wan: "up", recoveredAtMs: T + 9 }), { key: "ctl.redial_back", atMs: T + 9, tone: "ok", selfHeal: false });
    const reasons = (["still_connected", "no_sample", "no_evidence", "other_change"] as const).map((reason) => redialNote({ ...asked, effect: "unconfirmed", reason }).key);
    assert.deepEqual(reasons, ["ctl.redial_still", "ctl.redial_no_sample", "ctl.redial_no_evidence", "ctl.redial_other"]);
  });

  it("says apart from the effect whether the connection is up, and whether self-healing sent the redial", () => {
    const polled = { ...asked, source: "self_heal", interruption: "already_down", samples: 2, lastSampleAtMs: T + 9 } as const;
    assert.deepEqual(redialNote({ ...polled, wan: "down" }).link, { key: "ctl.redial_now_down", atMs: T + 9, tone: "pending" });
    const back = redialNote({ ...polled, wan: "up", recoveredAtMs: T + 5, effect: "unconfirmed", reason: "no_evidence" });
    assert.deepEqual(back, { key: "ctl.redial_no_evidence", tone: "warn", selfHeal: true, link: { key: "ctl.redial_now_up", atMs: T + 5, tone: "warn" } });
    assert.equal(redialNote({ ...polled, wan: "up", effect: "unconfirmed", reason: "still_connected" }).link, undefined);
  });

  it("ends the watch by the page's own clock when no poll arrives, counted from when the page first saw it", () => {
    // This page's clock stands an hour ahead of the daemon's
    const now = T + 3_600_000;
    const seen = redialSeen(asked, null, now);
    assert.equal(redialSeen(asked, seen, now + 5_000), seen);
    assert.equal(agedRedial(asked, seen, now + REDIAL_WINDOW_MS - 1)?.effect, "watching");
    const over = agedRedial(asked, seen, now + REDIAL_WINDOW_MS);
    assert.deepEqual([over?.effect, over?.reason], ["unconfirmed", "no_sample"]);
    assert.equal(agedRedial(asked, seen, now + REDIAL_SHOWN_MS + 1), null, "not for ever");
    assert.equal(redialSeen({ ...asked, requestedAtMs: T + 1 }, seen, now + 9).atMs, now + 9, "another redial has its own time");
  });

  it("shows the reply until a poll from after it arrives, then only what the polls say", () => {
    assert.equal(shownRedial(null, null), null);
    assert.equal(shownRedial(polled(T - 1), asked), asked);
    const newer = { ...asked, samples: 1 };
    assert.equal(shownRedial(polled(T + 5, newer), asked), newer);
    assert.equal(shownRedial(polled(T + 5), asked), null, "dropped by the polls once it is old");
    const earlier = acceptedRedial("self_heal", T - 100, null);
    assert.equal(shownRedial(polled(T - 1, earlier), asked), asked, "an earlier redial does not stand in for this one");
  });
});
