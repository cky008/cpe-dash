import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DeviceAccess, type WriteFeatureState, type WriteReason } from "../src/device-access.ts";
import { type DeviceProbeResult, buildDeviceReport, experimentalEvidence, experimentalVerdicts } from "../src/device-profile.ts";
import { WRITE_FEATURES } from "../src/features.ts";

/**
 * Why a write is open or closed (`DeviceAccess.writeReason`): an explanation beside the gate's own
 * states, which keep their values. Made-up probes only, no network.
 */

const NOW = "2026-12-22T00:00:00.000Z";
const HOSTS = "/api/system/HostInfo";
const MODEL = "HiLink Lab";

function probeOf(endpoints: DeviceProbeResult["endpoints"], hosts: ReadonlyArray<string> = []): DeviceProbeResult {
  return {
    identity: {
      model: MODEL, marketingName: null, softwareVersion: "1", webUiVersion: null, passwordType: "4", loginScheme: "scram", ecc: true,
      tokenFlow: "webserver-token", detectedAtIso: NOW,
    },
    probedAtIso: NOW,
    origin: "startup",
    lteBands: null,
    endpoints,
    observations: [{ path: HOSTS, format: "json", truncated: false, fields: hosts.map((tag) => ({ tag, shape: "present", count: 1 })) }],
  };
}

const answered = probeOf([{ path: HOSTS, state: "supported", code: null }], ["@nickname"]);
const seen = (probe: DeviceProbeResult | null, model = MODEL): DeviceAccess => {
  const device = new DeviceAccess();
  device.see(model, "1");
  device.noteProbe(probe);
  return device;
};
const told = (device: DeviceAccess): [WriteFeatureState, WriteReason] => [device.writeState("deviceNickname"), device.writeReason("deviceNickname")];

describe("why a write is open or closed", () => {
  it("keeps a later write of the verified model closed, and says it is not open there yet", () => {
    const device = seen(null, "H168-383");
    assert.deepEqual(told(device), ["not_implemented", "not_open"]);
    assert.equal(device.writeAccess("deviceNickname"), "unavailable");
    assert.deepEqual([device.writeState("accessControl"), device.writeReason("accessControl")], ["verified", "open"]);
    assert.equal(device.writeReason("ussd"), "unsupported", "a report on record: the router has it switched off");
    assert.equal(device.writeReason("simSlot"), "not_implemented", "no HiLink request for it on record");
  });

  it("does not take a probe or the owner's switch as a reason to open the verified model", () => {
    const device = seen({ ...answered, identity: { ...answered.identity, model: "H168-383" } }, "H168-383");
    assert.deepEqual(told(device), ["not_implemented", "not_open"]);
    device.setDisabledWrites([{ model: "H168-383", feature: "deviceNickname" }]);
    assert.deepEqual(told(device), ["not_implemented", "not_open"]);
  });

  it("opens an experimental write by default where the router showed what it needs, until its owner turns it off", () => {
    const device = seen(answered);
    assert.deepEqual(told(device), ["enabled", "open"]);
    device.setDisabledWrites([{ model: MODEL, feature: "deviceNickname" }]);
    assert.deepEqual(told(device), ["disabled", "disabled"]);
    device.setDisabledWrites([{ model: "Another model", feature: "deviceNickname" }]);
    assert.deepEqual(told(device), ["enabled", "open"]);
  });

  it("tells a router that has no such interface from one that was not read well enough", () => {
    assert.deepEqual(told(seen(probeOf([{ path: HOSTS, state: "unsupported", code: "100002" }]))), ["unsupported", "unsupported"]);
    for (const probe of [
      null,
      probeOf([]),
      probeOf([{ path: HOSTS, state: "unknown", code: null }]),
      probeOf([{ path: HOSTS, state: "restricted", code: "100003" }]),
      probeOf([{ path: HOSTS, state: "supported", code: null }]),
    ]) assert.deepEqual(told(seen(probe)), ["unsupported", "insufficient"]);
    // Another model's probe says nothing of this router
    const other = new DeviceAccess();
    other.see("Another model", "1");
    other.noteProbe(probeOf([{ path: HOSTS, state: "unsupported", code: "100002" }]));
    assert.deepEqual(told(other), ["unsupported", "insufficient"]);
  });

  it("calls a write with alternatives unsupported only when each is ruled out, and leaves the gate's evidence as it was", () => {
    const lock = "/api/net/lock-freq";
    assert.equal(experimentalVerdicts(probeOf([{ path: lock, state: "unsupported", code: "100002" }])).cellLock, "unsupported");
    assert.equal(experimentalVerdicts(probeOf([{ path: lock, state: "unknown", code: null }])).cellLock, "unknown");
    assert.equal(experimentalEvidence(answered).deviceNickname, true);
    assert.equal(experimentalEvidence(probeOf([{ path: HOSTS, state: "unsupported", code: "100002" }])).deviceNickname, false);
  });

  it("says nothing before a model is known, and what a brand without the write lacks", () => {
    assert.deepEqual(told(new DeviceAccess()), ["unknown", "unknown"]);
    const pinsu = new DeviceAccess({ family: "pinsu" });
    pinsu.see("Pinsu", "1");
    assert.deepEqual(told(pinsu), ["not_implemented", "not_implemented"]);
  });

  it("hands every reason to the status and the device report as fixed words", () => {
    const snapshot = seen(answered).snapshot();
    assert.deepEqual(Object.keys(snapshot.writeReasons ?? {}), [...WRITE_FEATURES]);
    const input = { probe: answered, apiErrors: { sinceIso: NOW, entries: [] }, fengsuiVersion: "1.0.0", generatedAtIso: NOW };
    const report = buildDeviceReport({ ...input, access: snapshot });
    assert.deepEqual(report.access?.writeReasons, snapshot.writeReasons);
    const words: ReadonlySet<string> = new Set<WriteReason>(["open", "not_open", "not_implemented", "unsupported", "insufficient", "disabled", "unknown"]);
    for (const reason of Object.values(report.access?.writeReasons ?? {})) assert.ok(words.has(reason), reason);
    const { writeReasons: _none, ...older } = snapshot;
    assert.equal(buildDeviceReport({ ...input, access: older }).access?.writeReasons, undefined);
  });

  it("keeps when each section was last read, on a verified model too, and starts over for another router", () => {
    const at = Date.parse(NOW);
    const later = new Date(at + 60_000).toISOString();
    const times = (device: DeviceAccess) => device.snapshot().readAtIso;
    const device = new DeviceAccess();
    assert.deepEqual(times(device), {});
    device.noteRead("telemetry", { available: true }, at);
    device.see("H168-383", "4.4.0.1");
    assert.deepEqual(times(device), { telemetry: NOW }, "read before the model was known");
    assert.equal(device.noteRead("topology", { available: true }, at + 60_000), false);
    assert.equal(device.readRecord, null, "nothing more is stored for a verified model");
    device.noteRead("topology", { available: false, code: "100002" }, at + 120_000);
    assert.deepEqual(times(device), { telemetry: NOW, topology: later }, "a read that failed moves no time");
    const report = buildDeviceReport({ probe: null, apiErrors: { sinceIso: NOW, entries: [] }, fengsuiVersion: "1.0.0", generatedAtIso: later, access: device.snapshot() });
    assert.deepEqual(report.access?.readAtIso, { telemetry: NOW, topology: later });
    device.see(MODEL, "1");
    assert.deepEqual(times(device), {});
    device.noteRead("sms", { available: true }, at);
    device.setFamily("pinsu");
    assert.deepEqual(times(device), {});
  });
});
