import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
  CATALOG_SECTIONS,
  DEVICE_CATALOG,
  MODEL_FACTS,
  HUAWEI_LTE_ON_LOCK_FREQ_MODELS,
  ZTE_DEVELOPER_OPTION_MODELS,
  ZTE_F50_MODELS,
  catalogMatches,
  deviceSupportRow,
  displayName,
  findCatalogModel,
  primaryFamily,
  supportMark,
  supportedDevicesSection,
} from "../src/device-catalog.ts";
import { DEVICE_FEATURES, FEATURES, STATUS_READ_FEATURES, type StatusReadFeature, isCellularWriteFeature, FEATURE_COLUMNS } from "../src/features.ts";
import { wantsDeveloperMode, zteBranch } from "../src/drivers/zte/goform.ts";
import { lteOnLockFreq } from "../src/drivers/huawei/shared-writes.ts";
import { DEVICE_REPORT_TEMPLATE, ISSUE_NEW_URL } from "../src/feedback.ts";
import { VERIFIED_FEATURES, VERIFIED_FIRMWARE, type VerifiedFeature, UNSUPPORTED_FEATURES, type UnsupportedFeature, reportVerifiedModels } from "../src/firmware.ts";
import { DETECTION_ORDER, DRIVER_FAMILIES, type DriverFamily, ROUTER_FAMILY_FACTS, type RouterFamily, isRouterFamily, familyImplements, routerVariant } from "../src/router-family.ts";

/**
 * The "Supported devices" guide page: one row per model the interface notes record, by brand, each
 * console module marked from what FengSui implements for the model's interface, what is particular to
 * the model and what someone verified on a real router. The page is the generated text in both
 * languages; each model links to a device report for itself and nothing more; the page names no other
 * project (the guide credits it once).
 */

/**
 * The columns up to Battery: the features FengSui had before the cellular settings. The ones after it
 * (SIM card, airplane mode, network mode and operator, data settings, USSD) are asserted per brand below.
 */
const LEGACY = 11;

/** The driver families whose SMS interface is on record, and implemented. */
const SMS_FAMILIES: ReadonlyArray<string> = ["zte-goform", "zte-zwrt", "openwrt", "tozed", "fiberhome", "nradio", "dlink", "tplink"];
/** What each brand's driver writes today (its own form of the interface). */
const DRIVER_WRITES: Readonly<Record<DriverFamily, ReadonlyArray<string>>> = {
  "zte-goform": ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "simSlot", "simPin", "roaming", "apn", "dataLimit", "ussd"],
  "zte-zwrt": ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "simSlot", "simPin", "roaming", "apn", "dataLimit", "neighborScan"],
  pinsu: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "networkMode", "simSlot", "roaming"],
  tozed: ["bandLock", "cellLock", "reboot", "mobileData", "smsWrite", "networkMode", "ussd"],
  fiberhome: ["bandLock", "cellLock", "reboot", "smsWrite", "networkMode", "airplaneSwitch"],
  nradio: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "antenna", "smsWrite", "networkMode", "simSlot", "apn", "neighborScan"],
  dlink: ["reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "apn", "ussd"],
  tplink: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "antenna", "smsWrite", "simPin", "networkMode", "operatorSelect", "roaming", "apn", "dataLimit", "trafficReset", "ussd"],
  openwrt: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "airplaneSwitch", "simPin", "apn"],
};

const PAGES = [
  { file: "docs/guide/zh/supported-devices.md", locale: "zh-CN" },
  { file: "docs/guide/en/supported-devices.md", locale: "en" },
] as const;

/** A section's rows (`| model | form | … |`), header and separator left out, cells trimmed. */
function rows(text: string, section?: string): string[][] {
  const scope = section ? (text.split(`<a id="brand-${section}"></a>`)[1]?.split('<a id="brand-')[0] ?? "") : text;
  return scope
    .split("\n")
    .filter((line) => line.startsWith("| ") && !line.startsWith("| :---") && !/^\| (型号|Model) \|/.test(line))
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
}

/** A model's marks, one per module (the columns after model, form and, where shown, interface). */
function marksOf(text: string, section: string, model: string): string[] | undefined {
  const row = rows(text, section).find((cells) => cells[0] === model);
  return row?.slice(row.length - 1 - FEATURE_COLUMNS.length, row.length - 1);
}

const sameName = (name: string): string => name.toUpperCase().replace(/\s+/g, " ").trim();

/**
 * The model names in docs/dev/device-notes.md's tables: the bold name of each row, brackets (descriptions,
 * marketing names) and code spans aside, split at " / ", each model code with the word that names a variant.
 */
function referenceModels(): string[] {
  const names: string[] = [];
  for (const line of fs.readFileSync("docs/dev/device-notes.md", "utf8").split("\n")) {
    const bold = /^\| \*\*(.+?)\*\*/.exec(line)?.[1];
    if (!bold) continue;
    for (const piece of bold.replace(/`/g, "").replace(/\([^)]*\)/g, " ").split(" / ")) {
      for (const m of piece.matchAll(/(?:^|\s)([A-Za-z][A-Za-z0-9.+-]*\d[A-Za-z0-9.+-]*)(\s(?:Pro|Max|Ultra|Air|Plus))?/g)) names.push(`${m[1]}${m[2] ?? ""}`);
    }
  }
  return names;
}

describe("the supported devices guide page", () => {
  it("is the text written from the catalog, in both languages, naming no other project", () => {
    for (const { file, locale } of PAGES) {
      const text = fs.readFileSync(file, "utf8");
      const block = /<!-- devices:begin -->\n([\s\S]*?)\n<!-- devices:end -->/.exec(text)?.[1];
      assert.equal(block, supportedDevicesSection(locale), `${file}: regenerate the tables from supportedDevicesSection("${locale}")`);
      assert.equal(/huawei-lte-api|Salamek/i.test(text), false, `${file}: the guide credits other projects on the acknowledgments page only`);
      assert.equal(text.includes("<!-- brands:begin -->"), false, `${file}: one table per brand section, not one row per brand`);
      assert.ok(text.includes('<a id="brands"></a>'), `${file}: the anchor other pages link to`);
      for (const section of CATALOG_SECTIONS) assert.ok(text.includes(`<a id="brand-${section.id}"></a>`), `${file}: the console links to brand-${section.id}`);
      assert.doesNotMatch(text, /[○×]/, `${file}: the old marks are gone`);
    }
  });

  it("lists every model docs/dev/device-notes.md names, each once, under a known section and interface", () => {
    const missing = referenceModels().filter((name) => !DEVICE_CATALOG.some((entry) => [entry.model, displayName(entry), entry.code ?? "", ...(entry.aliases ?? [])].some((known) => sameName(known) === sameName(name) || sameName(known).endsWith(` ${sameName(name)}`))));
    assert.deepEqual(missing, [], "add these to DEVICE_CATALOG");
    assert.ok(referenceModels().length > 150, "the reference's tables were read");
    const shown = DEVICE_CATALOG.map(displayName);
    assert.equal(new Set(shown).size, shown.length, "every model once");
    const sections = new Set(CATALOG_SECTIONS.map((section) => section.id));
    for (const entry of DEVICE_CATALOG) {
      assert.ok(sections.has(entry.section), displayName(entry));
      assert.ok(entry.families.every(isRouterFamily), displayName(entry));
      // What a report title, the console and the issue form may carry
      assert.match(displayName(entry), /^[A-Za-z0-9 ._()+-]{1,64}$/, displayName(entry));
    }
    for (const section of CATALOG_SECTIONS) assert.ok(DEVICE_CATALOG.some((entry) => entry.section === section.id), `${section.id}: has models`);
    for (const entry of VERIFIED_FIRMWARE) assert.ok(DEVICE_CATALOG.some((e) => catalogMatches(e, entry.model)), entry.model);
    // D-Link and TP-Link: the models whose web interface is on record connect, the others are listed for reports
    assert.deepEqual(DEVICE_CATALOG.filter((e) => e.section === "tplink").map((e) => [e.model, ...e.families]), [
      ["Archer NX200", "tplink"],
      ["NX510v", "tplink"],
      ["NX540v", "tplink"],
      ["Archer NX205", "tplink"],
      ["Archer NX505", "tplink"],
      ["Archer NX600", "tplink"],
      ["Archer NX200-Outdoor", "tplink"],
      ["NE200-Outdoor", "tplink"],
      ["Archer MX1500", "tplink"],
      ["Archer MX700", "tplink"],
      ["MX515v", "tplink"],
      ["Archer MR550", "tplink"],
      ["Archer MR500-Outdoor", "tplink"],
      ["M8550", "tplink"],
      ["Deco X50-5G", "tplink"],
      ["TL-TR961 5G"],
      ["TL-XDR3020 5G"],
      ["Archer MR600", "tplink"],
      ["Archer MR402", "tplink"],
      ["Archer MR402-Outdoor", "tplink"],
      ["Archer MR202", "tplink"],
      ["TL-MR100-Outdoor", "tplink"],
      ["TL-MR110-Outdoor", "tplink"],
      ["TL-MR101", "tplink"],
      ["TL-MR108", "tplink"],
      ["Archer MR400", "tplink"],
      ["TL-MR100", "tplink"],
      ["TL-MR105", "tplink"],
      ["TL-MR150", "tplink"],
      ["TL-MR6400", "tplink"],
      ["TL-MR6500v", "tplink"],
    ]);
    // The models TP-Link's emulators show on the JSON form are on record with it, so the gate is right before the driver says so
    for (const model of ["Archer NX505", "NE200-Outdoor", "MX515v", "Archer MR550", "Archer MR500-Outdoor", "M8550"]) assert.equal(routerVariant("tplink", undefined, model), "ex", model);
    // The MR models speak the family's own form
    for (const model of ["Archer MR402", "TL-MR100-Outdoor", "TL-MR108"]) assert.equal(routerVariant("tplink", undefined, model), null, model);
    assert.deepEqual(DEVICE_CATALOG.filter((e) => e.section === "dlink").map((e) => [e.model, ...e.families]), [["DWR-2000M"], ["DWR-2101"], ["DWR-953V2"], ["DWR-960", "dlink"], ["DWR-961", "dlink"]]);
  });

  it("gives every feature of the console one column", () => {
    assert.deepEqual(FEATURE_COLUMNS.flatMap((module) => module.features).sort(), [...DEVICE_FEATURES].sort(), "every feature in exactly one module");
    for (const module of FEATURE_COLUMNS) assert.equal(module.parts === undefined, module.features.length === 1, `${module.en}: a module of several features names them`);
  });

  it("marks the features checked on the verified model ✓, and another HiLink model from what FengSui does on it", () => {
    const en = supportedDevicesSection("en");
    // The status reads and the cellular settings came later: the reads follow the facts (an indoor CPE
    // has no battery); of the writes, the ones checked on it in person are filed (issue #3: the mode and
    // the operator ✓, roaming and the counters but no APN or limit △, USSD switched off —), the rest is
    // not done on it; internet blocking and the LAN writes were filed after them (issue #999), so only the
    // UPnP port list and the router log are △ in that column; everything else is verified (the router-side
    // scan few interfaces have takes nothing from the nearby cells, which are read there)
    const later = FEATURE_COLUMNS.map((module) => module.features.includes("firewallMacFilter") || module.features.includes("dhcpReservation") || module.features.every((feature) => STATUS_READ_FEATURES.includes(feature as StatusReadFeature) || isCellularWriteFeature(feature)));
    assert.deepEqual(later.filter(Boolean).length, 8);
    const filed: Readonly<Record<string, string>> = { accessControl: "✓", battery: "—", simCard: "△", networkMode: "✓", roaming: "△", ussd: "—", deviceNickname: "✓/✓/✓/✓/✓/△/✓/△" };
    assert.deepEqual(rows(en, "huawei")[0], ["H168-383", "Indoor CPE", ...FEATURE_COLUMNS.map((module, i) => (!later[i] ? "✓" : (filed[module.features[0] ?? ""] ?? ""))), ""], "the verified model: verified, and the cellular settings checked on it");
    assert.match(en, /- △ Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point \(APN\) and the data limit here yet \(every model in this table\)/);
    // Generic reads and writes ?; nearby cells, the locks, the switches and access control △: the H168-383's
    // requests where identification finds their endpoints (the conditions under the table)
    assert.deepEqual(marksOf(en, "huawei", "B535-232")?.slice(0, LEGACY), ["?", "△", "?", "?", "△", "△", "?", "?", "△", "△", "—"]);
    // The cellular settings on a HiLink model: the mode and the operator, roaming and the traffic counters (no APN or limit), USSD
    assert.deepEqual(marksOf(en, "huawei", "B535-232")?.slice(LEGACY), ["△", "", "?", "△", "?", "△"]);
    assert.match(en, /- △ Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point \(APN\) and the data limit here yet/);
    assert.deepEqual(marksOf(en, "soyealink", "B535-333"), marksOf(en, "huawei", "B535-232"), "another maker on the same interface marks the same");
    const notes = en.split('<a id="brand-huawei"></a>')[1]?.split('<a id="brand-brovi"></a>')[0] ?? "";
    assert.match(notes, /- △ Band lock: 4G bands come from the list the router advertises; 5G band locking uses the H168-383's request \(`net\/lock-freq`\) and is offered only where that endpoint reports a 5G part at identification \(every model but the H168-383 and H165-383\)\./);
    assert.match(notes, /- △ Cell lock: uses the H168-383's request \(`net\/lock-freq`\), offered only where that endpoint answers at identification/);
    assert.match(notes, /- A USB modem connects only in HiLink mode, with its web interface \(E8231, E8372h-153/);
  });

  it("marks another brand's model from what its interface implements: ? where FengSui does it, empty where it does nothing yet", () => {
    for (const family of DRIVER_FAMILIES) {
      // A model with nothing particular to it, on the family's own form of its interface
      const entry = DEVICE_CATALOG.find(
        (e) => primaryFamily(e) === family && !MODEL_FACTS.some((f) => f.family === family && f.models?.some((name) => catalogMatches(e, name))) && routerVariant(family, undefined, e.model) === null
      );
      assert.ok(entry, family);
      for (const feature of DEVICE_FEATURES) {
        const mark = supportMark(family, displayName(entry), feature);
        // The family's own form of its interface: a fact of another form does not apply
        const conditions = MODEL_FACTS.filter((fact) => fact.family === family && !fact.models && !fact.forms && (fact.variant ?? null) === null && fact.features.includes(feature));
        // A form without the hardware (a CPE's battery) is —
        const absent = MODEL_FACTS.some((fact) => fact.family === family && fact.effect === "absent" && entry.form !== null && fact.forms?.includes(entry.form) === true && fact.features.includes(feature));
        const expected = absent ? "—" : !familyImplements(family, feature) ? "" : conditions.length > 0 ? "△" : "?";
        assert.equal(mark, expected, `${family} ${feature}`);
      }
      // Each brand's writes are its own list: a write one driver gains later changes that brand's rows alone
      const sms = SMS_FAMILIES.includes(family);
      assert.deepEqual([...ROUTER_FAMILY_FACTS[family].writes], DRIVER_WRITES[family], `${family}: what its driver writes today`);
      assert.equal(familyImplements(family, "smsRead"), sms, `${family}: SMS where its interface is on record`);
    }
    assert.equal(familyImplements("huawei", "smsRead"), true);
    // Done in part: reboot without redial is △, and the note says which part
    const zh = supportedDevicesSection("zh-CN");
    assert.equal(marksOf(zh, "fiberhome", "LG6121F")?.[6], "△");
    assert.match(zh.split('<a id="brand-fiberhome"></a>')[1]?.split('<a id="brand-')[0] ?? "", /- △ 「重启与重拨」：只有重启，重拨烽燧在这里还没有做（这一节的全部型号）。/);
    assert.equal(marksOf(zh, "pinsu", "R200C")?.[6], "?/△", "Pinsu redials where its firmware has the mobile data switch");
    // Never — for "not done yet": only where the hardware is missing (a battery) or a report says the router lacks it
    const battery = 2 + FEATURE_COLUMNS.findIndex((module) => module.features.includes("battery"));
    const reported = (model: string | undefined): number[] =>
      UNSUPPORTED_FEATURES.filter((e) => e.model === model || DEVICE_CATALOG.some(entry => displayName(entry) === model && catalogMatches(entry, e.model) && entry.families.includes(e.family))).map((e) => 2 + FEATURE_COLUMNS.findIndex((module) => module.features.includes(e.feature)));
    for (const cells of rows(supportedDevicesSection("en"))) {
      const offset = cells.length - FEATURE_COLUMNS.length - 3;
      const allowed = [battery, ...reported(cells[0])].map((column) => column + offset);
      cells.forEach((cell, i) => assert.ok(cell !== "—" || allowed.includes(i), `${cells[0]}: — outside the Battery column and what a report says it lacks`));
    }
    // The H168-383 reports USSD switched off (issue #3); the H165-383 has its own report test.
    assert.deepEqual(UNSUPPORTED_FEATURES.filter((entry) => entry.model === "H168-383"), [{ family: "huawei", model: "H168-383", feature: "ussd", issue: 3 }]);
    // Nothing implemented: the whole row stays empty, and the brand's table says what the notes have of such models
    assert.deepEqual(marksOf(supportedDevicesSection("en"), "dlink", "D-Link DWR-2000M"), FEATURE_COLUMNS.map(() => ""));
    assert.deepEqual(marksOf(supportedDevicesSection("en"), "tplink", "TL-TR961 5G"), FEATURE_COLUMNS.map(() => ""));
    assert.match(supportedDevicesSection("en"), /no public record names how they report the signal[^\n]+\(every model but the D-Link DWR-960 and D-Link DWR-961\)\./);
    assert.match(zh, /公开资料里找不到它们读取信号的接口[^\n]+（除 D-Link DWR-960 和 D-Link DWR-961 外的全部型号）。/);
    // A model on the DWR web interface: no lock and no nearby cells there (empty, not —), its own reads and writes ?
    const dwr = marksOf(supportedDevicesSection("en"), "dlink", "D-Link DWR-960") ?? [];
    const column = (feature: string): string | undefined => dwr[FEATURE_COLUMNS.findIndex((module) => (module.features as ReadonlyArray<string>).includes(feature))];
    assert.deepEqual(["telemetry", "neighbors", "bandLock", "cellLock", "topology", "smsRead", "battery", "ussd"].map(column), ["△", "", "", "", "?", "△/?", "", "?"]);
    // TP-Link's two forms differ, and the table follows the form each model is on record with
    const tplink = (model: string, feature: string): string | undefined => (marksOf(supportedDevicesSection("en"), "tplink", model) ?? [])[FEATURE_COLUMNS.findIndex((module) => (module.features as ReadonlyArray<string>).includes(feature))];
    assert.deepEqual(["telemetry", "smsRead", "ussd", "bandLock", "reboot"].map((feature) => tplink("Archer MR600", feature)), ["△", "?", "?", "△", "?"]);
    assert.deepEqual(["telemetry", "smsRead", "ussd", "bandLock", "reboot"].map((feature) => tplink("Archer NX200", feature)), ["?", "△/?", "?", "△", "?"]);
    assert.deepEqual([tplink("NX510v", "ussd"), tplink("NX540v", "cellLock"), tplink("Archer MR600", "antenna"), tplink("Archer MR600", "apn"), tplink("Archer NX200", "apn")], ["?", "△", "△", "?", "?"]);
    // The Deco line: the signal and the mesh's devices, a restart, no SMS in its page
    assert.deepEqual(["telemetry", "topology", "smsRead", "ussd", "reboot"].map((feature) => tplink("Deco X50-5G", feature)), ["△", "?", "", "", "△"]);
  });

  it("gives the Pinsu routers, which FengSui knows under one name, a row of their own that a report turns into ✓", () => {
    const row = rows(supportedDevicesSection("en"), "pinsu").find((cells) => cells[0] === "Pinsu");
    assert.ok(row, "a row named as FengSui names them");
    assert.equal(row[1], "", "any form: the router does not say");
    assert.match(supportedDevicesSection("zh-CN"), /- 每台品速路由器都按这一行算[^\n]*（Pinsu）。/);
    const report: VerifiedFeature = { family: "pinsu", model: "Pinsu", softwareVersion: "1.0", feature: "bandLock", access: "write", issue: 50 };
    assert.equal(supportMark("pinsu", "Pinsu", "bandLock", [report]), "✓");
    assert.equal(supportMark("pinsu", "R200C", "bandLock", [report]), "?", "the named models stay as they were");
    assert.equal(deviceSupportRow("pinsu", "Pinsu").model, "Pinsu", "FengSui settings → Device finds the row");
  });

  it("says under each brand's table where a cell lock takes effect only later, for every brand whose facts say so", () => {
    const zh = supportedDevicesSection("zh-CN");
    const en = supportedDevicesSection("en");
    for (const family of Object.keys(ROUTER_FAMILY_FACTS) as RouterFamily[]) {
      const effect = ROUTER_FAMILY_FACTS[family].cellLockEffect;
      const row = deviceSupportRow(family, null);
      const notes = row.notes.map((note) => note.en).join("\n");
      if (effect === "restart") assert.match(notes, /takes effect once the router restarts, and so does its removal/, family);
      else if (effect === "unlock-toggle") assert.match(notes, /once the network mode is switched or it restarts/, family);
      else assert.doesNotMatch(notes, /takes effect once the router restarts|network mode is switched or it restarts/, family);
    }
    assert.match(zh, /- 锁小区要重启路由器后才生效，解除也一样/);
    assert.match(en, /- After a cell lock is removed, the router goes back to the cell it would choose once the network mode is switched or it restarts/);
  });

  it("writes what is particular to a model as a fact, and the generator turns each into △ and a note under its brand's table", () => {
    const zh = supportedDevicesSection("zh-CN");
    const en = supportedDevicesSection("en");
    // Each fact names models the catalog has on its interface
    for (const fact of MODEL_FACTS) {
      for (const name of fact.models ?? []) assert.ok(DEVICE_CATALOG.some((e) => e.families.includes(fact.family) && catalogMatches(e, name)), `${fact.family}: ${name}`);
      // A form of the interface the family has
      if (typeof fact.variant === "string") assert.ok(ROUTER_FAMILY_FACTS[fact.family].variants?.[fact.variant], `${fact.family}: ${fact.variant}`);
      assert.ok(fact.zh && fact.en);
    }
    // Huawei: the models the table says lock 4G bands on lock-freq are exactly the ones the driver sends that way
    const huawei = DEVICE_CATALOG.filter((e) => e.families.includes("huawei")).map((e) => e.model);
    assert.deepEqual(huawei.filter((name) => lteOnLockFreq(name)).sort(), [...HUAWEI_LTE_ON_LOCK_FREQ_MODELS].sort());
    assert.ok(MODEL_FACTS.some((fact) => fact.family === "huawei" && fact.models === HUAWEI_LTE_ON_LOCK_FREQ_MODELS && fact.features.includes("bandLock")));
    // ZTE: the goform models the page says open their developer options are exactly the ones the driver opens them on
    const goform = DEVICE_CATALOG.filter((e) => e.families.includes("zte-goform")).map((e) => e.model);
    assert.deepEqual(goform.filter((name) => wantsDeveloperMode({ hardwareVersion: "", modelName: name })).sort(), [...ZTE_DEVELOPER_OPTION_MODELS].sort());
    assert.equal(marksOf(zh, "zte", "MC889")?.[4], "△");
    assert.deepEqual([marksOf(zh, "zte", "MC8020")?.[4], marksOf(zh, "zte", "MC8020")?.[5], marksOf(zh, "zte", "MC801A")?.[4]], ["△", "△", "?"]);
    assert.match(zh, /- △ 「锁频段」、「锁小区」：锁定前，烽燧会先用同一个管理密码打开路由器的开发者选项，并在这次写入的记录里写明；被拒之后不会反复再发（MC888 Ultra、MC888 Pro、MC888、MC888S、MC8020、MC889 Pro、MC889A Pro、MC889 和 MC8830）。/);
    // The F50 family opens none, and its cell lock is on record as working without a restart
    for (const name of ZTE_F50_MODELS) assert.equal(zteBranch({ hardwareVersion: "", modelName: name }), 5, name);
    assert.deepEqual([marksOf(zh, "zte", "F50")?.[4], marksOf(zh, "zte", "F50")?.[5]], ["?", "?"]);
    assert.match(zh, /- 例外：这几款锁小区可能马上生效[^\n]*（U30 Air、F50 Pro 和 F50）。/);
    assert.match(en, /- Exception: on these a cell lock can take effect at once[^\n]*\(U30 Air, F50 Pro and F50\)\./);
    // zWRT locks 5G cells only; NRadio's 5G bands hang on the module; OpenWrt reboots the module; Fibocom's modes
    assert.equal(marksOf(en, "zte", "G5TS (MC8520)")?.[5], "△");
    assert.equal(marksOf(en, "zte", "U60 Pro (MU5250)")?.[5], "?", "a fact of one model only");
    assert.match(en, /- △ Cell lock: a 4G cell lock may not work, and public records disagree: one project says its interface takes none, another locked a 4G cell on a real router with firmware B05; 5G cells lock \(G5TS \(MC8520\)\)\./);
    assert.deepEqual([marksOf(en, "nradio", "C8-668GL")?.[4], marksOf(en, "nradio", "C8-668GL")?.[5]], ["△", "△"]);
    assert.match(en, /- △ Band lock, Cell lock, Network mode & operator: the band lock, the cell lock and the network mode are experimental and may not work on a given model/);
    assert.deepEqual([marksOf(en, "openwrt", "Quectel RM520N-GL")?.[4], marksOf(en, "openwrt", "Fibocom FM350-GL")?.[4], marksOf(en, "openwrt", "Quectel RM520N-GL")?.[6]], ["?", "△", "△"]);
    assert.match(en, /- △ Reboot & redial: "Reboot" restarts the cellular module, not the whole router \(every model in this table\)\./);
    // A note that changes no mark: Tozed's encrypted builds
    assert.match(zh, /- 有些运营商定制固件给接口加了一层加密，烽燧连不上这样的固件（除 ZLT T10D MAX 外的全部型号）。/);
    // A ZLT router on ZTE's chip platform sits in its maker's section and connects through ZTE's interface
    assert.equal(findCatalogModel("zte-goform", "ZLT T10D MAX")?.section, "tozed");
    assert.equal(findCatalogModel("tozed", "ZLT T10D MAX"), null);
    assert.deepEqual(marksOf(zh, "tozed", "ZLT T10D MAX")?.slice(3, 6), ["?", "△", "△"]);
    assert.match(zh, /- △ 「锁频段」、「锁小区」：这类 4G 固件的接口资料里没有锁频段和锁小区的指令，[^\n]*（ZLT T10D MAX）。/);
    // One the notes put on two interfaces names both, and connects through the one detection finds first
    assert.deepEqual(findCatalogModel("tozed", "ZLT M30S")?.families, ["tozed", "zte-goform"]);
    assert.equal(findCatalogModel("zte-goform", "ZLT M30S")?.model, "ZLT M30S");
    // The legend: four marks and the empty cell, nothing more than the table needs
    const legend = zh.split("\n<a id=")[0] ?? "";
    for (const mark of ["**✓ 已验证**", "**? 等待回报**", "**△ 部分支持或有条件**", "**— 不支持**", "空白：烽燧还没有做。"]) assert.ok(legend.includes(mark), mark);
    assert.ok(legend.includes("路由器或它的接口没有这项功能（比如室内 CPE 没有电池），或者有人实测过不能用"), legend);
    // A cell whose parts differ shows both marks, and the legend then says how to read them
    assert.equal(marksOf(zh, "openwrt", "Quectel RM520N-GL")?.[3], "?/△");
    assert.match(zh, /- △ 「短信」：发送短信要路由器装有 QModem；没有装的固件上，烽燧能读取和删除短信，不能发送（这一节的全部型号）。/);
    assert.ok(legend.includes("一格里有几个符号时，依次对应这一列包含的功能：「附近的基站」是读取 / 让路由器扫描，「短信」是读取 / 发送与管理"), legend);
    assert.ok(legend.includes("「接口」一列有两套时，自动识别选第一套"), legend);
  });

  it("marks a model speaking another form of its brand's interface by what that form has, and gives it that form's facts alone", () => {
    const en = supportedDevicesSection("en");
    // The Pro series: signal (△: the key on record), SMS read ? and marking read △, the locks and airplane mode from public records ?, the restart without a redial and the network mode without operator choice △, mobile data ?, of the data settings roaming alone △; the rest stays empty
    assert.deepEqual(marksOf(en, "fiberhome", "LG6851F"), ["△", "", "", "?/△", "?", "?", "△", "?", "", "", "", "", "?", "△", "△", "", ""]);
    assert.deepEqual(marksOf(en, "fiberhome", "LG6121F")?.slice(0, LEGACY), ["?", "?", "", "△", "?", "?", "△", "", "", "", ""]);
    const pro = ROUTER_FAMILY_FACTS.fiberhome.variants?.["pro"];
    assert.ok(pro);
    for (const feature of DEVICE_FEATURES) {
      const implemented: boolean = (pro.writes as ReadonlyArray<string>).includes(feature) || (pro.reads as ReadonlyArray<string>).includes(feature);
      assert.equal(supportMark("fiberhome", "LG6851F", feature) !== "", implemented, feature);
    }
    assert.equal(supportMark("fiberhome", "LG6121F", "bandLock"), "?");
    // The first series' SMS conditions name every model but the Pro one; a model the list lacks still gets them
    assert.match(en, /deletes a whole conversation at a time \(every model but the LG6851F\)/);
    assert.equal(supportMark("fiberhome", "LG9999", "smsWrite"), "△");
    const row = deviceSupportRow("fiberhome", "LG6851F");
    assert.ok(row.notes.some((n) => n.en.startsWith("FiberHome's Pro series")));
    assert.ok(!row.notes.some((n) => n.en.includes("whole conversation")));
    // The row of the router in use follows the form its driver reported, listed or not
    assert.deepEqual(deviceSupportRow("fiberhome", "LG9999", { variant: "pro" }).modules.map((m) => m.mark), ["△", "", "", "?/△", "?", "?", "△", "?", "", "", "", "", "?", "△", "△", "", ""]);
    assert.equal(deviceSupportRow("fiberhome", "LG6851F", { variant: null }).modules[4]?.mark, "?", "its driver found the family's own form");
    assert.equal(deviceSupportRow("fiberhome", "LG6121F", { variant: "elsewhere" }).modules[4]?.mark, "?", "a form the family does not have");
    // NRadio's first generation has none of what NROS 2 brought; a model on record with it goes by what its driver reports
    assert.equal(supportMark("nradio", "C2000 Max", "smsRead"), "?");
    assert.equal(supportMark("nradio", "C8-668GL", "smsRead"), "");
    assert.equal(deviceSupportRow("nradio", "C2000 MAX", { variant: "nros1" }).modules[3]?.mark, "");
    assert.deepEqual(DEVICE_CATALOG.filter((e) => e.section === "nradio" && routerVariant("nradio", undefined, e.model) === null).map((e) => e.model), ["C2000 Max", "C2000 Pro"]);
  });

  it("lists the newer ZTE models that speak zWRT alone, under the names their routers report, with what is on record of each", () => {
    const zh = supportedDevicesSection("zh-CN");
    const en = supportedDevicesSection("en");
    for (const [code, shown, form] of [
      ["MC7500", "G5 Plus (MC7500)", "outdoor"],
      ["MC7520", "G5 Max (MC7520)", "outdoor"],
      ["MC7530CA", "G5 Max (MC7530CA)", "outdoor"],
      ["MC8532B", "G5 Pro (MC8532B)", "indoor"],
      ["G5TC", "G5TC (MC7523)", "indoor"],
      ["MC7523", "G5TC (MC7523)", "indoor"],
    ] as const) {
      const found = findCatalogModel("zte-zwrt", code);
      assert.ok(found, code);
      assert.deepEqual([displayName(found), found.form, found.families], [shown, form, ["zte-zwrt"]], code);
      assert.equal(findCatalogModel("zte-goform", code), null, `${code} is on record with this interface alone`);
    }
    // ZTE's own guide names the MC7510 "G5F(MC7510)", an outdoor unit; it was listed without its code
    const g5f = findCatalogModel("zte-zwrt", "MC7510");
    assert.deepEqual(g5f && [displayName(g5f), g5f.form], ["G5F (MC7510)", "outdoor"]);
    assert.equal(findCatalogModel("zte-zwrt", "G51F"), g5f);
    // The names two models share still find the one that was listed first
    assert.equal(findCatalogModel("zte-zwrt", "G5 Pro")?.code, "MC8512");
    // Nobody verified any of them: ? but for what the record says otherwise
    assert.equal(supportMark("zte-zwrt", "MC8532B", "telemetry"), "?");
    assert.equal(supportMark("zte-zwrt", "MC7530CA", "bandLock"), "?");
    assert.equal(supportMark("zte-zwrt", "MC7520", "neighbors"), "△");
    assert.equal(supportMark("zte-zwrt", "MC7530CA", "neighbors"), "?");
    assert.equal(supportMark("zte-zwrt", "G5TC", "operatorSelect"), "△");
    assert.equal(supportMark("zte-zwrt", "G5TC", "bandLock"), "△");
    assert.match(en, /firmware B11 refuses all the nearby-cell calls[^\n]*\(G5 Max \(MC7520\)\)/);
    assert.match(zh, /B11 固件拒绝附近基站的全部接口[^\n]*（G5 Max \(MC7520\)）/);
    assert.match(en, /search for operators in a 5G mode[^\n]*\(G5TC \(MC7523\)\)/);
    assert.match(en, /the developer one[^\n]*\(G5 Plus \(MC7500\)\)/);
    assert.match(en, /about 20 seconds[^\n]*\(G5F \(MC7510\)\)/);
  });

  it("names both interfaces of a ZTE model that has two, connects through the one detection picks, and marks the other when it is chosen", () => {
    const u60 = DEVICE_CATALOG.find((e) => e.code === "MU5250");
    assert.ok(u60);
    assert.equal(primaryFamily(u60), "zte-zwrt");
    assert.equal(DETECTION_ORDER.indexOf("zte-zwrt") < DETECTION_ORDER.indexOf("zte-goform"), true);
    const row = rows(supportedDevicesSection("en"), "zte").find((cells) => cells[0] === "U60 Pro (MU5250)");
    assert.deepEqual(row?.slice(1, 3), ["Mobile router", "zWRT · goform"]);
    assert.deepEqual(rows(supportedDevicesSection("en"), "zte").find((cells) => cells[0] === "MC801A")?.slice(1, 3), ["Indoor CPE", "goform"]);
    // A fact of one interface: chosen by hand, the goform interface has no such condition
    assert.equal(supportMark("zte-zwrt", "G5TS (MC8520)", "cellLock"), "△");
    assert.equal(supportMark("zte-goform", "G5TS (MC8520)", "cellLock"), "?");
    // A section of one interface has no Interface column
    assert.ok(!supportedDevicesSection("en").split('<a id="brand-pinsu"></a>')[1]?.split("\n").find((line) => line.startsWith("| Model"))?.includes("Interface"));
  });

  it("links every model nobody verified to a new device report titled with it, and to nothing else", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const all = rows(supportedDevicesSection(locale));
      assert.equal(all.length, DEVICE_CATALOG.length);
      // A model verified by its protocol or by reports asks for none
      const verified = new Set(["H168-383", ...reportVerifiedModels().map((entry) => entry.model)]);
      for (const cells of all.filter((c) => verified.has(c[0] ?? ""))) assert.equal(cells.at(-1), "", cells[0]);
      for (const cells of all.filter((c) => !verified.has(c[0] ?? ""))) {
        const href = /\]\((https:[^)]+)\)$/.exec(cells.at(-1) ?? "")?.[1];
        assert.ok(href, `${cells[0]}: a report link`);
        const url = new URL(href);
        assert.equal(`${url.origin}${url.pathname}`, ISSUE_NEW_URL);
        assert.deepEqual([...url.searchParams.keys()], ["template", "title"]);
        assert.deepEqual([url.searchParams.get("template"), url.searchParams.get("title")], [DEVICE_REPORT_TEMPLATE, `Device report: ${cells[0]}`]);
      }
    }
  });

  it("marks — only from a report, and gives a model only a report names a row under its brand", () => {
    const failed: UnsupportedFeature[] = [
      { family: "huawei", model: "B535-232", feature: "mobileData", issue: 31 },
      { family: "zte-goform", model: "MC999", feature: "cellLock", issue: 32 },
    ];
    assert.equal(supportMark("huawei", "B535-232", "mobileData", [], failed), "—");
    assert.equal(supportMark("fiberhome", "B535-232", "mobileData", [], failed), "", "another brand's router of that name is another router");
    assert.equal(supportMark("zte-goform", "B535-232", "mobileData", [], failed), "?", "and marked from its own brand's facts");
    const en = supportedDevicesSection("en", [], failed);
    assert.equal(marksOf(en, "huawei", "B535-232")?.[7], "—");
    assert.deepEqual(rows(en, "zte").find((cells) => cells[0] === "MC999")?.slice(0, 3), ["MC999", "", "goform"]);
    assert.equal(marksOf(en, "zte", "MC999")?.[5], "—");
    assert.equal(en.includes("(none in the table yet)"), false);
  });

  it("turns a registered report into ✓ for the brand and model it names, and splits a module whose features now differ", () => {
    const verified: VerifiedFeature[] = [
      { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "smsWrite", access: "write", issue: 15 },
      { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "bandLock", access: "write", issue: 12 },
      // A read checked is not the write of the same feature
      { family: "huawei", model: "B535-232", softwareVersion: "11.0.1.2(H7SP2C00)", feature: "reboot", access: "read", issue: 16 },
      // The router's own name for the model finds its row
      { family: "zte-zwrt", model: "MU5250", softwareVersion: "BD_ZTE_MU5250V1.0.0B05", feature: "cellLock", access: "write", issue: 41 },
      { family: "huawei", model: "B999-001", softwareVersion: "1.0", feature: "reboot", access: "write", issue: 21 },
    ];
    const zh = supportedDevicesSection("zh-CN", verified);
    assert.deepEqual(marksOf(zh, "huawei", "B535-232")?.slice(0, LEGACY), ["?", "△", "?", "?/✓", "✓", "△", "?", "?", "△", "△", "—"]);
    assert.ok(zh.includes("- 一格里有几个符号时，依次对应这一列包含的功能：「附近的基站」是读取 / 让路由器扫描，「短信」是读取 / 发送与管理，「重启与重拨」是重启 / 重拨，「路由器开关」是安全开关 / Wi-Fi 7 / 天线，「访问控制」是Wi-Fi 名单和上网时段 / 断外网，「SIM 卡」是状态 / 切换卡槽 / PIN，"), zh);
    assert.equal(marksOf(zh, "zte", "U60 Pro (MU5250)")?.[5], "✓");
    assert.equal(marksOf(zh, "zte", "G5TS (MC8520)")?.[5], "△", "only the model reported");
    assert.deepEqual(rows(supportedDevicesSection("en", verified), "huawei").find((cells) => cells[0] === "B999-001")?.slice(0, 2 + LEGACY), ["B999-001", "", "?", "△", "?", "?", "△", "△", "✓/?", "?", "△", "△", "?"]);
    assert.equal(supportedDevicesSection("en"), supportedDevicesSection("en", VERIFIED_FEATURES), "the table goes by the entries on record");
  });
});

describe("the row of the router the console shows", () => {
  it("finds the model by the name the router reports, on its interface, and carries its marks and notes", () => {
    const row = deviceSupportRow("zte-zwrt", "MU5250");
    assert.deepEqual([row.model, row.section, row.family], ["U60 Pro (MU5250)", "zte", "zte-zwrt"]);
    assert.deepEqual(
      row.modules.map((m) => m.mark).slice(0, LEGACY),
      ["?", "?", "?", "?", "?", "?", "?", "?", "", "", "?"]
    );
    assert.deepEqual(row.modules[5], { zh: "锁小区", en: "Cell lock", mark: "?" });
    assert.deepEqual(
      row.notes.map((n) => n.en).filter((note) => /^Data settings|^SMS is read/.test(note)),
      ["Data settings: data roaming, the access point (APN) and the data limit only; FengSui does not do clearing the traffic counters here yet", "SMS is read from and written to the router's own storage; messages kept on the SIM card are not shown"]
    );
    assert.equal(findCatalogModel("zte-zwrt", " u60 pro ")?.code, "MU5250", "case and spaces aside");
    assert.equal(findCatalogModel("huawei", "MU5250"), null, "only on an interface the model has");
    const h168 = deviceSupportRow("huawei", "H168-383");
    assert.deepEqual(h168.modules.map((m) => m.mark), rows(supportedDevicesSection("en"), "huawei")[0]?.slice(2, -1), "the console's row is the table's");
    // Its notes: what the two LAN readings need, the battery it does not have, and the data settings it has in part
    const lan = h168.notes.filter((n) => n.en.startsWith("LAN & security: "));
    assert.equal(lan.length, 2, "a condition for the UPnP port list and the router log, the two nobody filed for it");
    assert.deepEqual(h168.notes.filter((n) => !lan.includes(n)).map((n) => n.en), ["Battery: only a mobile router has a battery", "SIM card: its status only; FengSui does not do switching slots and the PIN here yet", "Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point (APN) and the data limit here yet"]);
  });

  it("marks the router-side scan where an interface has it, and takes nothing from the column elsewhere", () => {
    const cell = (family: Parameters<typeof deviceSupportRow>[0], model: string, variant?: string | null) => {
      const row = deviceSupportRow(family, model, variant === undefined ? {} : { variant });
      const at = FEATURE_COLUMNS.findIndex((module) => module.id === "neighbors");
      return { mark: row.modules[at]?.mark, notes: row.notes.map((n) => n.en).filter((n) => /scan/i.test(n)) };
    };
    // Few interfaces have it: it comes last in its column, so the symbols of a cell without it still read in order
    assert.deepEqual(FEATURE_COLUMNS.find((module) => module.id === "neighbors")?.features, ["neighbors", "neighborScan"]);
    assert.equal(FEATURES.neighborScan.rare, true);
    // The verified model reads its nearby cells: verified, and not "in part" for a scan its interface does not have
    assert.deepEqual(cell("huawei", "H168-383"), { mark: "✓", notes: [] });
    assert.equal(supportMark("huawei", "H168-383", "neighborScan"), "");
    // A brand without it keeps the mark of the reading
    assert.equal(cell("tozed", "ZLT X999").mark, "?");
    // zWRT has both, each waiting for a report
    assert.deepEqual([supportMark("zte-zwrt", "U60 Pro", "neighbors"), supportMark("zte-zwrt", "U60 Pro", "neighborScan")], ["?", "?"]);
    assert.equal(cell("zte-zwrt", "U60 Pro").mark, "?");
    // The MC8512's list was reported empty (#45); the scan that may fill it waits for a report of its own
    assert.equal(cell("zte-zwrt", "MC8512").mark, "—/?");
    // The one model it must not be sent to: read ?, the scan —, with the reason under the table
    const g5ts = cell("zte-zwrt", "G5TS");
    assert.equal(g5ts.mark, "?/—");
    assert.ok(g5ts.notes.some((n) => n.includes("FengSui does not send it")), g5ts.notes.join(" | "));
    // NRadio: only the second generation's interface has it
    assert.equal(supportMark("nradio", "C2000 Max", "neighborScan"), "△");
    assert.equal(cell("nradio", "C2000 Max").mark, "?/△");
    const first = DEVICE_CATALOG.find((e) => e.section === "nradio" && routerVariant("nradio", undefined, e.model) === "nros1")?.model ?? "";
    assert.equal(supportMark("nradio", first, "neighborScan"), "");
    assert.equal(cell("nradio", first, "nros1").mark, supportMark("nradio", first, "neighbors"));
  });

  it("gives a model the list lacks its brand's defaults and its brand's section", () => {
    const row = deviceSupportRow("tozed", "ZLT X999");
    assert.deepEqual([row.model, row.section], [null, "tozed"]);
    assert.deepEqual(
      row.modules.map((m) => m.mark).slice(0, LEGACY),
      ["?", "?", "", "?/△", "?", "?", "△", "△", "", "", ""]
    );
    assert.ok(row.notes.some((n) => n.zh.startsWith("有些运营商定制固件")), "what the list says of every model of the brand");
    assert.ok(row.notes.some((n) => n.zh.startsWith("短信：能发送短信、删除收到的短信；")), "and what its SMS interface cannot do");
    assert.equal(deviceSupportRow("openwrt", null).section, "openwrt");
    assert.equal(deviceSupportRow("openwrt", "Quectel 5G Module").model, null);
  });

  it("shows ✓ where a report was registered for this router", () => {
    const verified: VerifiedFeature[] = [{ family: "zte-zwrt", model: "MU5250", softwareVersion: "BD_ZTE_MU5250V1.0.0B05", feature: "cellLock", access: "write", issue: 41 }];
    const row = deviceSupportRow("zte-zwrt", "MU5250", { verified });
    assert.equal(row.modules[5]?.mark, "✓");
    assert.ok(!row.notes.some((n) => n.en.startsWith("Cell lock")), "a verified cell needs no condition");
  });
});
