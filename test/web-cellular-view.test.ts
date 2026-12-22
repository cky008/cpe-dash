import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CellularSettingsSnapshot } from "../src/cellular.ts";
import { emptyRouterStatus } from "../src/router-status.ts";
import { SETTING_WRITE_SHOWN_MS, acceptedWrite, observeSetting } from "../src/write-effect.ts";
import { FIVE_G_KEYS, MODE_KEYS, VERDICT_KEYS, alertPercent, apnForm, apnInUse, apnTakesCredentials, apnUsesProfile, apnVerdict, cellularOpen, forgetWritten, isPin, isUssdCode, keepReadBack, limitBytes, limitFields, limitVerdict, modeChoices, modeVerdict, newestSwitch, operatorLine, operatorVerdict, pinOffer, roamingReading, roamingWrite, slotChoices, switchView } from "../web/src/core/cellular-view.ts";
import { CELLULAR_TEXT } from "../web/src/i18n/cellular.ts";

/**
 * What the control drawer shows of the cellular settings: which settings a router has, what a PIN
 * dialog may offer, and the checks on what was typed. Placeholder values only.
 */

const snapshot = (over: Partial<CellularSettingsSnapshot> = {}): CellularSettingsSnapshot => ({ capturedAtIso: "2026-11-12T00:00:00.000Z", capturedAtMs: 0, networkMode: null, simSlots: null, operator: null, apn: null, dataLimit: null, dataRoaming: null, ...over });
const withSim = (sim: Partial<NonNullable<ReturnType<typeof emptyRouterStatus>["sim"]>>) => ({ ...emptyRouterStatus(), sim: { state: "ready" as const, pinLockEnabled: null, pinAttemptsLeft: null, pukAttemptsLeft: null, slot: null, ...sim } });

describe("console: the cellular settings a router has", () => {
  it("shows the settings that are open, in one order", () => {
    assert.deepEqual(cellularOpen(["ussd", "reboot", "apn", "bandLock", "networkMode"]), ["networkMode", "apn", "ussd"]);
    assert.deepEqual(cellularOpen(["reboot", "mobileData"]), []);
  });

  it("offers the router's own modes, and names every mode in both languages", () => {
    assert.deepEqual(modeChoices(null), { current: null, options: [], fiveG: null });
    assert.deepEqual(modeChoices(snapshot({ networkMode: { current: "lte", options: ["auto", "lte"] } })), { current: "lte", options: ["auto", "lte"], fiveG: null });
    // The H165-383's 5G mode, apart from the mode; an empty list offers none
    const fiveGMode = { current: "nsa", options: ["sa", "nsa", "sa_nsa"] } as const;
    assert.deepEqual(modeChoices(snapshot({ networkMode: { current: "auto", options: ["auto"], fiveGMode: { ...fiveGMode, options: [...fiveGMode.options] } } })).fiveG, { current: "nsa", kept: null, options: ["sa", "nsa", "sa_nsa"] });
    assert.deepEqual(modeChoices(snapshot({ networkMode: { current: "lte", options: ["auto", "lte"], fiveGMode: { current: null, kept: "sa", options: ["sa", "nsa", "sa_nsa"] } } })).fiveG?.kept, "sa");
    assert.equal(modeChoices(snapshot({ networkMode: { current: "auto", options: ["auto"], fiveGMode: { current: null, options: [] } } })).fiveG, null);
    for (const key of [...Object.values(MODE_KEYS), ...Object.values(FIVE_G_KEYS)]) for (const locale of ["zh-CN", "en"] as const) assert.ok(CELLULAR_TEXT[locale][key].length > 0, key);
    assert.deepEqual(Object.keys(CELLULAR_TEXT.en).sort(), Object.keys(CELLULAR_TEXT["zh-CN"]).sort());
  });

  it("marks the slot the router's status says is in use", () => {
    const slots = [
      { kind: "physical", index: 1 },
      { kind: "embedded", index: 1 },
    ] as const;
    assert.deepEqual(slotChoices(snapshot({ simSlots: [...slots] }), withSim({ slot: { kind: "embedded", index: 1 } })), [
      { slot: slots[0], current: false },
      { slot: slots[1], current: true },
    ]);
    assert.deepEqual(slotChoices(snapshot(), null), []);
    assert.deepEqual(
      slotChoices(snapshot({ simSlots: [...slots] }), null).map((row) => row.current),
      [false, false]
    );
  });
});

describe("console: what was read, and what was not", () => {
  it("takes the newest report of a switch, and tells one nobody reported from one that is off", () => {
    assert.equal(newestSwitch(), null);
    assert.equal(newestSwitch(null, { value: null, atMs: 5 }, { value: undefined, atMs: 6 }), null);
    assert.equal(newestSwitch({ value: false, atMs: 5 }), false);
    // The H168-383's poll does not carry the roaming switch: the answer to the write counts against the read before it
    assert.equal(newestSwitch({ value: true, atMs: 10 }, { value: null, atMs: 12 }, { value: false, atMs: 10 }), true);
    // A later reading of the router takes over from what the write answered
    assert.equal(newestSwitch({ value: true, atMs: 10 }, { value: false, atMs: 11 }), false);
  });

  it("takes the roaming switch to be as old as its own last read, and as the rest without one", () => {
    assert.equal(roamingReading(null), null);
    assert.deepEqual(roamingReading(snapshot({ dataRoaming: true, capturedAtMs: 10 })), { value: true, atMs: 10 });
    const reread = roamingReading(snapshot({ dataRoaming: true, capturedAtMs: 10, readAtMs: { dataRoaming: 30 } }));
    assert.deepEqual(reread, { value: true, atMs: 30 });
    // Newer than a poll from between the two reads
    assert.equal(newestSwitch({ value: false, atMs: 20 }, reread), true);
  });

  it("forgets the value from before a write that was not read back, and keeps what the router offers", () => {
    const read = snapshot({
      networkMode: { current: "auto", options: ["auto", "lte"], fiveGMode: { current: "sa", kept: "sa", options: ["sa", "nsa"] } },
      operator: { selection: "auto", plmn: null },
      apn: { mode: "auto", apn: "internet", ipType: null, auth: null, hasUsername: null },
      dataLimit: { enabled: false, bytes: null, alertPercent: null },
      dataRoaming: false,
    });
    assert.deepEqual(forgetWritten(read, "networkMode"), { ...read, networkMode: { current: null, options: ["auto", "lte"], fiveGMode: { current: null, options: ["sa", "nsa"] } } });
    assert.deepEqual(forgetWritten(snapshot({ networkMode: { current: "auto", options: ["auto"] } }), "networkMode")?.networkMode, { current: null, options: ["auto"] });
    assert.deepEqual(forgetWritten(read, "operatorSelect"), { ...read, operator: null });
    assert.deepEqual(forgetWritten(read, "apn"), { ...read, apn: null });
    assert.deepEqual(forgetWritten(read, "dataLimit"), { ...read, dataLimit: null });
    assert.equal(forgetWritten(read, "trafficReset"), read);
    assert.equal(forgetWritten(null, "networkMode"), null);
  });

  it("does not call an access point the router says nothing about automatic", () => {
    const view = { mode: null, apn: null, ipType: null, auth: null, hasUsername: null };
    assert.equal(apnInUse(null), null);
    assert.equal(apnInUse(view), null);
    assert.deepEqual(apnInUse({ ...view, apn: "internet" }), { kind: "named", apn: "internet" });
    assert.deepEqual(apnInUse({ ...view, mode: "auto", apn: "internet" }), { kind: "auto" });
    assert.deepEqual(apnInUse({ ...view, mode: "manual", apn: "example.apn" }), { kind: "named", apn: "example.apn" });
    assert.deepEqual(apnInUse({ ...view, mode: "manual" }), { kind: "manual" });
  });
});

describe("console: what a write is said to have done", () => {
  it("leaves a switch between on and off until something is read after its write", () => {
    const sent = acceptedWrite("dataRoaming", true, false, 100);
    // Not read back: the value asked for is not shown, nor is the one from before
    const waiting = roamingWrite({ ...sent, missedRead: "failed" });
    assert.deepEqual(waiting, { requested: true, observed: null, atMs: 100 });
    assert.deepEqual(switchView(waiting, { value: false, atMs: 90 }, { value: null, atMs: 120 }), { on: null, verdict: "unread" });
    assert.deepEqual(switchView(waiting, { value: true, atMs: 120 }), { on: true, verdict: "checked" });
    assert.deepEqual(switchView(waiting, { value: false, atMs: 120 }), { on: false, verdict: "differs" });
    // Without a write there is nothing to check
    assert.deepEqual(switchView(null, { value: false, atMs: 90 }), { on: false, verdict: null });
    assert.deepEqual(switchView(null), { on: null, verdict: null });
  });

  it("shows what a write's own session read, and keeps a later change apart from it", () => {
    const sent = acceptedWrite("dataRoaming", true, false, 100);
    assert.deepEqual(switchView(roamingWrite(observeSetting(sent, true, 101)), { value: false, atMs: 90 }), { on: true, verdict: "checked" });
    assert.deepEqual(switchView(roamingWrite(observeSetting(sent, false, 101)), { value: false, atMs: 90 }), { on: false, verdict: "differs" });
    // Read as asked, then switched off by somebody else: shown, without blaming the write
    assert.deepEqual(switchView(roamingWrite(observeSetting(sent, true, 101)), { value: false, atMs: 200 }), { on: false, verdict: null });
    // Nobody looked for a long while: another value then says little about the write
    assert.deepEqual(switchView(roamingWrite(sent), { value: false, atMs: 101 + SETTING_WRITE_SHOWN_MS }), { on: false, verdict: null });
  });

  it("calls a mode or an operator changed only where one was read back as asked", () => {
    const mode = (current: "auto" | "lte" | null, fiveG?: "sa" | "nsa") => snapshot({ networkMode: { current, options: ["auto", "lte"], ...(fiveG ? { fiveGMode: { current: fiveG, options: ["sa", "nsa"] } } : {}) } });
    assert.deepEqual([modeVerdict({ mode: "lte" }, "match", null), modeVerdict({ mode: "lte" }, "mismatch", null), modeVerdict({ mode: "lte" }, "unknown", mode(null)), modeVerdict({ mode: "lte" }, "accepted", null)], ["checked", "differs", "unread", "unread"]);
    // The read of all the settings came later than the write's own
    assert.deepEqual([modeVerdict({ mode: "lte" }, "unknown", mode("lte")), modeVerdict({ mode: "lte" }, "match", mode("auto"))], ["checked", "differs"]);
    assert.deepEqual([modeVerdict({ mode: "auto", fiveGMode: "sa" }, "match", mode("auto", "sa")), modeVerdict({ mode: "auto", fiveGMode: "sa" }, "match", mode("auto", "nsa")), modeVerdict({ mode: "auto", fiveGMode: "sa" }, "unknown", mode("auto"))], ["checked", "differs", "unread"]);
    const operator = (selection: "auto" | "manual" | null, plmn: string | null = null) => snapshot({ operator: { selection, plmn } });
    const manual = { mode: "manual", plmn: "00101", rat: null } as const;
    assert.deepEqual([operatorVerdict({ mode: "auto" }, "unknown", operator("auto")), operatorVerdict({ mode: "auto" }, "match", operator("manual")), operatorVerdict(manual, "unknown", operator("manual", "00101"))], ["checked", "differs", "checked"]);
    // The code of the network it is still on settles nothing
    assert.deepEqual([operatorVerdict(manual, "match", operator("manual", "99999")), operatorVerdict(manual, "match", operator("manual"))], ["unread", "checked"]);
    assert.deepEqual([operatorVerdict(manual, "unknown", operator("manual", "99999")), operatorVerdict(manual, "match", operator(null)), operatorVerdict(manual, "unknown", null)], ["unread", "checked", "unread"]);
  });

  it("checks an access point and a data limit against the settings read after them", () => {
    const apn = (mode: "auto" | "manual" | null, name: string | null = null) => snapshot({ apn: { mode, apn: name, ipType: null, auth: null, hasUsername: null } });
    const named = { mode: "manual", apn: "example.apn" } as const;
    assert.deepEqual([apnVerdict(named, null), apnVerdict(named, apn(null)), apnVerdict(named, apn("manual")), apnVerdict(named, apn("manual", "Example.APN")), apnVerdict(named, apn("manual", "internet")), apnVerdict({ mode: "auto" }, apn("auto")), apnVerdict({ mode: "auto" }, apn("manual"))], ["unread", "unread", "unread", "checked", "differs", "checked", "differs"]);
    const limit = (enabled: boolean | null, bytes: number | null = null, alertPercent: number | null = null) => snapshot({ dataLimit: { enabled, bytes, alertPercent } });
    const on = { enabled: true, bytes: 1024 ** 3, alertPercent: 80 };
    assert.deepEqual([limitVerdict(on, null), limitVerdict(on, limit(null)), limitVerdict(on, limit(true)), limitVerdict(on, limit(false)), limitVerdict(on, limit(true, 1024 ** 3)), limitVerdict(on, limit(true, 1024 ** 3, 90)), limitVerdict(on, limit(true, 1024 ** 2, 80)), limitVerdict({ enabled: false, bytes: null, alertPercent: null }, limit(false, 5))], ["unread", "unread", "unread", "differs", "checked", "differs", "differs", "checked"]);
    for (const key of Object.values(VERDICT_KEYS)) for (const locale of ["zh-CN", "en"] as const) assert.ok(CELLULAR_TEXT[locale][key].length > 0, key);
  });

  it("keeps what a write's own session read when the read after it did not come", () => {
    const read = snapshot({ networkMode: { current: "auto", options: ["auto", "lte"], fiveGMode: { current: "sa", options: ["sa", "nsa"] } }, operator: { selection: "auto", plmn: null } });
    assert.deepEqual(keepReadBack(read, { mode: "lte" })?.networkMode, { current: "lte", options: ["auto", "lte"], fiveGMode: { current: null, options: ["sa", "nsa"] } });
    assert.deepEqual(keepReadBack(read, { operator: { mode: "manual", plmn: "00101", rat: null } })?.operator, { selection: "manual", plmn: null }, "the code asked for is not one that was read");
    assert.deepEqual(keepReadBack(read, { operator: { mode: "auto" } })?.operator, { selection: "auto", plmn: null });
    assert.equal(keepReadBack(snapshot(), { mode: "lte" })?.networkMode, null);
    assert.equal(keepReadBack(null, { mode: "lte" }), null);
  });
});

describe("console: what a PIN dialog may offer", () => {
  it("offers a PIN only with more than one attempt reported, and never a PUK", () => {
    assert.deepEqual(pinOffer(withSim({ state: "pin_required", pinAttemptsLeft: 3 })), { kind: "enter", attemptsLeft: 3, lockEnabled: null });
    assert.deepEqual(pinOffer(withSim({ pinAttemptsLeft: 2, pinLockEnabled: true })), { kind: "lock", attemptsLeft: 2, lockEnabled: true });
    assert.deepEqual(pinOffer(withSim({ state: "pin_required", pinAttemptsLeft: 1 })), { kind: "none", reason: "last_attempt" });
    assert.deepEqual(pinOffer(withSim({ state: "pin_required", pinAttemptsLeft: 0 })), { kind: "none", reason: "none_left" });
    assert.deepEqual(pinOffer(withSim({ state: "pin_required" })), { kind: "none", reason: "unknown" });
    assert.deepEqual(pinOffer(withSim({ state: "puk_required", pinAttemptsLeft: 3 })), { kind: "none", reason: "puk" });
    assert.deepEqual(pinOffer(withSim({ state: "absent", pinAttemptsLeft: 3 })), { kind: "none", reason: "no_card" });
    assert.deepEqual(pinOffer(null), { kind: "none", reason: "no_card" });
    for (const reason of ["unknown", "last_attempt", "none_left", "puk", "no_card"] as const) assert.ok(CELLULAR_TEXT.en[`pin_none_${reason}`]);
    assert.deepEqual([isPin("0000"), isPin("12345678"), isPin("123"), isPin("123456789"), isPin("12a4")], [true, true, false, false, false]);
  });
});

describe("console: checking what was typed", () => {
  it("turns a typed limit into whole megabytes within what the router keeps", () => {
    assert.equal(limitBytes("20", "GB"), 20 * 1024 ** 3);
    assert.equal(limitBytes("1.5", "GB"), 1536 * 1024 ** 2);
    assert.equal(limitBytes("500", "MB"), 500 * 1024 ** 2);
    assert.deepEqual([limitBytes("0", "MB"), limitBytes("", "GB"), limitBytes("abc", "GB"), limitBytes("9999999", "GB"), limitBytes("1.234", "GB")], [null, null, null, null, null]);
    assert.deepEqual(limitFields(20 * 1024 ** 3), { amount: "20", unit: "GB" });
    assert.deepEqual(limitFields(500 * 1024 ** 2), { amount: "500", unit: "MB" });
    assert.deepEqual([limitFields(null), limitFields(0)], [{ amount: "", unit: "GB" }, { amount: "", unit: "GB" }]);
    assert.deepEqual([alertPercent("80"), alertPercent(" "), alertPercent("0"), alertPercent("101"), alertPercent("8x")], [80, null, undefined, undefined, undefined]);
  });

  it("checks an access point before it is sent, by the daemon's own rules", () => {
    const ok = { apn: "example.apn", auth: "none", username: "", password: "" } as const;
    assert.equal(apnForm(ok), "ok");
    assert.equal(apnForm({ ...ok, apn: "bad apn" }), "apn");
    assert.equal(apnForm({ ...ok, apn: "" }), "apn");
    assert.equal(apnForm({ ...ok, username: "demo-user" }), "credentials", "a user name needs an authentication mode");
    assert.equal(apnForm({ ...ok, auth: "pap", username: "demo-user", password: "demo-pass" }), "ok");
    assert.equal(apnForm({ ...ok, auth: "chap", username: "demo user" }), "credentials");
    assert.deepEqual([apnUsesProfile("zte-goform"), apnUsesProfile("zte-zwrt"), apnUsesProfile("openwrt"), apnUsesProfile(null)], [true, true, false, false]);
    assert.deepEqual([apnTakesCredentials("openwrt"), apnTakesCredentials("zte-goform"), apnTakesCredentials(null)], [false, true, true]);
  });

  it("takes a USSD code of digits, stars and hashes, and describes a scan row", () => {
    assert.deepEqual([isUssdCode("*100#"), isUssdCode("1"), isUssdCode(""), isUssdCode("*100# "), isUssdCode("call me")], [true, true, false, false, false]);
    assert.deepEqual(operatorLine({ plmn: "27202", name: "Three", rat: "4G", state: "available" }), { name: "Three", detail: "27202 · 4G", selectable: true });
    assert.deepEqual(operatorLine({ plmn: "27203", name: null, rat: null, state: "forbidden" }), { name: "27203", detail: "", selectable: false });
  });
});
