import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccessControlSnapshot } from "../src/access-control.ts";
import { type AccessTiming, checkScheduledList, inAccessWindow, nativeWindow, parseAccessPlan, temporaryActive } from "../src/access-schedule.ts";

const macAddress = "02:00:5E:10:00:01";
const other = "00:00:5E:00:53:01";
const pause = { action: "create", layer: "firewall", policy: "deny", macAddress, kind: "pause", minutes: 60 } as const;
const bedtime = { kind: "bedtime", weekMask: "1000001", startTime: "22:30", endTime: "06:30" } as const;
const access = (): AccessControlSnapshot => ({
  capturedAtIso: "", capturedAtMs: 1,
  wifiMacFilter: { enabled: true, policy: "allow", maxEntries: 4, allowList: [{ macAddress, name: "Example" }, { macAddress: other, name: "" }], denyList: [] },
  firewallMacFilter: { policy: "deny", entries: [], maxEntries: 4, mainSwitch: true, macFilterSwitch: true },
  timeRules: { supported: true, maxRules: 16, rules: [] },
});

describe("time-limited device access", () => {
  it("accepts a bounded timer or one weekly window, never a caller's permission or restore state", () => {
    assert.deepEqual(parseAccessPlan(pause), { action: "create", layer: "firewall", macAddress, policy: "deny", timing: { kind: "pause", minutes: 60 } });
    const weekly = { action: "create", policy: "allow", layer: "wifi", macAddress, ...bedtime };
    assert.deepEqual(parseAccessPlan(weekly), { action: "create", layer: "wifi", macAddress, policy: "allow", timing: bedtime });
    for (const extra of [{ minutes: -1 }, { minutes: 1441 }, { minutes: 1.5 }, { minutes: "60" }, { requesterIp: "" },
      { layer: "other" }, { policy: "off" }, { kind: "weekly" }, { macAddress: "" }, { applied: true }]) {
      assert.throws(() => parseAccessPlan({ ...pause, ...extra }));
    }
    for (const extra of [{ weekMask: "0000000" }, { weekMask: "1" }, { startTime: "06:30" }, { startTime: "24:00" }, { endTime: "08:65" }]) {
      assert.throws(() => parseAccessPlan({ ...weekly, ...extra }));
    }
    const id = "e".repeat(32);
    assert.deepEqual(parseAccessPlan({ action: "cancel", id }), { action: "cancel", id });
    assert.throws(() => parseAccessPlan({ action: "forget", id: "../" }));
    assert.throws(() => parseAccessPlan({ action: "cancel", id, macAddress }));
  });

  it("uses the starting weekday through midnight, wraps Sunday and never counts the end minute", () => {
    const at = (date: number, hour: number, minute: number) => new Date(2026, 0, date, hour, minute).getTime();
    for (const [d, h, m, inside] of [[4, 22, 29, false], [4, 22, 30, true], [5, 5, 0, true], [5, 6, 30, false],
      [5, 23, 30, true], [6, 6, 29, true], [6, 23, 0, false], [7, 1, 0, false]] as const) {
      assert.equal(inAccessWindow(bedtime, at(d, h, m)), inside);
      assert.equal(temporaryActive(bedtime, 0, at(d, h, m)), inside);
      assert.equal(temporaryActive({ ...bedtime, kind: "online" }, 0, at(d, h, m)), !inside);
    }
    assert.equal(inAccessWindow({ ...bedtime, startTime: "18:00", endTime: "21:00" }, at(5, 18, 30)), true);
    assert.equal(inAccessWindow({ ...bedtime, startTime: "18:00", endTime: "21:00" }, at(6, 18, 30)), false);
  });

  it("does not start early after a clock rewind, and a one-hour action expires by elapsed time", () => {
    for (const kind of ["pause", "grant"] as const) {
      const t: AccessTiming = { kind, minutes: 60 };
      assert.equal(temporaryActive(t, 100, 99), false);
      assert.equal(temporaryActive(t, 100, 100), true);
      assert.equal(temporaryActive(t, 100, 3_600_099), true);
      assert.equal(temporaryActive(t, 100, 3_600_100), false);
    }
  });

  it("prefers native online windows and translates a daily bedtime only when one router rule means the same thing", () => {
    const online = { ...bedtime, kind: "online" as const };
    assert.deepEqual(nativeWindow(online), { startTime: "22:30", endTime: "06:30", weekMask: "1000001" });
    assert.deepEqual(nativeWindow({ ...bedtime, weekMask: "1111111" }), { startTime: "06:30", endTime: "22:30", weekMask: "1111111" });
    assert.equal(nativeWindow(bedtime), null);
    assert.equal(nativeWindow({ ...online, endTime: "00:00" }), null);
    assert.equal(nativeWindow({ ...online, startTime: "22:31" }), null);
    assert.equal(nativeWindow({ kind: "pause", minutes: 60 }), null);
  });

  it("never substitutes a local timer for a native window, a failed read or an existing native rule", () => {
    const snap = access();
    const local = { ...pause, timing: { ...bedtime, kind: "online" as const } };
    assert.throws(() => checkScheduledList(snap, local), /router.*window/i);
    snap.timeRules.rules.push({ id: "1", enabled: true, devices: [{ macAddress, name: "" }], ...bedtime });
    assert.throws(() => checkScheduledList(snap, { ...pause, timing: bedtime }), /time rule/i);
    snap.timeRules = { supported: false, maxRules: 0, rules: [] };
    assert.throws(() => checkScheduledList(snap, local));
    snap.timeRules.knownAbsent = true;
    assert.deepEqual(checkScheduledList(snap, local), { blocked: false, name: "" });
  });

  it("uses just an active list, refuses changed modes, dormant rows or conflicting restrictions", () => {
    const snap = access();
    const local = { ...pause, timing: bedtime };
    assert.deepEqual(checkScheduledList(snap, local), { blocked: false, name: "" });
    snap.firewallMacFilter!.entries = [{ macAddress, active: false }];
    assert.throws(() => checkScheduledList(snap, local));
    snap.firewallMacFilter!.entries[0]!.active = true;
    assert.deepEqual(checkScheduledList(snap, local), { blocked: true, name: "" });
    const wifi = { ...local, layer: "wifi" as const, policy: "allow" as const };
    assert.throws(() => checkScheduledList(snap, wifi));
    snap.firewallMacFilter!.mainSwitch = false;
    assert.throws(() => checkScheduledList(snap, local));
    snap.firewallMacFilter!.mainSwitch = true;
    snap.firewallMacFilter!.entries = [];
    assert.deepEqual(checkScheduledList(snap, wifi), { blocked: false, name: "Example" });
    snap.wifiMacFilter.enabled = false;
    assert.throws(() => checkScheduledList(snap, wifi));
    snap.wifiMacFilter.enabled = true;
    snap.wifiMacFilter.policy = "deny";
    assert.throws(() => checkScheduledList(snap, wifi));
  });
});
