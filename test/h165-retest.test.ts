import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { queryFengSui, assessReports, liveReadings, readReportText, safeOrigin, localizedOutput } from "../issue-tests/71/retest-h165.ts";

import { DEVICE_FEATURES, FEATURES } from "../src/features.ts";

const time = (minutes: number): string => new Date(Date.UTC(2026, 11, 1, 12, minutes)).toISOString();
const report = (minute: number, writes: unknown[] = []) => ({
  identity: { model: "H165-383", softwareVersion: "4.4.0.1(H1600SP1C983)" }, fengsuiVersion: "1.11.1", generatedAtIso: time(minute),
  checks: [{ feature: "smsRead", result: "works" }, { feature: "simCard", result: "untested" }], writes,
});
const write = (minute: number, action: string, readback: string) => ({ atIso: time(minute), model: "H165-383", action, outcome: "applied", readback });
describe("H165-383 owner's retest script", () => {
  it("distinguishes fresh results from older writes, unfinished redials, untested SMS actions and another model", () => {
    const before = report(3);
    const after = report(8, [write(1, "sms_send", "match"), write(4, "reconnect_cellular", "pending"), write(5, "set_network_mode", "match"), write(6, "sms_mark_read", "mismatch")]);
    const results = assessReports(after, before);
    const untested = "not tested in this interval";
    assert.deepEqual(results.actions, {
      reconnect_cellular: "pending", set_network_mode: "match", sms_send: untested, sms_mark_read: "mismatch", sms_delete: untested,
      lock_band: untested, lock_cell: untested, unlock_rf_locks: untested, auto_unlock_rf_locks: untested, set_security_switches: untested,
      set_wifi7_mlo: untested, set_antenna_mode: untested, set_wifi_access: untested, manage_time_rule: untested,
      set_firewall_mac_filter: untested, set_device_nickname: untested, set_dhcp_reservation: untested,
      set_ip_filter: untested, set_domain_filter: untested, set_port_forwarding: untested, set_sip_alg: untested,
    });
    assert.equal(results.reads.smsRead, "works");
    assert.equal(assessReports(after).actions.sms_send, "match");
    assert.throws(() => assessReports(before, after));
    assert.throws(() => assessReports({ ...before, identity: { model: "H168-383" } }));
    assert.throws(() => assessReports(after, { ...before, identity: { model: "H165-383", softwareVersion: "other" } }));
  });
  it("covers every registered feature and keeps historical evidence separate from the current retest", () => {
    const prior = report(2);
    const latest = {
      ...report(7), checks: DEVICE_FEATURES.map(feature => ({ feature, access: FEATURES[feature].access, result: "works" })),
      writes: [
        { ...write(1, "lock_band", "match"), feature: "bandLock" },
        { ...write(5, "set_mobile_data", "mismatch"), feature: "mobileData" },
        { ...write(6, "set_mobile_data", "match"), feature: "mobileData" },
      ],
    };
    const summary = assessReports(latest, prior).features;
    assert.deepEqual(Object.keys(summary).sort(), [...DEVICE_FEATURES].sort());
    assert.equal(summary.bandLock, "not tested in this interval");
    assert.equal(summary.mobileData, "match");
    assert.deepEqual(assessReports(latest, prior).writeSequence.mobileData, ["mismatch", "match"]);
    assert.equal(summary.telemetry, "works");
    assert.equal(assessReports(latest).features.bandLock, "match");
  });
  it("lets owners choose English or Chinese for help, errors and feature results", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "issue-tests/71/retest-h165.ts", ...args], { encoding: "utf8" });
    for (const [language, help] of [["en", "Usage"], ["zh", "用法"]] as const) {
      const result = run("--help", "--lang", language);
      assert.equal(result.status, 0);
      assert.ok(result.stdout.includes(help));
    }
    const error = run("--lang", "zh", "missing-report.json");
    assert.equal(error.status, 1);
    assert.match(error.stderr, /无法读取/);
    const summary = localizedOutput(assessReports(report(5), report(1)), "zh");
    assert.match(summary, /短信读取/);
    assert.match(summary, /本轮未测试/);
    assert.match(summary, /正常/);
    assert.notEqual(run("--lang", "xx", "--help").status, 0);
  });
  it("accepts a console export or a Markdown report, and only prints known statuses", () => {
    const exported = report(0, [{ ...write(0, "sms_send", "secret"), code: "private" }]);
    for (const raw of ["\uFEFF" + JSON.stringify(exported), JSON.stringify(exported), JSON.stringify({ report: exported }), "Report\n```json\n" + JSON.stringify({report: exported}) + "\n```"]) {
      const out = assessReports(readReportText(raw));
      assert.equal(out.actions.sms_send, "unknown");
      assert.doesNotMatch(JSON.stringify(out), /secret|private/);
    }
    assert.throws(() => readReportText("not a report"));
  });
  it("runs live read-only checks through the daemon and keeps SMS data and tokens out of its output", async () => {
    const calls: string[] = [];
    const result = await queryFengSui("http://localhost:18384", "test-token", async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      const data: Record<string, unknown> = {
        "/api/telemetry": { telemetry: { device: { deviceName: "H165-383" }, capturedAtMs: Date.now() } },
        "/api/cellular": { cellular: { capturedAtMs: Date.now(), networkMode: { current: "auto", options: ["auto", "lte", "nr_sa"] }, apn: { apn: "private-name" } } },
        "/api/sms/status": { status: { counters: { localInbox: 17 }, mirror: { messagesTotal: 10 }, lastSyncAt: time(1) } },
        "/api/device/profile": { profile: { identity: {model:"H165-383"}, capabilities: { features: { ussd: { state: "unsupported" } } } } },
      };
      return Response.json(data[path]);
    });
    assert.deepEqual(calls, ["/api/telemetry", "/api/cellular", "/api/sms/status", "/api/device/profile"]);
    assert.equal(result.ussd, "unsupported"); assert.equal(result.smsCounters, "reported");
    assert.deepEqual(result.preferredModeOptions, ["auto", "lte", "nr_sa"]);
    assert.equal(result.monthlyLimitReading, "not reported");
    assert.equal(result.roamingSwitch, "not reported");
    assert.equal(result.cellularCache, "fresh");
    assert.doesNotMatch(JSON.stringify(result), /private-name|test-token|messagesTotal|localInbox/);
  });
  it("reads only fresh H165 telemetry and compares NR carriers without exposing identifiers", () => {
    const now = Date.now();
    const t = { device: { deviceName: "H165-383" }, capturedAtMs: now, status: { sim: { state: "ready", pinAttemptsLeft: 2, pukAttemptsLeft: 9 }, roaming: { active: false } },
      rf: { nrArfcnRaw: "650000", caCarriers: [{ rat: "LTE", arfcn: 300 }, { rat: "NR", arfcn: 650000 }], nrScc: [] } };
    const out = liveReadings({telemetry: t}, now);
    assert.equal(out.nrChannel, "matches NR carrier");
    assert.equal(out.batteryReading, "not reported");
    assert.equal(liveReadings({telemetry:{...t,status:{...t.status,battery:{percent:42}}}},now).batteryReading,"reported");
    assert.equal(out.pinCounter, "reported"); assert.equal(out.pukCounter, "reported");
    assert.equal(out.roaming, "home");
    assert.doesNotMatch(JSON.stringify(out), /650000|300/);
    assert.equal(liveReadings({telemetry: {...t,rf:{...t.rf,nrArfcnRaw:"300"}}}, now).nrChannel, "different");
    assert.equal(liveReadings({telemetry: {...t,rf:{}}}, now).nrChannel, "not comparable");
    assert.throws(() => liveReadings({telemetry: t}, now+600000), /stale/);
    assert.throws(() => liveReadings({telemetry: {...t,device:{deviceName:"other"}}},now));
    assert.equal(safeOrigin("http://192.168.8.1:18384"), "http://192.168.8.1:18384");
    for (const url of ["http://example.com","http://u:p@localhost","http://localhost/path","file:///tmp/x"]) assert.throws(() => safeOrigin(url));
  });
});
