import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GlobalTelemetrySnapshot } from "../src/api-contract.ts";
import type { BatteryStatus, SimCardStatus } from "../src/router-status.ts";
import { airplaneLine, batteryLine, describeLock, loadText, roamingLine, routerUptimeSec, sensorsText, simPinLine, simSlotText, simStateLine, wifiText } from "../web/src/core/status-view.ts";
import { en } from "../web/src/i18n/en.ts";
import type { MessageKey } from "../web/src/i18n/zh-CN.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";

function translator(dict: Readonly<Record<MessageKey, string>>) {
  return (key: MessageKey, params: Record<string, string | number> = {}): string => dict[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
}
const t = translator(en);
const zh = translator(zhCN);

const sim = (over: Partial<SimCardStatus> = {}): SimCardStatus => ({ state: "ready", pinLockEnabled: null, pinAttemptsLeft: null, pukAttemptsLeft: null, slot: null, ...over });
const battery = (over: Partial<BatteryStatus> = {}): BatteryStatus => ({ percent: 64, charging: null, temperatureC: null, minutesToFull: null, minutesToEmpty: null, ...over });

describe("console: the router's status in words (web/src/core/status-view.ts)", () => {
  it("names the SIM card's state, slot and PIN tries, in the colour that says how urgent it is", () => {
    assert.deepEqual(simStateLine(sim(), t), { text: "Ready", tone: "ok" });
    assert.deepEqual(simStateLine(sim({ state: "pin_required" }), t), { text: "Needs its PIN", tone: "bad" });
    assert.deepEqual(simStateLine(sim({ state: "absent" }), zh), { text: "没有插卡", tone: "warn" });
    assert.equal(simStateLine(sim({ state: "error" }), t)?.tone, "bad");
    assert.equal(simStateLine(sim({ state: null }), t), null, "HiLink's status code is shown then");
    assert.equal(simStateLine(null, t), null);
    assert.deepEqual([simSlotText(sim({ slot: { kind: "physical", index: 1 } }), t), simSlotText(sim({ slot: { kind: "embedded", index: 1 } }), t), simSlotText(sim({ slot: { kind: "embedded", index: 2 } }), zh), simSlotText(sim(), t)], [
      "Physical card",
      "Built-in (eSIM)",
      "内置卡 2（eSIM）",
      null,
    ]);
    assert.deepEqual(simPinLine(sim({ pinLockEnabled: true, pinAttemptsLeft: 3, pukAttemptsLeft: 10 }), t), { text: "Asked at start · PIN 3 · PUK 10 tries left", tone: "plain" });
    assert.equal(simPinLine(sim({ pinAttemptsLeft: 1 }), t)?.tone, "warn");
    assert.equal(simPinLine(sim({ pinAttemptsLeft: 0, pukAttemptsLeft: 10 }), t)?.tone, "bad");
    assert.deepEqual(simPinLine(sim({ pinLockEnabled: false }), zh), { text: "没开", tone: "plain" });
    assert.equal(simPinLine(sim(), t), null, "nothing reported: no row");
  });

  it("words roaming and airplane mode, a row only where the router says", () => {
    assert.deepEqual(roamingLine({ active: true, dataAllowed: false }, t), { text: "Roaming · data off abroad", tone: "warn" });
    assert.deepEqual(roamingLine({ active: null, dataAllowed: true }, zh), { text: "漫游时用数据", tone: "plain" });
    assert.deepEqual([roamingLine({ active: null, dataAllowed: null }, t), roamingLine(null, t)], [null, null]);
    assert.deepEqual(airplaneLine(true, t), { text: "On · no mobile connection", tone: "bad" });
    assert.deepEqual(airplaneLine(false, t), { text: "Off", tone: "plain" });
    assert.equal(airplaneLine(null, t), null);
  });

  it("puts the battery in one line: charge, charging, the router's estimate and its temperature", () => {
    assert.deepEqual(batteryLine(battery({ charging: true, minutesToFull: 92, temperatureC: 36.4 }), t, "en"), { text: "64% · charging · full in about 1h 32m · 36 °C", tone: "ok" });
    assert.deepEqual(batteryLine(battery({ percent: 18, charging: false, minutesToEmpty: 50 }), zh, "zh-CN"), { text: "18% · 用电池 · 约还能用 50 分钟", tone: "warn" });
    assert.equal(batteryLine(battery({ percent: 8, charging: false }), t, "en")?.tone, "bad");
    assert.equal(batteryLine(battery({ percent: 8, charging: true }), t, "en")?.tone, "ok", "low but charging");
    assert.equal(batteryLine(battery({ percent: 15 }), t, "en")?.text, "15%");
    assert.deepEqual([batteryLine(battery({ percent: null }), t, "en"), batteryLine(null, t, "en")], [null, null]);
  });

  it("words the load, Wi-Fi and the sensors, and leaves out what the router does not report", () => {
    assert.equal(loadText({ uptimeSec: null, cpuPercent: 12, memoryPercent: 40 }, t), "CPU 12% · memory 40%");
    assert.equal(loadText({ uptimeSec: 60, cpuPercent: null, memoryPercent: 40 }, zh), "内存 40%");
    assert.equal(loadText({ uptimeSec: 60, cpuPercent: null, memoryPercent: null }, t), null);
    assert.equal(wifiText({ enabled: true, guestEnabled: false }, t), "On · guest network off");
    assert.equal(wifiText({ enabled: null, guestEnabled: null }, t), null);
    assert.equal(
      sensorsText(
        [
          { kind: "modem_4g", name: null, celsius: 46 },
          { kind: "pa", name: null, celsius: 44.2 },
          { kind: "other", name: "aoss-0-usr", celsius: 38 },
          { kind: "other", name: null, celsius: 30 },
        ],
        t
      ),
      "4G modem 46 · PA 44 · aoss-0-usr 38 · Other 30 °C"
    );
    assert.equal(sensorsText([{ kind: "modem", name: null, celsius: 46 }], t), null, "one value is the temperature row itself");
  });

  it("shows no uptime for a router that reports none of its own", () => {
    const telemetry = { device: { uptimeSec: 3600 }, capturedAtMs: 1_000_000 } as unknown as GlobalTelemetrySnapshot;
    assert.equal(routerUptimeSec(telemetry, 1_010_000), 3610);
    assert.equal(routerUptimeSec({ ...telemetry, unavailable: ["uptime"] }, 1_010_000), null);
    assert.equal(routerUptimeSec(null, 0), null);
  });
});

it("describes the real standalone and non-standalone restrictions including an empty group", () => {
  const name = (sa: number[], nsa: number[]) => describeLock({ t: translator(en) }, {
    mode: "band_lock", cellLock: null, updatedAtIso: "", lteBands: [3], nrBands: [41, 78],
    bandReadback: { lteBands: [3], nrBands: sa, nrNsaBands: nsa, networkMode: null },
  });
  assert.equal(name([41], [78]), "Band lock · B3 · SA N41 · NSA N78");
  assert.equal(name([], [78]), "Band lock · B3 · SA none · NSA N78");
  assert.equal(name([41], []), "Band lock · B3 · SA N41 · NSA none");
  assert.equal(name([41], [41]), "Band lock · B3 · N41");
});

it("distinguishes all from no standalone or non-standalone bands on a grouped form", () => {
  const name = (sa: number[] | "all", nsa: number[] | "all") => describeLock({ t: translator(en) }, {
    mode: "band_lock", updatedAtIso: "", lteBands: "all", nrBands: [41], cellLock: null,
    bandReadback: { lteBands: "all", nrBands: sa, nrNsaBands: nsa, networkMode: null },
  });
  assert.equal(name([], "all"), "Band lock · LTE all · SA none · NSA all");
  assert.equal(name("all", []), "Band lock · LTE all · SA all · NSA none");
  assert.equal(name([41], "all"), "Band lock · LTE all · SA N41 · NSA all");
});

it("marks only the unresolved radio groups as pending after a silent lock reading", () => {
  const name = (pending: { lteBands?: number[]; nrBands?: number[]; nrNsaBands?: number[] }) => describeLock({ t: translator(en) }, {
    mode: "band_lock", updatedAtIso: "", lteBands: [3], nrBands: [78], cellLock: null,
    bandReadback: { lteBands: [1], nrBands: [41], nrNsaBands: [41], networkMode: null, unconfirmed: pending },
  });
  assert.equal(name({ nrBands: [78], nrNsaBands: [78] }), "Band lock · B3 · NR pending");
  assert.equal(name({ nrNsaBands: [78] }), "Band lock · B3 · SA N41 · NSA pending");
  assert.equal(name({ nrBands: [78] }), "Band lock · B3 · SA pending · NSA N41");
  assert.equal(name({ lteBands: [3] }), "Band lock · LTE pending · N41");
});

it("never describes a partially read unlock as a confirmed setting", () => {
  assert.equal(describeLock({ t: translator(en) }, {
    mode: "band_lock", updatedAtIso: "", lteBands: "all", nrBands: [], cellLock: null,
    bandReadback: { lteBands: "all", nrBands: "all", networkMode: null, unconfirmed: { fullReset: { nr: true, mode: true, cells: ["LTE"] } } },
  }), "Unlock pending confirmation");
});
