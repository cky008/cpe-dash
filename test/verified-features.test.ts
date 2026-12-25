import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { type DeviceProfile } from "../src/device-profile.ts";
import { DEVICE_FEATURES, type DeviceFeature, SECURITY_SWITCHES, isStatusReadFeature, FEATURE_COLUMNS, securitySwitchesIn } from "../src/features.ts";
import { DeviceAccess } from "../src/device-access.ts";
import { deviceSupportRow, supportMark, supportedDevicesSection } from "../src/device-catalog.ts";
import type { SchedulerStatusSnapshot } from "../src/scheduler.ts";
import { experimentalOffer, experimentalWrites, hasReportedFeatures, reportVerified, unconfirmedSwitch, unconfirmedWrite } from "../web/src/core/device-access-view.ts";
import { WRITE_STATE_KEYS, verificationNotice, writesText } from "../web/src/core/device-view.ts";
import { SETTINGS_TEXT } from "../web/src/i18n/settings.ts";
import { UNSUPPORTED_FEATURES, VERIFIED_FEATURES, VERIFIED_FIRMWARE, type VerifiedFeature, isProtocolVerified, isReportVerifiedModel, isVerifiedFeature, isVerifiedModel, reportVerifiedModels, verifiedSwitches } from "../src/firmware.ts";
import { ROUTER_FAMILY_FACTS, familyFeatures, isRouterFamily } from "../src/router-family.ts";

/**
 * Multi-model phase 3: a feature of another model that a user checked on a real router joins the
 * verified list, per model and feature, reads and writes apart, naming the issue that reported it
 * (never the person). The Supported devices table marks it verified. Placeholders only.
 */

/** The pages that say which routers FengSui is verified on: a model reports verify is named in each (CONTRIBUTING.md). */
const VERIFIED_CLAIMS = [
  "README.md",
  "README.zh-CN.md",
  "docs/guide/zh/overview.md",
  "docs/guide/en/overview.md",
  "docs/guide/zh/other-routers.md",
  "docs/guide/en/other-routers.md",
  "docs/guide/zh/supported-devices.md",
  "docs/guide/en/supported-devices.md",
  "scripts/site-home.ts",
  "docs/guide/zh/faq.md",
  "docs/guide/en/faq.md",
  "docs/guide/zh/sms.md",
  "docs/guide/en/sms.md",
  "Dockerfile",
  "package.json",
  ".github/ISSUE_TEMPLATE/device-report.yml",
];

const SAMPLE: ReadonlyArray<VerifiedFeature> = [
  { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "telemetry", access: "read", issue: 12 },
  { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "bandLock", access: "write", issue: 12 },
  { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "smsWrite", access: "write", issue: 15 },
  { family: "huawei", model: "E5576-320", softwareVersion: "21.180.99.00.00", feature: "reboot", access: "write", issue: 21 },
];

describe("verified features of other models", () => {
  it("holds well-formed entries only: a brand, another model, a known feature, read or write, an issue number", () => {
    const features: ReadonlySet<string> = new Set(DEVICE_FEATURES);
    for (const entry of VERIFIED_FEATURES) {
      assert.ok(isRouterFamily(entry.family), entry.family);
      assert.match(entry.model, /^[A-Za-z0-9 ._()+-]{1,64}$/);
      assert.match(entry.softwareVersion, /^[A-Za-z0-9 ._()+-]{1,64}$/);
      // The verified model's verification covers what FengSui had then: an entry of its own is a write added later (AGENTS.md section 4, rule 5)
      assert.ok(!isVerifiedModel(entry.model) || (entry.access === "write" && !isProtocolVerified(entry.feature)), `${entry.model}: a verified model needs no per-feature entry but for a write added after it`);
      assert.ok(features.has(entry.feature), entry.feature);
      assert.ok(entry.access === "read" || entry.access === "write");
      // A verified write runs what FengSui implements for the brand: one without it would be listed but stay locked
      const writes: ReadonlyArray<string> = ROUTER_FAMILY_FACTS[entry.family].writes;
      assert.ok(entry.access === "read" || writes.includes(entry.feature), `${entry.model} ${entry.feature}: nothing implemented on ${entry.family} to verify`);
      assert.ok(Number.isSafeInteger(entry.issue) && entry.issue > 0);
      // Naming switches means some of the three: none would verify nothing, and all of them is what leaving it out says
      const named = entry.switches;
      assert.ok(named === undefined || (entry.feature === "securitySwitches" && named.length > 0 && named.length < SECURITY_SWITCHES.length && new Set(named).size === named.length), `${entry.model} ${entry.feature}: switches`);
    }
    const keys = VERIFIED_FEATURES.map((e) => `${e.family}|${e.model}|${e.feature}|${e.access}`);
    assert.equal(new Set(keys).size, keys.length, "one entry per brand, model, feature and access");
  });

  it("answers per brand, model, feature and access", () => {
    assert.equal(isVerifiedFeature("huawei", "B535-232", "bandLock", "write", SAMPLE), true);
    assert.equal(isVerifiedFeature("huawei", " B535-232 ", "bandLock", "write", SAMPLE), true, "surrounding spaces aside");
    assert.equal(isVerifiedFeature("huawei", "B535-232", "bandLock", "read", SAMPLE), false, "a verified write says nothing about reads");
    assert.equal(isVerifiedFeature("huawei", "B535-232", "reboot", "write", SAMPLE), false);
    assert.equal(isVerifiedFeature("huawei", "B535-233", "bandLock", "write", SAMPLE), false, "the exact model");
    assert.equal(isVerifiedFeature("zte-goform", "B535-232", "bandLock", "write", SAMPLE), false, "the same name on another brand is another router");
    assert.equal(isVerifiedFeature("huawei", "B535-232", "bandLock", "write"), VERIFIED_FEATURES.some((e) => e.model === "B535-232" && e.feature === "bandLock" && e.access === "write"));
  });

  it("verifies the security switches a report names, and all three where it names none", () => {
    const base = { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "securitySwitches", access: "write", issue: 12 } as const;
    const says = (list: ReadonlyArray<VerifiedFeature>, ...switches: Array<(typeof SECURITY_SWITCHES)[number]>) => isVerifiedFeature("huawei", "B535-232", "securitySwitches", "write", list, switches);
    const whole = [base];
    const part: VerifiedFeature[] = [{ ...base, switches: ["upnp"] }];
    for (const name of SECURITY_SWITCHES) assert.equal(says(whole, name), true, name);
    assert.deepEqual([verifiedSwitches("huawei", "B535-232", whole), verifiedSwitches("huawei", "B535-232", part), verifiedSwitches("huawei", "B535-232", [])], [["upnp", "dmz", "firewall"], ["upnp"], []]);
    assert.deepEqual([says(part, "upnp"), says(part, "dmz"), says(part, "firewall"), says(part, "upnp", "dmz"), says(part, "upnp", "firewall"), says(part, "upnp", "dmz", "firewall")], [true, false, false, false, false, false]);
    // Asked without naming a switch, a part is not the feature: the table, the gate and the model's verdict go by that
    assert.deepEqual([isVerifiedFeature("huawei", "B535-232", "securitySwitches", "write", whole), isVerifiedFeature("huawei", "B535-232", "securitySwitches", "write", part), says(part)], [true, false, false]);
    assert.deepEqual([supportMark("huawei", "B535-232", "securitySwitches", whole), supportMark("huawei", "B535-232", "securitySwitches", part)], ["✓", "△"]);
    const settled = (switches?: VerifiedFeature["switches"]) => familyFeatures("huawei").filter(({ feature }) => !isStatusReadFeature(feature))
      .map(({ feature, access }): VerifiedFeature => ({ ...base, feature, access, ...(feature === "securitySwitches" && switches ? { switches } : {}) }));
    assert.deepEqual([isReportVerifiedModel("huawei", "B535-232", settled(), []), isReportVerifiedModel("huawei", "B535-232", settled(["upnp"]), [])], [true, false], "a model with a switch nobody tried is not settled");
    // Which switches a change is about: every key that is there, whatever it asks for
    assert.deepEqual([{ upnpEnabled: false }, { dmz: { enabled: false } }, { firewall: { mainSwitch: false } }, { upnpEnabled: true, dmz: { enabled: true }, firewall: {} }, { upnpEnabled: undefined }].map(securitySwitchesIn),
      [["upnp"], ["dmz"], ["firewall"], ["upnp", "dmz", "firewall"], []]);
  });

  it("carries one registered report from the entry to the table, the gate and the console, on a router of another brand", () => {
    // One entry, written as CONTRIBUTING.md says from a device report: brand, the model as the router reports it, build, feature, access, issue
    const report: VerifiedFeature = { family: "zte-zwrt", model: "MU5250", softwareVersion: "BD_ZTE_MU5250V1.0.0B05", feature: "cellLock", access: "write", issue: 41 };
    const list = [report];
    // The table: that cell of that model's row turns into ✓, and nothing else changes
    const table = (verified: ReadonlyArray<VerifiedFeature>): string[] | undefined =>
      supportedDevicesSection("en", verified)
        .split("\n")
        .find((line) => line.startsWith("| U60 Pro (MU5250) |"))
        ?.slice(1, -1)
        .split("|")
        .map((cell) => cell.trim());
    const cellColumn = 3 + FEATURE_COLUMNS.findIndex((module) => module.features.includes("cellLock"));
    assert.deepEqual([table([])?.[cellColumn], table(list)?.[cellColumn]], ["?", "✓"]);
    assert.deepEqual(table(list)?.filter((_, i) => i !== cellColumn), table([])?.filter((_, i) => i !== cellColumn));
    assert.equal(supportMark("zte-zwrt", "U60 Pro (MU5250)", "cellLock", list), "✓");
    assert.equal(supportMark("zte-zwrt", "U60 Pro (MU5250)", "bandLock", list), "?", "only the feature reported");
    // The router: the gate counts it as verified, so FengSui settings → Device and the controls say so
    const access = new DeviceAccess({ family: "zte-zwrt", verifiedFeatures: list });
    access.see("MU5250", report.softwareVersion);
    const device = access.snapshot();
    assert.equal(device.features.cellLock, "verified");
    const scheduler = { device } as unknown as SchedulerStatusSnapshot;
    const offered = experimentalOffer(scheduler).find((entry) => entry.feature === "cellLock");
    assert.deepEqual([offered?.state, SETTINGS_TEXT["zh-CN"][WRITE_STATE_KEYS.verified], SETTINGS_TEXT.en[WRITE_STATE_KEYS.verified]], ["verified", "已验证", "verified"]);
    assert.equal(unconfirmedWrite(scheduler, ["cellLock"]), false, "its confirmation no longer says it was never checked");
    assert.equal(unconfirmedWrite(scheduler, ["bandLock"]), true);
    // And the row the console shows for this router
    assert.equal(deviceSupportRow("zte-zwrt", "MU5250", { verified: list }).modules.find((m) => m.en === "Cell lock")?.mark, "✓");
    // Nothing of this stays in the real list
    assert.equal(supportedDevicesSection("en"), supportedDevicesSection("en", VERIFIED_FEATURES));
    assert.equal(VERIFIED_FEATURES.some((entry) => entry.issue === 41), false);
    assert.ok(VERIFIED_FIRMWARE.length > 0);
  });

  it("marks what the G5 Pro's report showed working (#45), and nothing it did not", () => {
    const marks = Object.fromEntries(familyFeatures("zte-zwrt").map(({ feature }) => [feature, supportMark("zte-zwrt", "G5 Pro (MC8512)", feature)]));
    const works = ["telemetry", "simCard", "networkMode", "dataLimit"];
    for (const [feature, mark] of Object.entries(marks)) assert.equal(mark, works.includes(feature) ? "✓" : ["battery", "bandLock", "neighbors", "topology"].includes(feature) ? "—" : "?", feature);
    const access = new DeviceAccess({ family: "zte-zwrt" });
    access.see("MC8512", "BD_FLYMODEMCNMC8512V1.0.0B04");
    const scheduler = { device: access.snapshot() } as SchedulerStatusSnapshot;
    assert.equal(hasReportedFeatures(scheduler), true);
    assert.equal(reportVerified(scheduler), false);
    assert.equal(hasReportedFeatures({ ...scheduler, device: { ...scheduler.device, family: "huawei" } }), false);
    assert.deepEqual((["networkMode", "dataLimit", "operatorSelect", "bandLock"] as const).map((feature) => access.writeState(feature)), ["verified", "verified", "enabled", "enabled"]);
    assert.equal(access.snapshot().verification, "unverified-model", "four features are not the model");
    const row = supportedDevicesSection("zh-CN").split("\n").find((line) => line.startsWith("| G5 Pro (MC8512) |")) ?? "";
    assert.match(row, /\| ✓ \|.*\| ✓\/\?\/\? \|.*\| ✓\/\? \|/);
  });

  it("registers exactly the H165-383 results reported in #71", () => {
    const model = "H165-383";
    const firmware = "4.4.0.1(H1600SP1C983)";
    // The first report (FengSui 1.9.6), its retest on 1.11.5, which confirmed what had failed before, and the ones on 1.12.0 and 1.13.0
    const reports = [
      { reads: ["telemetry", "neighbors", "topology", "smsRead"], writes: ["bandLock", "reboot", "operatorSelect", "trafficReset"] },
      { reads: ["simCard"], writes: ["smsWrite", "reconnect", "mobileData", "networkMode", "roaming"] },
      { reads: ["routerLog"], writes: ["deviceNickname", "firewallMacFilter", "accessControl", "ipFilter", "portForward", "securitySwitches", "antenna"] },
      { reads: [], writes: ["cellLock", "wifi", "dhcpReservation", "domainFilter"] },
    ] as const;
    const reads = reports.flatMap((report) => report.reads);
    const writes = reports.flatMap((report) => report.writes);
    assert.deepEqual(
      VERIFIED_FEATURES.filter((entry) => entry.issue === 71),
      reports.flatMap((report) => [...report.reads.map((feature) => ({ feature, access: "read" })), ...report.writes.map((feature) => ({ feature, access: "write" }))])
        .map((entry) => ({ family: "huawei", model, softwareVersion: firmware, ...entry, issue: 71, ...(entry.feature === "securitySwitches" ? { switches: ["upnp", "dmz"] } : {}) }))
    );
    assert.equal(new Set([...reads, ...writes]).size, 26, "the count the guide, the READMEs and the site give");
    // USSD: the router reports it switched off, as the H168-383 does
    assert.deepEqual(UNSUPPORTED_FEATURES.filter((entry) => entry.issue === 71), [{ family: "huawei", model, feature: "ussd", issue: 71 }]);
    // SIP ALG was not run, the UPnP mappings are not registered, and the router refused to turn the firewall itself off: the model is not settled
    assert.equal(isReportVerifiedModel("huawei", model), false);
    assert.deepEqual(reportVerifiedModels(), []);
    const access = new DeviceAccess({ family: "huawei" });
    access.see(model, firmware);
    // Of the security switches UPnP and the DMZ are verified, and the feature as a whole is not
    const whole = writes.filter((feature) => feature !== "securitySwitches");
    for (const feature of whole) assert.equal(access.writeState(feature), "verified", feature);
    assert.deepEqual([access.writeState("securitySwitches", ["upnp", "dmz"]), access.writeState("securitySwitches", ["firewall"]), access.writeState("securitySwitches")], ["verified", "unknown", "unknown"], "the firewall goes by what the identification finds");
    assert.deepEqual([access.snapshot().verification, access.reportVerified, access.generic], ["unverified-model", false, true]);
    const seen = { device: access.snapshot() } as unknown as SchedulerStatusSnapshot;
    assert.deepEqual(SECURITY_SWITCHES.map((name) => unconfirmedSwitch(seen, name)), [false, false, true], "the console's confirmation goes by the switch it is about");
    for (const feature of [...reads, ...whole]) assert.equal(supportMark("huawei", model, feature), "✓", feature);
    for (const feature of ["securitySwitches", "sipAlg", "upnpMappings"] as const) assert.equal(supportMark("huawei", model, feature), "△", feature);
    assert.equal(supportMark("huawei", model, "ussd"), "—");
    for (const lang of ["en", "zh-CN"] as const) {
      const row = supportedDevicesSection(lang).split("\n").find((line) => line.startsWith("| H165-383 |"));
      assert.ok(row);
      const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
      const mark = (feature: DeviceFeature): string | undefined => cells[2 + FEATURE_COLUMNS.findIndex((column) => column.features.includes(feature))];
      assert.deepEqual(
        (["telemetry", "neighbors", "topology", "smsRead", "bandLock", "cellLock", "reboot", "mobileData", "securitySwitches", "accessControl", "networkMode", "ussd", "deviceNickname"] as const).map(mark),
        ["✓", "✓", "✓", "✓", "✓", "✓", "✓", "✓", "△/✓/✓", "✓", "✓", "—", "✓/✓/✓/✓/✓/△/△/✓"]
      );
      // What the retest covered in part, or saw refused, is said under the table
      const note = supportedDevicesSection(lang).split("\n").find((line) => line.startsWith("- ") && line.includes(firmware)) ?? "";
      assert.match(note, lang === "en" ? /5G band lock, a 5G cell lock and a 4G cell lock each took effect[\s\S]*decimal list[\s\S]*`-1`[\s\S]*Both Wi-Fi 7 switches[\s\S]*UPnP, the DMZ and the firewall’s WAN ping were switched[\s\S]*`100002`[\s\S]*firewall is still offered as an experimental write[\s\S]*SIP ALG was not tried/ : /5G 锁频和 4G、5G 锁小区[\s\S]*都生效了[\s\S]*十进制列表[\s\S]*`-1`[\s\S]*Wi-Fi 7 的两个开关[\s\S]*都改过[\s\S]*切换过 UPnP、DMZ 和防火墙里的 WAN 口 Ping[\s\S]*`100002`[\s\S]*防火墙这一项仍作为实验性写入提供[\s\S]*SIP ALG 没有试/);
      assert.doesNotMatch(note, /never checked on a real router|没有在真机上验证过|awaits a retest|等复测/);
      assert.match(cells.at(-1) ?? "", /issues\/71|issues\/new/, "a model partly verified still asks for a report");
      assert.equal(supportedDevicesSection(lang).split(lang === "en" ? "UPnP, the DMZ and the firewall’s WAN ping were switched" : "切换过 UPnP、DMZ 和防火墙里的 WAN 口 Ping").length, 2, "said once");
      // The console's row for this router is the table's
      const shown = deviceSupportRow("huawei", model);
      assert.deepEqual(shown.modules.map((module) => module.mark), cells.slice(2, -1));
      assert.equal(shown.notes.filter((entry) => entry[lang === "en" ? "en" : "zh"].includes(lang === "en" ? "UPnP, the DMZ and the firewall’s WAN ping were switched" : "切换过 UPnP、DMZ 和防火墙里的 WAN 口 Ping")).length, 1);
    }
  });

  it("counts a model as verified once reports settle every feature FengSui does on it, with nothing more to check", () => {
    const base = { family: "zte-zwrt", model: "MU5250", softwareVersion: "BD_ZTE_MU5250V1.0.0B05", issue: 41 } as const;
    // What FengSui implements on zWRT today, in the registry's order: the signal, nearby cells (and the router's own scan), connected devices, SMS, band and cell locks, reboot,
    // redial, mobile data, battery, SIM card, and of the cellular settings the SIM slot, the PIN, the network mode, the
    // operator, data roaming, the access point and the data limit
    assert.deepEqual(familyFeatures("zte-zwrt"), [
      { feature: "telemetry", access: "read" },
      { feature: "neighbors", access: "read" },
      { feature: "neighborScan", access: "write" },
      { feature: "topology", access: "read" },
      { feature: "smsRead", access: "read" },
      { feature: "smsWrite", access: "write" },
      { feature: "bandLock", access: "write" },
      { feature: "cellLock", access: "write" },
      { feature: "reboot", access: "write" },
      { feature: "reconnect", access: "write" },
      { feature: "mobileData", access: "write" },
      { feature: "battery", access: "read" },
      { feature: "simCard", access: "read" },
      { feature: "simSlot", access: "write" },
      { feature: "simPin", access: "write" },
      { feature: "networkMode", access: "write" },
      { feature: "operatorSelect", access: "write" },
      { feature: "roaming", access: "write" },
      { feature: "apn", access: "write" },
      { feature: "dataLimit", access: "write" },
    ]);
    // The status reads (battery, SIM card) are confirmed one by one: a model is verified without them
    const all: VerifiedFeature[] = familyFeatures("zte-zwrt")
      .filter(({ feature }) => !isStatusReadFeature(feature))
      .map(({ feature, access }) => ({ ...base, feature, access }));
    const butReboot = all.filter((entry) => entry.feature !== "reboot");
    assert.equal(isReportVerifiedModel("zte-zwrt", "MU5250", all), true);
    assert.equal(isReportVerifiedModel("zte-zwrt", "MU5250", butReboot), false, "one feature short");
    assert.equal(isReportVerifiedModel("zte-goform", "MU5250", all), false, "on its brand only");
    assert.equal(isReportVerifiedModel("zte-zwrt", "MU5250", []), false);
    // A feature the router turned out not to have settles it too, but one confirmed feature is needed
    assert.equal(isReportVerifiedModel("zte-zwrt", "MU5250", butReboot, [{ family: "zte-zwrt", model: "MU5250", feature: "reboot", issue: 42 }]), true);
    assert.equal(isReportVerifiedModel("zte-zwrt", "MU5250", [], familyFeatures("zte-zwrt").map(({ feature }) => ({ family: "zte-zwrt" as const, model: "MU5250", feature, issue: 42 }))), false);
    assert.equal(isReportVerifiedModel("huawei", "H168-383", []), false, "the verified model is verified another way");
    assert.deepEqual(reportVerifiedModels(all), [{ family: "zte-zwrt", model: "MU5250" }]);
    assert.deepEqual(reportVerifiedModels(), [], "none in the real list: some of the H165-383's writes still await a test");

    // The gate and the console call it verified, and it is still written the way its brand is
    const access = new DeviceAccess({ family: "zte-zwrt", verifiedFeatures: all });
    access.see("MU5250", base.softwareVersion);
    const device = access.snapshot();
    assert.deepEqual([device.verification, access.reportVerified, device.writes, access.generic], ["report-verified", true, "experimental", true]);
    assert.deepEqual([device.features.cellLock, device.features.accessControl], ["verified", "not_implemented"], "what it does not implement stays refused");
    const scheduler = { device } as unknown as SchedulerStatusSnapshot;
    assert.equal(reportVerified(scheduler), true);
    assert.equal(writesText(device.writes, experimentalWrites(scheduler).length, (key, params) => SETTINGS_TEXT.en[key].replace("{count}", String(params?.["count"])), true), "Writes: 14 available (each confirmed on a real router)");
    const profile = { identity: { model: "MU5250", softwareVersion: base.softwareVersion }, verification: device.verification } as unknown as DeviceProfile;
    assert.deepEqual(verificationNotice(profile, VERIFIED_FIRMWARE).key, "verification_report_verified");
    assert.equal(verificationNotice(profile, VERIFIED_FIRMWARE).tone, "success");
    // The table names it with the verified models and leaves its row nothing to report
    const en = supportedDevicesSection("en", all);
    assert.match(en, /Reports confirmed every feature FengSui does on the U60 Pro \(MU5250\), which therefore counts as verified too\./);
    assert.match(supportedDevicesSection("zh-CN", all), /U60 Pro \(MU5250\) 上烽燧做的每项功能都有真机报告确认过，也算验证过的型号。/);
    assert.ok(en.split("\n").find((line) => line.startsWith("| U60 Pro (MU5250) |"))?.endsWith("|  |"), "no report link");
    // Firmware and per-feature verification must both be visible on every compatibility page.
    for (const file of VERIFIED_CLAIMS) {
      const text = fs.readFileSync(file, "utf8");
      for (const model of new Set(VERIFIED_FEATURES.map(entry => entry.model))) assert.ok(text.includes(model), `${file}: name ${model} with the scope of its verification`);
      assert.doesNotMatch(text, /none of them has been verified|nobody has verified it on a real device|仅在.{0,30}H168-383|都没有在真机上验证过/);
    }
    for (const { model } of reportVerifiedModels()) for (const file of VERIFIED_CLAIMS) assert.ok(fs.readFileSync(file, "utf8").includes(model), `${file}: name ${model} with the verified models`);
  });
});
