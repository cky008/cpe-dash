import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { DeviceProfileResponse, DeviceReportResponse } from "../src/api-contract.ts";
import { createFengSuiRuntime } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import type { WriteResultRecord } from "../src/device-access.ts";
import { ApiErrorTally, DEVICE_PROBE_PATHS, type ProbeSession, buildDeviceReport, deviceProfileOf, deviceReportChecks, experimentalProbePaths, probeDevice } from "../src/device-profile.ts";
import { CONTROL_FEATURES, type ControlAction, DEVICE_FEATURES, WRITE_FEATURES, type WriteFeature } from "../src/features.ts";
import { sanitizeDeviceReport } from "../src/sanitize.ts";
import { EncryptedStateStore, MAX_GENERIC_WRITES, keptWrites } from "../src/state-store.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * The device report a user may choose to attach to an issue: structure only (tag paths and value
 * shapes), values just for the allowlist, then a second pass through src/sanitize.ts. Every
 * placeholder identifier of AGENTS.md 铁律二 goes in; none may come out.
 */

const NOW = "2026-11-02T08:00:00.000Z";

const PLACEHOLDERS = [
  "860000000000000",
  "272010000000000",
  "8935301000000000000",
  "+353830000000",
  "02:00:5E:10:00:01",
  "198.51.100.42",
  "2001:db8::42",
  "10001",
  "134217758",
  "FengSui_Lab_WiFi",
  "SN00000000000000",
];

function leaks(json: string): string[] {
  return PLACEHOLDERS.filter((id) => json.toLowerCase().includes(id.toLowerCase()));
}

/** Every identifier, in every probed endpoint, in the tags an unknown model might use. */
const IDENTIFIERS =
  "<Imei>860000000000000</Imei><Imsi>272010000000000</Imsi><Iccid>8935301000000000000</Iccid><Msisdn>+353830000000</Msisdn><MacAddress1>02:00:5E:10:00:01</MacAddress1><WanIPAddress>198.51.100.42</WanIPAddress><WanIPv6Address>2001:db8::42</WanIPv6Address><tac>10001</tac><cell_id>134217758</cell_id><ssid>FengSui_Lab_WiFi</ssid><SerialNumber>SN00000000000000</SerialNumber>";

const BODIES: Readonly<Record<(typeof DEVICE_PROBE_PATHS)[number], string>> = {
  "/api/user/state-login": `<response><password_type>4</password_type><State>0</State>${IDENTIFIERS}</response>`,
  "/api/device/information": `<response><DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1(H1006SP19C00)</SoftwareVersion><WebUIVersion>WEBUI 4.4.0.1(W2SP24C03)</WebUIVersion>${IDENTIFIERS}</response>`,
  "/api/device/basic_information": `<response><devicename>H168-383</devicename><spreadname_en>HUAWEI 5G CPE Ultra 6</spreadname_en>${IDENTIFIERS}</response>`,
  "/api/device/basicinformation": `<response><Info>${IDENTIFIERS}</Info></response>`,
  "/api/device/device-feature-switch": `<response><sms_enabled>1</sms_enabled>${IDENTIFIERS}</response>`,
  "/api/net/net-feature-switch": `<response><lock_freq_switch>3</lock_freq_switch><select_band_switch>1</select_band_switch>${IDENTIFIERS}</response>`,
  "/api/wlan/wifi-feature-switch": `<response><wifimaxmacfilternum>64</wifimaxmacfilternum>${IDENTIFIERS}</response>`,
  "/api/system/devcapacity": `<response>${IDENTIFIERS}</response>`,
  "/api/net/net-mode-list": `<response><LTEBandList><LTEBand><Name>LTE BC1/LTE BC3</Name><Value>5</Value></LTEBand></LTEBandList>${IDENTIFIERS}</response>`,
  "/api/global/module-switch": `<response><ussd_enabled>0</ussd_enabled>${IDENTIFIERS}</response>`,
};

const session: ProbeSession = {
  open: true,
  loginScheme: "scram",
  eccVerified: true,
  tokenFlow: "webserver-token",
  get: async (apiPath) => BODIES[apiPath as (typeof DEVICE_PROBE_PATHS)[number]] ?? "",
};

describe("device report: desensitization", () => {
  it("carries no placeholder identifier from any answer, and keeps the allowlist", async () => {
    const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
    const tally = new ApiErrorTally(() => Date.parse(NOW));
    tally.record("POST", "/api/sms/sms-list-contact?ecc-client-pubkey=0123456789abcdef0123456789abcdef&enc-type=1", "100002");
    const access = {
      writes: "experimental" as const,
      reads: {
        telemetry: { state: "available" as const, code: null },
        neighbors: { state: "unavailable" as const, code: "100002" },
        topology: { state: "available" as const, code: null },
        settings: { state: "unavailable" as const, code: null },
        accessControl: { state: "unavailable" as const, code: "100003" },
        upnpMappings: { state: "unknown" as const, code: null },
        routerLog: { state: "unknown" as const, code: null },
        sms: { state: "unknown" as const, code: null },
      },
    };
    const report = sanitizeDeviceReport(buildDeviceReport({ probe, apiErrors: tally.snapshot(), fengsuiVersion: "1.5.0", generatedAtIso: NOW, access: { ...access, model: "B535-232" } as typeof access }));
    const json = JSON.stringify(report);
    assert.deepEqual(leaks(json), []);
    assert.deepEqual(report.access, access, "states and codes only: nothing else of the access snapshot comes along");
    assert.equal(buildDeviceReport({ probe: null, apiErrors: tally.snapshot(), fengsuiVersion: "1.5.0", generatedAtIso: NOW }).access, null);
    assert.equal(json.includes("<redacted>"), false, "nothing had to be caught by the second pass");
    assert.equal(json.includes("ecc-client-pubkey"), false);

    assert.deepEqual(
      [report.identity?.model, report.identity?.marketingName, report.identity?.softwareVersion, report.identity?.webUiVersion, report.identity?.passwordType],
      ["H168-383", "HUAWEI 5G CPE Ultra 6", "4.4.0.1(H1006SP19C00)", "WEBUI 4.4.0.1(W2SP24C03)", "4"]
    );
    assert.deepEqual(report.capabilities?.lteBands, [1, 3]);
    const switches = report.endpoints.find((e) => e.path === "/api/net/net-feature-switch")?.fields.filter((f) => f.value !== undefined);
    assert.deepEqual(switches?.map((f) => `${f.tag}=${f.value}`), ["lock_freq_switch=3", "select_band_switch=1"]);
    assert.equal(report.endpoints.length, DEVICE_PROBE_PATHS.length + experimentalProbePaths("H168-383").length);
    const imei = report.endpoints.find((e) => e.path === "/api/device/information")?.fields.find((f) => f.tag === "Imei");
    assert.deepEqual(imei, { tag: "Imei", shape: "int", count: 1 }, "the shape says what kind of value, never which");
  });

  it("catches in its second pass what a broken allowlist would let through, keeping versions and times", async () => {
    const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
    const report = buildDeviceReport({ probe, apiErrors: new ApiErrorTally(() => Date.parse(NOW)).snapshot(), fengsuiVersion: "1.5.0", generatedAtIso: NOW });
    const tampered = structuredClone(report);
    assert.ok(tampered.identity && tampered.endpoints[0]);
    tampered.identity.model = "860000000000000";
    tampered.identity.marketingName = "Lab 02-00-5e-10-00-01";
    tampered.endpoints[0].fields.push({ tag: "x", shape: "02:00:5E:10:00:01", count: 1 });
    tampered.endpoints[0].fields.push({ tag: "y", shape: "text(12)", count: 1, value: "2001:db8::42" });
    tampered.endpoints[0].fields.push({ tag: "z", shape: "text(12)", count: 1, value: "+353830000000" });
    tampered.endpoints[0].fields.push({ tag: "w", shape: "2001:0db8:0000:0000:0000:0000:0000:0042", count: 1 });
    tampered.apiErrors.entries.push({ method: "GET", path: "/api/198.51.100.42", code: "100002", count: 1, lastAtIso: NOW });
    tampered.fengsuiVersion = "8935301000000000000";
    const clean = sanitizeDeviceReport(tampered);
    const json = JSON.stringify(clean);
    assert.deepEqual(leaks(json), []);
    assert.equal(json.split("<redacted>").length - 1, 8);
    assert.equal(json.includes("0db8"), false, "an IPv6 address written out in full");
    assert.equal(clean.identity?.softwareVersion, "4.4.0.1(H1006SP19C00)", "a dotted version is not an address");
    assert.equal(clean.identity?.webUiVersion, "WEBUI 4.4.0.1(W2SP24C03)");
    assert.equal(clean.generatedAtIso, NOW);
    assert.equal(clean.identity?.detectedAtIso, NOW, "times are not addresses either");
    assert.equal(JSON.stringify(sanitizeDeviceReport(report)), JSON.stringify(report), "a clean report passes unchanged");
  });
});

describe("device profile: the token route", () => {
  it("passes the profile tokens and agents read through the report's second pass", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-profile-");
    const env: Record<string, string> = {
      CPE_URL: "http://192.168.8.1",
      CPE_PASSWORD: cpe.password,
      API_TOKEN_READONLY: "profile_read_token",
      DATA_ENCRYPTION_KEY: "profile_data_key",
      WEB_HOST: "127.0.0.1",
      WEB_PORT: "0",
      ALLOWED_HOSTS: "127.0.0.1",
      STATE_FILE: path.join(dir, "data", "state.json"),
      SMS_ENABLED: "false",
    };
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
    const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    try {
      const bound = await stack.httpServer.listen();
      const responseOf = async (): Promise<DeviceProfileResponse> => {
        const res = await fetch(`http://${bound.host}:${bound.port}/api/device/profile`, { headers: { Authorization: "Bearer profile_read_token" } });
        assert.equal(res.status, 200);
        return (await res.json()) as DeviceProfileResponse;
      };
      const profileOf = async () => (await responseOf()).profile;
      assert.equal((await responseOf()).support, null, "no row before the router is identified");
      const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
      await stack.monitor.recordDeviceProbe(probe);
      assert.deepEqual([(await profileOf())?.identity.model, (await profileOf())?.identity.softwareVersion], ["H168-383", "4.4.0.1(H1006SP19C00)"], "a clean profile is served as it is");
      // The router's row of Supported devices: the verified model
      const row = (await responseOf()).support;
      const lan = row?.notes?.map((n) => n.en).filter((note) => note.startsWith("LAN & security: ")) ?? [];
      assert.deepEqual([lan.length, new Set(lan).size], [2, 2], "a condition of its own for the UPnP port list and the router log, which nobody filed for it");
      assert.deepEqual(
        [row?.family, row?.model, row?.section, row?.notes?.map((n) => n.en).filter((note) => !note.startsWith("LAN & security: "))],
        ["huawei", "H168-383", "huawei", ["Battery: only a mobile router has a battery", "SIM card: its status only; FengSui does not do switching slots and the PIN here yet", "Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point (APN) and the data limit here yet"]]
      );
      // Everything ✓ but what came later: no battery on a CPE (—); the SIM card and airplane mode readings not
      // checked on it yet; of the cellular settings the ones checked in person (issue #3): the mode and the
      // operator ✓, roaming and the counters △ (no APN or limit), USSD switched off —; internet blocking and the LAN writes ✓ (issue #999), but for the two readings beside them
      assert.deepEqual(row?.modules.map((m) => m.mark).slice(-7), ["—", "△", "", "✓", "△", "—", "✓/✓/✓/✓/✓/△/✓/△"]);
      assert.equal(row?.modules.at(-8)?.mark, "✓");
      assert.ok(row?.modules.slice(0, -8).every((m) => m.mark === "✓"));

      // A router whose allowlisted identity fields carry identifiers: the allowlist alone would let them through
      const odd = structuredClone(probe);
      odd.identity.model = "SN0000000000ABCD";
      odd.identity.marketingName = "Lab 02-00-5E-10-00-01";
      odd.identity.softwareVersion = "860000000000000";
      odd.identity.webUiVersion = "+353830000000";
      await stack.monitor.recordDeviceProbe(odd);
      const served = await profileOf();
      assert.deepEqual(leaks(JSON.stringify(served)), []);
      // A model the table lacks: the brand's defaults, and the row never repeats what the router called itself
      const unlisted = (await responseOf()).support;
      assert.deepEqual([unlisted?.model, unlisted?.section], [null, "huawei"]);
      assert.deepEqual(leaks(JSON.stringify(unlisted)), []);
      assert.ok(!JSON.stringify(unlisted).includes("0000000000"));
      assert.ok(!JSON.stringify(served).includes("0000000000"), "no long digit run either");
      assert.deepEqual([served?.identity.model, served?.identity.marketingName, served?.identity.softwareVersion, served?.identity.webUiVersion], ["<redacted>", "<redacted>", "<redacted>", "<redacted>"]);
      assert.equal(served?.verification, "unverified-model");
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });
});

describe("device report: the console route", () => {
  it("is generated for the console only (403 CONSOLE_ONLY for tokens) and holds nothing of the strict router's identifiers", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-report-");
    const env: Record<string, string> = {
      CPE_URL: "http://192.168.8.1",
      CPE_PASSWORD: cpe.password,
      API_TOKEN: "report_console_token",
      API_TOKEN_READONLY: "report_read_token",
      DATA_ENCRYPTION_KEY: "report_data_key",
      WEB_HOST: "127.0.0.1",
      WEB_PORT: "0",
      ALLOWED_HOSTS: "127.0.0.1",
      STATE_FILE: path.join(dir, "data", "state.json"),
      POLL_INTERVAL_MS: "600000",
      NEIGHBOR_SCAN_INTERVAL_MS: "600000",
      SMS_ENABLED: "false",
    };
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
    const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    try {
      const bound = await stack.httpServer.listen();
      const base = `http://${bound.host}:${bound.port}`;
      await stack.start();
      for (let i = 0; i < 200 && !stack.monitor.getDeviceProbe(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      await stack.monitor.refreshTelemetry();

      for (const token of ["report_console_token", "report_read_token"]) {
        const denied = await fetch(`${base}/api/console/device-report`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(denied.status, 403);
        assert.equal(((await denied.json()) as { errorCode: string }).errorCode, "CONSOLE_ONLY");
      }

      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base },
        body: JSON.stringify({ password: "report_console_token" }),
      });
      const cookie = `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
      const res = await fetch(`${base}/api/console/device-report`, { headers: { Cookie: cookie } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as DeviceReportResponse;
      assert.equal(body.report.verification, "verified");
      assert.equal(body.report.identity?.model, "H168-383");
      assert.equal(body.report.endpoints.length, DEVICE_PROBE_PATHS.length + experimentalProbePaths("H168-383").length);
      assert.ok(body.report.apiErrors.entries.some((e) => e.path === "/api/net/net-mode-list" && e.code === "100002"), "the strict mock's unsupported endpoints are counted");
      assert.deepEqual(leaks(JSON.stringify(body)), [], "the strict router's WAN addresses stay out");
      // What FengSui does with it: writes and, per read section, a state (later additions need their own checks)
      assert.equal(body.report.access?.writes, "allowed");
      assert.deepEqual(Object.values(body.report.access?.reads ?? {}).map((read) => read.state), ["verified", "verified", "verified", "verified", "verified", "verified", "unknown", "unknown"]);
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });
});

describe("device report: one line per feature to register from", () => {
  it("labels the confirmed features on the two report models without certifying a new test (#45, #71)", async () => {
    const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
    for (const [family, model, softwareVersion, verification, expected] of [
      ["zte-zwrt", "MC8512", "BD_FLYMODEMCNMC8512V1.0.0B04", "unverified-model", ["telemetry", "simCard", "networkMode", "dataLimit"]],
      // Its reports confirm what it was tested with; the security switches are not here: the firewall itself could not be turned off, so not all three are confirmed
      ["huawei", "H165-383", "4.4.0.1(H1600SP1C983)", "unverified-model", [
        "telemetry", "neighbors", "topology", "smsRead", "smsWrite", "bandLock", "reboot", "reconnect", "mobileData", "simCard", "networkMode", "operatorSelect", "roaming", "trafficReset",
        "deviceNickname", "firewallMacFilter", "accessControl", "ipFilter", "portForward", "antenna", "routerLog", "cellLock", "wifi", "dhcpReservation", "domainFilter",
      ]],
      ["huawei", "MC8512", "other", "unverified-model", []],
    ] as const) {
      const sample = { ...probe, identity: { ...probe.identity, model, softwareVersion } };
      const profile = deviceProfileOf(sample, family);
      assert.equal(profile.verification, verification, model);
      assert.deepEqual(DEVICE_FEATURES.filter(f => profile.capabilities.features[f].source === "verified").sort(), [...expected].sort());
      const report = buildDeviceReport({ probe: sample, apiErrors: new ApiErrorTally().snapshot(), fengsuiVersion: "1.11.4", generatedAtIso: NOW });
      assert.ok(report.checks.every(check => check.result === "untested"));
    }
  });

  it("only credits the model in the report after switching between an MC8512 and an H165-383", async () => {
    const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
    const base = { apiErrors: new ApiErrorTally().snapshot(), fengsuiVersion: "1.11.4", generatedAtIso: NOW };
    const lock = { id: "a", atIso: NOW, action: "lock_band", feature: "bandLock", model: "MC8512",
      outcome: "applied", code: null, readback: "mismatch", reason: null } as const;
    const writes = [
      { ...lock, endpoints: ["zte-zwrt:zte_nwinfo_api.nwinfo_set_sa_bandlock"] },
      { ...lock, id: "b", model: "H165-383", endpoints: ["/api/net/net-mode"], readback: "match" as const },
    ];
    const reportFor = (model: string | null) => sanitizeDeviceReport(buildDeviceReport({
      ...base, probe: { ...probe, identity: { ...probe.identity, model } }, writes,
    }));
    for (const [model, result] of [["MC8512", "failed"], ["H165-383", "works"], ["H168-383", "untested"], [null, "untested"]] as const) {
      const report = reportFor(model);
      assert.equal(report.checks.find(c => c.feature === "bandLock")?.result, result);
      assert.deepEqual(report.writes.map(w => w.model), result === "untested" ? [] : [model]);
    }
    const noIdentity = buildDeviceReport({ ...base, probe: null, writes });
    assert.ok(noIdentity.checks.every(c => c.result === "untested"));
    assert.equal(writes.length, 2);
  });

  describe("a run of writes longer than the record", () => {
    const WRITTEN = WRITE_FEATURES;
    const actionOf = (feature: WriteFeature): ControlAction => {
      const action = (Object.keys(CONTROL_FEATURES) as ControlAction[]).find((name) => CONTROL_FEATURES[name] === feature);
      assert.ok(action, feature);
      return action;
    };
    const write = (id: number, feature: WriteFeature, model: string, readback: WriteResultRecord["readback"] = "match"): WriteResultRecord => ({
      id: String(id), atIso: NOW, action: actionOf(feature), feature, model, endpoints: [], outcome: "applied", code: null, readback, reason: null,
    });
    /** Appended one at a time, as the scheduler stores them. */
    const stored = (records: WriteResultRecord[]) => records.reduce<WriteResultRecord[]>((kept, record) => keptWrites([...kept, record]), []);

    it("keeps the latest result of each feature: twelve features, each changed and put back (#71)", () => {
      const features = WRITTEN.slice(0, 12);
      const kept = stored(features.flatMap((feature, i) => [write(2 * i, feature, "H165-383"), write(2 * i + 1, feature, "H165-383")]));
      const checks = deviceReportChecks(null, kept);
      for (const feature of features) assert.equal(checks.find(check => check.feature === feature)?.result, "works", feature);
      // The newest twenty, oldest first, and before them only what is still a feature's latest
      assert.deepEqual(kept.slice(-MAX_GENERIC_WRITES).map(w => w.id), Array.from({ length: MAX_GENERIC_WRITES }, (_, i) => String(i + 4)));
      assert.deepEqual(kept.slice(0, -MAX_GENERIC_WRITES).map(w => w.id), ["1", "3"]);
    });

    it("keeps one result for every write feature there is, however long the run", () => {
      const kept = stored([...WRITTEN, ...WRITTEN, ...WRITTEN].map((feature, i) => write(i, feature, "H165-383")));
      assert.ok(WRITTEN.length > MAX_GENERIC_WRITES, "more write features than the record's newest twenty");
      assert.deepEqual(new Set(kept.map(w => w.feature)), new Set(WRITTEN));
      assert.ok(kept.length <= MAX_GENERIC_WRITES + WRITTEN.length);
      assert.ok(deviceReportChecks(null, kept).filter(check => check.access === "write").every(check => check.result === "works"));
    });

    it("lets a feature's earlier failure go once the same feature was written again", () => {
      const [first, second] = WRITTEN as [WriteFeature, WriteFeature];
      const kept = stored([write(0, first, "H165-383", "mismatch"), write(1, first, "H165-383"), ...Array.from({ length: MAX_GENERIC_WRITES }, (_, i) => write(i + 2, second, "H165-383"))]);
      assert.deepEqual(kept.map(w => w.id), ["1", ...Array.from({ length: MAX_GENERIC_WRITES }, (_, i) => String(i + 2))]);
    });

    it("keeps only the newest twenty of a router written before the one written last", () => {
      const earlier = WRITTEN.slice(0, 5).map((feature, i) => write(i, feature, "MC8512"));
      const later = Array.from({ length: MAX_GENERIC_WRITES + 2 }, (_, i) => write(i + 5, WRITTEN[5]!, "H165-383"));
      const kept = stored([...earlier, ...later]);
      assert.deepEqual(kept.map(w => w.model), Array.from({ length: MAX_GENERIC_WRITES }, () => "H165-383"));
    });

    it("still has the latest result of each feature after a restart", async () => {
      const dir = tempDir("fengsui-writes-");
      try {
        const options = { filePath: path.join(dir, "state.json"), encryptionKey: "writes_key" };
        const before = new EncryptedStateStore(options);
        before.load();
        const kept = stored([...WRITTEN, ...WRITTEN].map((feature, i) => write(i, feature, "H165-383")));
        assert.ok(kept.length > MAX_GENERIC_WRITES);
        before.update({ genericWrites: kept });
        await before.flushAsync();
        const after = new EncryptedStateStore(options);
        after.load();
        assert.deepEqual(after.getState().genericWrites, kept);
        assert.deepEqual(new Set(after.getState().genericWrites.map(w => w.feature)), new Set(WRITTEN));
      } finally {
        removeTempDir(dir);
      }
    });
  });

  it("lists every feature as VERIFIED_FEATURES names it, with what the reads answered and the latest write's read-back", () => {
    const reads = {
      telemetry: { state: "available", code: null },
      neighbors: { state: "unavailable", code: "100002" },
      topology: { state: "unavailable", code: null },
      settings: { state: "unknown", code: null },
      accessControl: { state: "unknown", code: null },
      upnpMappings: { state: "unknown", code: null },
      routerLog: { state: "unknown", code: null },
      sms: { state: "unknown", code: null },
    } as const;
    const write = (feature: "bandLock" | "cellLock" | "reboot" | "ussd" | "operatorSelect", outcome: "applied" | "failed", readback: "match" | "mismatch" | "pending" | "accepted" | "none") => ({
      id: `${feature}-${readback}`,
      atIso: NOW,
      action: feature === "bandLock" ? ("lock_band" as const) : feature === "cellLock" ? ("lock_cell" as const) : feature === "ussd" ? ("send_ussd" as const) : feature === "operatorSelect" ? ("scan_operators" as const) : ("reboot_cpe" as const),
      feature,
      model: "MU5250",
      endpoints: ["zte-zwrt:zwrt_bsp.lte.lock"],
      outcome,
      code: outcome === "failed" ? "100002" : null,
      readback,
      reason: null,
    });
    const report = buildDeviceReport({
      probe: null,
      apiErrors: new ApiErrorTally().snapshot(),
      fengsuiVersion: "1.9.0",
      generatedAtIso: NOW,
      access: { family: "zte-zwrt", model: "MU5250", writes: "experimental", reads },
      // The latest write of a feature counts: a band lock that read back otherwise, then as written
      writes: [
        write("bandLock", "applied", "mismatch"),
        write("bandLock", "applied", "match"),
        write("cellLock", "applied", "mismatch"),
        write("reboot", "failed", "none"),
        // A write with nothing to read back counts once the router took it; one nobody checked does not
        write("ussd", "applied", "accepted"),
        write("operatorSelect", "applied", "none"),
      ],
      // The latest poll carried a battery and no SIM card status
      statusReads: { battery: true, simCard: false },
    });
    assert.equal(report.access?.family, "zte-zwrt", "the brand an entry names");
    const by = new Map(report.checks.map((c) => [c.feature, c]));
    assert.equal(report.checks.length, DEVICE_FEATURES.length);
    assert.deepEqual(by.get("battery"), { feature: "battery", access: "read", result: "works", evidence: "available" });
    assert.deepEqual(by.get("ussd"), { feature: "ussd", access: "write", result: "works", evidence: "accepted" });
    assert.deepEqual(by.get("operatorSelect"), { feature: "operatorSelect", access: "write", result: "untested", evidence: "none" });
    // A poll without it says nothing (a router without the hardware is no failed read)
    assert.deepEqual(by.get("simCard"), { feature: "simCard", access: "read", result: "untested", evidence: null });
    assert.deepEqual(by.get("airplaneMode"), { feature: "airplaneMode", access: "read", result: "untested", evidence: null });
    assert.deepEqual(by.get("telemetry"), { feature: "telemetry", access: "read", result: "works", evidence: "available" });
    assert.deepEqual(by.get("neighbors"), { feature: "neighbors", access: "read", result: "failed", evidence: "unavailable" });
    assert.deepEqual(by.get("smsRead"), { feature: "smsRead", access: "read", result: "untested", evidence: "unknown" });
    assert.deepEqual(by.get("bandLock"), { feature: "bandLock", access: "write", result: "works", evidence: "match" });
    assert.deepEqual(by.get("cellLock"), { feature: "cellLock", access: "write", result: "failed", evidence: "mismatch" });
    assert.deepEqual(by.get("reboot"), { feature: "reboot", access: "write", result: "failed", evidence: "refused" });
    assert.deepEqual(by.get("mobileData"), { feature: "mobileData", access: "write", result: "untested", evidence: null });
    // The second pass leaves the lines as they are
    assert.deepEqual(sanitizeDeviceReport(report).checks, report.checks);
    // Without an identification nothing is known yet
    const empty = buildDeviceReport({ probe: null, apiErrors: new ApiErrorTally().snapshot(), fengsuiVersion: "1.9.0", generatedAtIso: NOW });
    assert.ok(empty.checks.every((c) => c.result === "untested" && c.evidence === null));
  });
});
