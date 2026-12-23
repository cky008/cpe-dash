import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { DeviceAccess, type WriteFeatureState, type WriteReason } from "../src/device-access.ts";
import { type DeviceProbeResult, buildDeviceReport, experimentalEvidence, experimentalVerdicts, keepAnswers } from "../src/device-profile.ts";
import { WRITE_FEATURES } from "../src/features.ts";
import { withoutRegistrations } from "./helpers/registrations.ts";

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
  // Verified on the H168-383 since (issue #999): the rule for a write nobody filed is tested without the entry
  let fileAgain = (): void => undefined;
  before(() => {
    fileAgain = withoutRegistrations("H168-383", ["deviceNickname"]);
  });
  after(() => fileAgain());

  it("keeps a later write of the verified model closed until its identification found what it needs", () => {
    // A fresh install whose first poll named the model: the router was not asked yet, which is no fault of its
    const device = seen(null, "H168-383");
    assert.deepEqual(told(device), ["unknown", "unknown"]);
    assert.equal(device.writeAccess("deviceNickname"), "unknown");
    device.noteEvidence("H168-383", {}, null);
    assert.deepEqual(told(device), ["unsupported", "insufficient"]);
    assert.equal(device.writeAccess("deviceNickname"), "unavailable");
    assert.deepEqual([device.writeState("accessControl"), device.writeReason("accessControl")], ["verified", "open"]);
    assert.equal(device.writeReason("ussd"), "unsupported", "a report on record: the router has it switched off");
    assert.equal(device.writeReason("simSlot"), "not_implemented", "no HiLink request for it on record");
  });

  it("opens a later write of the verified model by the same rule as anywhere, and its owner can turn it off", () => {
    const device = seen({ ...answered, identity: { ...answered.identity, model: "H168-383" } }, "H168-383");
    assert.deepEqual(told(device), ["enabled", "open"]);
    assert.equal(device.writeAccess("deviceNickname"), "experimental");
    device.setDisabledWrites([{ model: "H168-383", feature: "deviceNickname" }]);
    assert.deepEqual(told(device), ["disabled", "disabled"]);
  });

  it("tells a router that refused a read (100003) from one without the interface (100002), on the verified model too", () => {
    const h168 = (state: "restricted" | "unsupported", code: string): DeviceAccess => {
      const probe = probeOf([{ path: HOSTS, state, code }]);
      return seen({ ...probe, identity: { ...probe.identity, model: "H168-383" } }, "H168-383");
    };
    assert.deepEqual(told(h168("unsupported", "100002")), ["unsupported", "unsupported"]);
    assert.deepEqual(told(h168("restricted", "100003")), ["unsupported", "insufficient"]);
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
    assert.deepEqual(told(seen(null)), ["unknown", "unknown"], "never identified");
    for (const probe of [
      probeOf([]),
      probeOf([{ path: HOSTS, state: "unknown", code: null }]),
      probeOf([{ path: HOSTS, state: "restricted", code: "100003" }]),
      probeOf([{ path: HOSTS, state: "supported", code: null }]),
    ]) assert.deepEqual(told(seen(probe)), ["unsupported", "insufficient"]);
    // Another model's probe says nothing of this router
    const other = new DeviceAccess();
    other.see("Another model", "1");
    other.noteProbe(probeOf([{ path: HOSTS, state: "unsupported", code: "100002" }]));
    assert.deepEqual(told(other), ["unknown", "unknown"]);
  });

  it("keeps an earlier yes of the same build where the router gave no answer this time, and nothing else", () => {
    const silent: DeviceProbeResult = { ...probeOf([{ path: HOSTS, state: "unknown", code: null }]), observations: [{ path: HOSTS, format: null, truncated: false, fields: [] }] };
    const after = (probe: DeviceProbeResult, earlier: DeviceProbeResult | null = answered) => told(seen(keepAnswers(probe, earlier)));
    assert.deepEqual(after(silent), ["enabled", "open"]);
    assert.deepEqual(keepAnswers(silent, answered).endpoints, [{ path: HOSTS, state: "supported", code: null, kept: true }]);
    assert.deepEqual(after(silent, keepAnswers(silent, answered)), ["enabled", "open"], "however often it stays silent");
    assert.equal(keepAnswers(answered, answered), answered, "nothing to keep: the new one as it is");
    assert.deepEqual(after(silent, null), ["unsupported", "insufficient"]);

    // What it answered counts as it is now
    assert.deepEqual(after(probeOf([{ path: HOSTS, state: "unsupported", code: "100002" }])), ["unsupported", "unsupported"]);
    assert.deepEqual(after(probeOf([{ path: HOSTS, state: "restricted", code: "100003" }])), ["unsupported", "insufficient"]);
    assert.deepEqual(after(probeOf([{ path: HOSTS, state: "supported", code: null }])), ["unsupported", "insufficient"], "an answer without the sign");

    // An empty device list says nothing of renaming; records without an ID to name do
    const listed = (mark: string) => probeOf([{ path: HOSTS, state: "supported", code: null }], [mark]);
    assert.deepEqual(after(listed("@empty")), ["enabled", "open"]);
    assert.equal(keepAnswers(listed("@empty"), answered).endpoints[0]?.kept, true);
    assert.deepEqual(after(listed("@empty"), null), ["unknown", "unknown"]);
    assert.deepEqual(after(listed("@empty"), listed("@unnameable")), ["unknown", "unknown"]);
    assert.deepEqual(after(listed("@unnameable")), ["unsupported", "unsupported"]);

    // Another firmware, or one that was not read, starts over
    for (const softwareVersion of ["2", null]) assert.deepEqual(after({ ...silent, identity: { ...silent.identity, softwareVersion } }), ["unsupported", "insufficient"]);
    const another = { ...silent, identity: { ...silent.identity, model: "Another model" } };
    assert.equal(keepAnswers(another, answered), another);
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
    const words: ReadonlySet<string> = new Set<WriteReason>(["open", "not_implemented", "unsupported", "insufficient", "disabled", "unknown"]);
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
