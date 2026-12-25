import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { WanSelfHeal } from "../src/self-heal.ts";
import type { ExperimentalLockChange } from "../src/cpe-controls.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { CpeControlValidationError, type GlobalTelemetrySnapshot } from "../src/cpe-domain.ts";
import { type WriteResultRecord, isWriteResultRecord } from "../src/device-access.ts";
import { CONTROL_FEATURES, type ControlAction, WRITE_FEATURES, type WriteFeature, CELLULAR_WRITE_FEATURES } from "../src/features.ts";
import { isProtocolVerified } from "../src/firmware.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { type ControlAppliedEvent, type ControlAuditEvent, DeviceNotIdentifiedError, DeviceReadOnlyError, DeviceWriteDisabledError } from "../src/scheduler.ts";
import { ContactBook } from "../src/sms/contacts.ts";
import { SmsMirrorStore } from "../src/sms/mirror.ts";
import { SmsService } from "../src/sms/service.ts";
import { type AlertEventRecord, EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { unconfirmedWrite } from "../web/src/core/device-access-view.ts";
import { type FamilySms, type FamilyWrites, blockNetwork, createCpeFamily } from "./helpers/cpe-family.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { passRadioWaits } from "./helpers/radio-waits.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";

/**
 * On a model nobody verified, the write gate has the writes FengSui implements for the router open
 * by default: such a write goes the generic way (appendix A.11), is read back, recorded without any
 * value and alerted on when the read-back differs. One its owner turned off, and every write the
 * router showed no sign of, is refused before any session; what the H168-383's verification covers has
 * no switch and writes as it always did. Mocks and placeholders only, no network.
 */

const MODEL = "B535-232";
/** A model nobody confirmed a written form of `all_bands` on: the list goes out first, then the mask. The H165-383 gets the list alone (#71). */
const UNCONFIRMED = "H138-380";
/** A sibling of the H168-383, which nobody confirmed a form on either: the mask goes out first, then the list. */
const MASK_FIRST = "H168-381";
/** B1/B3/B7/B8/B20/B32 and B66, a band the H168-383 does not have. */
const ADVERTISED_MASK = "200000000800800C5";
const ENDPOINTS: Readonly<Record<string, string>> = {
  "/api/net/net-mode-list": `<response><LTEBandList><LTEBand><Name>LTE</Name><Value>${ADVERTISED_MASK}</Value></LTEBand></LTEBandList></response>`,
  "/api/net/net-mode": `<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>${ADVERTISED_MASK}</LTEBand></response>`,
  "/api/monitoring/traffic-statistics": "<response><CurrentConnectTime>3600</CurrentConnectTime></response>",
};
const MAILBOX: ReadonlyArray<FamilySms> = [
  { index: 40001, phone: "+353830000001", content: "Dinner at 7?", date: "2026-11-02 18:00:00", smstat: "0", box: 1 },
  { index: 40002, phone: "DemoBank", content: "Your DemoBank code is 482913", date: "2026-11-02 19:00:00", smstat: "0", box: 1 },
  { index: 39001, phone: "+353830000001", content: "See you there", date: "2026-11-02 18:05:00", smstat: "3", box: 2 },
];

async function checkMixedRecovery({ fx, cpe }: { fx: ReturnType<typeof fixture>; cpe: ReturnType<typeof createCpeFamily> },
  path: "lock-freq" | "net-mode", edit: "lte" | "nr" | "none") {
  const { scheduler, controls, monitor } = fx.core;
  let clock = Date.now();
  const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
  controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
  try {
    await controls.lockBands(edit === "nr" ? { nrBands: [78] } : { lteBands: [1] });
    if (edit === "nr") cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
    if (edit === "lte") {
      if (path === "net-mode") cpe.settings.netMode.LTEBand = "4";
      else cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 3 }] };
    }
    const lock = await controls.lockCell(edit === "nr" ? { rat: "LTE", band: 1, arfcn: 300, pci: 211 }
      : { rat: "NR", band: 78, arfcn: 650000, pci: 142 });
    cpe.setConnectionStatus("902");
    const snap = await monitor.refreshTelemetry();
    assert.ok(snap);
    clock = Date.parse(lock.updatedAtIso) + 180_000;
    await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
    const { lte, nr } = cpe.settings.lockFreq;
    assert.equal((edit === "nr" ? lte : nr)?.mode, 0);
    if (edit === "nr") assert.deepEqual(nr?.entries.map(e => e.band), [41]);
    else if (path === "net-mode") assert.equal(cpe.settings.netMode.LTEBand, edit === "lte" ? "4" : "7fffffffffffffff");
    else assert.deepEqual(lte.entries.map(e => e.band), edit === "lte" ? [3] : []);
  } finally { await heal.stop(); await fx.cleanup(); }
}

async function checkCellMask({ fx, cpe }: { fx: ReturnType<typeof fixture>; cpe: ReturnType<typeof createCpeFamily> },
  scenario: "missing" | "conflicting" | "other") {
  const { scheduler, controls, monitor } = fx.core;
  const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0 });
  controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
  try {
    if (scenario === "other") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
    const lock = await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, ...(scenario === "conflicting" ? {} : { pci: 211 }) });
    if (scenario === "other") cpe.settings.lockFreq.nr!.allBands = "41,78";
    else if (scenario === "missing") cpe.settings.lockFreq.lte = { mode: 2, entries: [], allBands: "1" };
    else cpe.settings.lockFreq.lte.allBands = "1,3";
    cpe.setConnectionStatus("902");
    const count = posts(cpe).length;
    const undo = () => controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true);
    assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
    assert.equal(posts(cpe).length, count);
    if (scenario === "other") cpe.settings.lockFreq.nr!.allBands = "78";
    else cpe.settings.lockFreq.lte = { mode: scenario === "missing" ? 2 : 1,
      entries: [{ band: 3, freq: 1850, ...(scenario === "missing" ? { pci: 211 } : {}) }], allBands: "4" };
    assert.ok((await undo()).applied);
  } finally { await heal.stop(); await fx.cleanup(); }
}

function fixture(router: { fetchImpl: typeof fetch; password: string }) {
  const dir = tempDir("fengsui-xgate-");
  const stateStore = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "xgate_key" });
  const core = createFengSuiCore({
    connection: mockConnection(router, { requestTimeoutMs: 2000 }),
    stateStore,
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
    pollIntervalMs: 600_000,
    neighborScanIntervalMs: 600_000,
  });
  core.monitor.init();
  const cipher = StorageCipher.fromSecret("xgate_key");
  const contacts = new ContactBook({ filePath: path.join(dir, "contacts.json"), cipher, defaultCountryCode: "+353" });
  const mirror = new SmsMirrorStore({ filePath: path.join(dir, "sms.json"), cipher, defaultCountryCode: "+353", contacts });
  const sms = new SmsService({ scheduler: core.scheduler, monitor: core.monitor, mirror, contacts, defaultCountryCode: "+353", sleep: async () => undefined });
  const audits: ControlAuditEvent[] = [];
  const applied: ControlAppliedEvent[] = [];
  const alerts: AlertEventRecord[] = [];
  core.scheduler.on("control:audit", (event: ControlAuditEvent) => audits.push(event));
  core.scheduler.on("control:applied", (event: ControlAppliedEvent) => applied.push(event));
  core.scheduler.on("alert", (alert: AlertEventRecord) => alerts.push(alert));
  return {
    core,
    sms,
    audits,
    applied,
    alerts,
    /** Leave only these writes on: every other one is turned off for this model, as its owner would in FengSui settings → Device. */
    only: (...features: WriteFeature[]) => core.scheduler.device.setDisabledWrites(WRITE_FEATURES.filter((feature) => !features.includes(feature)).map((feature) => ({ model: MODEL, feature }))),
    cleanup: async () => {
      await sms.stop();
      await stopFengSuiCore(core);
      removeTempDir(dir);
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

async function identified(writes: FamilyWrites = {}) {
  const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: MODEL, firmware: "11.0.1.2(H7SP2C00)", endpoints: ENDPOINTS, sms: MAILBOX, writes });
  const fx = fixture(cpe);
  assert.ok(await fx.core.monitor.identifyDevice());
  assert.ok(await fx.sms.sync("full"));
  return { cpe, fx };
}

const unread = (fx: Fixture): string[] => fx.sms.mirror.list().filter((m) => m.isUnread).map((m) => m.uid);

/** Every write the scheduler runs, through the service an adapter calls. */
const WRITES: ReadonlyArray<[ControlAction, (fx: Fixture) => Promise<unknown>]> = [
  ["lock_band", (fx) => fx.core.controls.lockBands({ lteBands: [1, 3] })],
  ["lock_cell", (fx) => fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 1 })],
  ["unlock_rf_locks", (fx) => fx.core.controls.unlockAllLocks()],
  ["auto_unlock_rf_locks", (fx) => fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso)],
  ["reboot_cpe", (fx) => fx.core.controls.rebootRouter({ confirm: true })],
  ["reconnect_cellular", (fx) => fx.core.controls.reconnectCellular()],
  ["auto_reconnect_cellular", (fx) => fx.core.controls.reconnectWan()],
  ["set_security_switches", (fx) => fx.core.controls.setSecuritySwitches({ upnpEnabled: false })],
  ["set_wifi7_mlo", (fx) => fx.core.controls.setWifi7Settings({ mloEnable: false })],
  ["set_antenna_mode", (fx) => fx.core.controls.setAntennaMode("auto")],
  ["set_mobile_data", (fx) => fx.core.controls.setMobileData(false)],
  ["set_wifi_access", (fx) => fx.core.controls.setWifiAccess({ kind: "block", macAddress: "02:00:5E:10:00:03", name: "phone" }, { requesterIp: null, confirm: true })],
  [
    "manage_time_rule",
    (fx) =>
      fx.core.controls.manageTimeRule(
        { kind: "create", rule: { macAddress: "02:00:5E:10:00:03", name: "phone", weekMask: "1111100", startTime: "07:00", endTime: "21:00" } },
        { requesterIp: null, confirm: true }
      ),
  ],
  ["sms_send", (fx) => fx.sms.send({ phones: ["+353830000001"], content: "gate check", source: "web" })],
  ["sms_mark_read", (fx) => fx.sms.markRead({ uids: unread(fx) })],
  ["sms_delete", (fx) => fx.sms.deleteMessages({ uids: fx.sms.mirror.list().slice(0, 1).map((m) => m.uid) })],
];

const refused = (action: ControlAction) => (err: unknown) => err instanceof DeviceReadOnlyError && err.feature === CONTROL_FEATURES[action] && err.model === MODEL;

const posts = (cpe: ReturnType<typeof createCpeFamily>): string[] => cpe.stats.writes.map((w) => `${w.path} ${w.body.replace(/^<\?xml[^>]*\?>/, "")}`);

const blockedFetch: typeof fetch = async () => {
  throw new Error("no router in this test");
};

let restore: () => void;
// The time a lock's form gets to show passes at once here
let radio: ReturnType<typeof passRadioWaits>;
before(() => {
  restore = blockNetwork();
  radio = passRadioWaits();
});
after(() => {
  radio.restore();
  restore();
});

describe("experimental gate: repeated or unconfirmed HiLink mask writes", () => {
  for (const action of ["ignore", "refuse", "unlock", "unlock-refused", "manual", "switch-NR", "switch-LTE"]) {
    it(`honors existing restrictions on a partially applied HiLink release (${action})`, async () => {
      let releasing = false;
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS,
        writes: { shared: {}, modelWrite: path => releasing && path === (action === "switch-LTE" ? "/api/net/net-mode" : "/api/net/lock-freq")
          ? action.includes("refuse") ? "100004" : true : undefined } });
      const fx = fixture(cpe);
      const { controls, monitor, scheduler } = fx.core;
      let clock = Date.now();
      const heal = new WanSelfHeal({ controls, monitor, scheduler, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined });
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        assert.ok(await monitor.identifyDevice());
        await controls.lockBands({ lteBands: [3], nrBands: [78] });
        releasing = true;
        const pending = action.startsWith("unlock") ? controls.unlockAllLocks() :
          controls.lockBands(action.startsWith("switch") ? { lteBands: [1], nrBands: [41] } : { lteBands: "all", nrBands: "all" });
        if (action.includes("refuse")) await assert.rejects(pending, /100004/);
        else if (action === "switch-LTE") assert.deepEqual((await pending).lteBands, [3]);
        else assert.deepEqual((await pending).nrBands, [78]);
        releasing = false;
        const lock = controls.getPersistedLockState();
        assert.equal(lock.mode, "band_lock");
        if (action === "manual") cpe.settings.netMode.LTEBand = "1";
        cpe.setConnectionStatus("902");
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        const sent = cpe.stats.writes.length;
        clock = Date.parse(lock.updatedAtIso) + 180_000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        if (action === "manual") assert.equal(cpe.stats.writes.length, sent);
        else assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), fx.alerts.map(a => a.code).join(","));
        assert.equal(cpe.settings.lockFreq.nr?.mode, action === "manual" ? 3 : 0);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const form of ["cell", "band"] as const) {
    for (const result of ["missing LTE", "missing read", "later edit", "lock after", "release after", "cell after", "still missing", "refused next", "ignored next"] as const) {
      it(`rechecks an unconfirmed LTE release during H165 NR ${form} recovery (${result})`, async () => {
        let skip = false, writing = false, rejectNext = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (rejectNext && init?.method === "POST" && url.endsWith("/api/net/net-mode")) {
            return new Response(result === "refused next" ? "<error><code>100004</code></error>" : "<response>OK</response>");
          }
          if (writing && init?.method === "POST" && url.endsWith("/api/net/lock-freq")) skip = true;
          if (!skip || !url.endsWith("/api/net/lock-freq") || init?.method === "POST") return cpe.fetchImpl(input, init);
          if (result === "missing read") return new Response("<error><code>100004</code></error>");
          const reply = await cpe.fetchImpl(input, init);
          return new Response((await reply.text()).replace(/<lte_info>[\s\S]*?<\/lte_info>/, ""), { headers: reply.headers });
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          const sent = cpe.stats.writes.length;
          writing = true;
          // Only the post-write replies are incomplete. Recovery gets a full read.
          let lock = form === "cell" ? await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })
            : await controls.lockBands({ nrBands: [41] });
          assert.equal(cpe.stats.writes.length, sent + 1);
          assert.notEqual(scheduler.genericWrites.at(-1)?.readback, "match");
          writing = false;
          if (result === "still missing") {
            await assert.rejects(controls.lockBands({ lteBands: [1] }), /confirm both radios/);
            await assert.rejects(controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 175 }), /confirm both radios/);
            assert.equal(cpe.stats.writes.length, sent + 1);
          }
          skip = false;
          const reselected = result === "refused next" || result === "ignored next";
          if (reselected) {
            rejectNext = true;
            const next = controls.lockBands({ lteBands: [1] });
            if (result === "refused next") await assert.rejects(next);
            else await next;
            rejectNext = false;
            cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 211 }] };
          }
          if (result === "cell after") lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 175 });
          if (result === "lock after" || result === "release after") {
            lock = await controls.lockBands({ lteBands: result === "lock after" ? [1] : "all" });
          }
          if (result === "later edit") cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 212 }] };
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal = new WanSelfHeal(options);
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          if (result === "later edit" || reselected) {
            assert.equal(cpe.stats.writes.length, sent + 1);
            assert.equal(cpe.settings.lockFreq.lte.entries[0]?.pci, reselected ? 211 : 212);
          } else {
            assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
            assert.equal(cpe.settings.lockFreq.lte.mode, 0);
            assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const busy of ["get", "post"] as const) {
    for (const edited of [true, false]) {
      it(`consumes an H165 mask read after a busy ${busy} during unlock (edited ${edited})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        let active = false, missed = false, readAfter = 0;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (active && path === "/api/net/net-mode") {
            if (!missed && (init?.method === "POST") === (busy === "post")) {
              missed = true;
              if (edited) cpe.settings.netMode.LTEBand = "5";
              return new Response("<error><code>100004</code></error>");
            }
            if (missed && init?.method !== "POST") readAfter++;
          }
          return cpe.fetchImpl(input, init);
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const lock = await controls.lockBands({ lteBands: [3] });
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          active = true;
          await controls.unlockAllLocks();
          active = false;
          assert.equal(missed, true);
          assert.equal(readAfter, 1);
          await heal.stop();
          cpe.settings.netMode.LTEBand = "4";
          heal = new WanSelfHeal(options);
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 360_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.equal(cpe.settings.netMode.LTEBand === "4", edited);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const next of ["replace", "release", "unlock", "NR release", "NR unlock"] as const) {
    for (const reply of ["ignored", "edited", "accepted"] as const) {
      it(`safeguards the H165 baseline when the first mask is missing (${next}, ${reply})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        const nr = next.startsWith("NR");
        let partial = false, writes = 0, missing = 0;
        cpe.settings.netMode.LTEBand = "5";
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (!partial || path !== (nr ? "/api/net/lock-freq" : "/api/net/net-mode")) return cpe.fetchImpl(input, init);
          if (init?.method === "POST") {
            writes++;
            if (reply !== "accepted") return new Response("<response>OK</response>");
          } else if (!writes) {
            missing++;
            if (nr) return new Response("<error><code>100004</code></error>");
            const response = await cpe.fetchImpl(input, init);
            return new Response((await response.text()).replace(/<LTEBand>.*?<\/LTEBand>/s, ""), { headers: response.headers });
          }
          return cpe.fetchImpl(input, init);
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const lock = await controls.lockBands(nr ? { nrBands: [78] } : { lteBands: [3] });
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          const original = structuredClone(cpe.settings.lockFreq);
          if (reply === "edited") {
            if (nr) cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }, { band: 78 }] };
            else cpe.settings.netMode.LTEBand = "5";
          }
          partial = true;
          if (next === "replace") {
            await assert.rejects(controls.lockBands({ lteBands: [3, 7] }), /mask/i);
            assert.equal(writes, 0);
          } else if (next.endsWith("unlock")) {
            await controls.unlockAllLocks();
            assert.equal(writes, 1);
          } else if (nr) {
            await assert.rejects(controls.lockBands({ nrBands: "all" }));
            assert.equal(writes, 0);
          } else {
            await controls.lockBands({ lteBands: "all" });
            assert.equal(writes, 1);
          }
          assert.ok(missing > 0);
          partial = false;
          const keep = writes > 0 && reply !== "ignored";
          // If the previous setting was never read, we cannot infer an edit.
          if (writes > 0 && reply !== "ignored") {
            if (nr) Object.assign(cpe.settings.lockFreq, original);
            else cpe.settings.netMode.LTEBand = "4";
          }
          const manuallyEdited = !writes && reply === "edited";
          await heal.stop();
          heal = new WanSelfHeal(options);
          heal.start();
          const current = await monitor.refreshTelemetry({ ignoreCooldown: true });
          assert.ok(current);
          clock = Date.parse(lock.updatedAtIso) + 360_000;
          await heal.ingestTelemetry({ ...current, capturedAtMs: clock });
          if (nr) assert.equal(cpe.settings.lockFreq.nr?.mode, keep || manuallyEdited ? 3 : 0);
          else assert.equal(cpe.settings.netMode.LTEBand, keep ? "4" : "5");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const [model, rat] of [["H165-383", "NR"], [UNCONFIRMED, "NR"], ["H155-381", "LTE"], ["H155-381", "NR"]] as const) {
    for (const release of [true, false]) {
      it(`recognizes an ignored ${rat} form with only all_bands before it (${model}, release ${release})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        const lte = rat === "LTE";
        if (lte) cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 1 }, { band: 3 }] };
        else cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }, { band: 78 }] };
        let hide = false, writes = 0;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (!hide || path !== "/api/net/lock-freq") return cpe.fetchImpl(input, init);
          if (init?.method === "POST") { writes++; return new Response("<response>OK</response>"); }
          const response = await cpe.fetchImpl(input, init);
          const body = await response.text();
          return new Response(writes ? body : body.replace(lte ? /<lte_info>.*?<\/lte_info>/s : /<nr_info>.*?<\/nr_info>/s,
            `<${lte ? "lte" : "nr"}_info><lock_mode>3</lock_mode><freq_infos></freq_infos><all_bands>${lte ? 3 : 78}</all_bands></${lte ? "lte" : "nr"}_info>`), { headers: response.headers });
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const lock = await controls.lockBands(lte ? { lteBands: [3] } : { nrBands: [78] });
          hide = true;
          const state = await controls.lockBands(lte ? { lteBands: release ? "all" : [3, 7] } : { nrBands: release ? "all" : [28, 78] });
          // A lock the router ignores goes out in both written forms of all_bands, on the H165-383 in the confirmed one alone; a release names no band
          assert.equal(writes, release || model === "H165-383" ? 1 : 2);
          assert.deepEqual(state, lock);
          hide = false;
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          clock = Date.parse(lock.updatedAtIso) + 360_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          const restored = lte ? cpe.settings.lockFreq.lte : cpe.settings.lockFreq.nr;
          assert.deepEqual(restored?.entries.map(e => e.band), lte ? [1, 3] : [41, 78]);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const attempt of ["recovery", "bands", "unlock", "cell"]) {
    for (const edited of [true, false]) {
      it(`observes a pending mask before a missing peer during ${attempt} (edited ${edited})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        const baseline = cpe.settings.netMode.LTEBand!.toLowerCase();
        let release = false, omit = false, missing = false, reads = 0;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (path === "/api/net/net-mode" && release && init?.method === "POST") {
            omit = true;
            return new Response("<response>OK</response>");
          }
          if (missing && init?.method === "POST" && (path === "/api/net/net-mode" || path === "/api/net/lock-freq")) return new Response("<error><code>100004</code></error>");
          if (missing && path === "/api/net/lock-freq") return new Response("<error><code>100004</code></error>");
          if (missing && path === "/api/net/net-mode") reads++;
          const response = await cpe.fetchImpl(input, init);
          if (path === "/api/net/net-mode" && omit) return new Response((await response.text()).replace(/<LTEBand>.*?<\/LTEBand>/s, ""), { headers: response.headers });
          return response;
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          await controls.lockBands({ lteBands: [3], nrBands: [78] });
          release = true;
          const lock = await controls.lockBands({ lteBands: "all" });
          assert.ok(lock.pendingLteMaskRelease);
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          missing = true;
          release = omit = false;
          if (edited) cpe.settings.netMode.LTEBand = "5";
          clock = Date.parse(lock.updatedAtIso) + 181_000;
          if (attempt === "recovery") await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          else {
            const task = attempt === "bands" ? controls.lockBands({ lteBands: [3, 7] }) :
              attempt === "cell" ? controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 }) : controls.unlockAllLocks();
            await task.catch(() => undefined);
          }
          assert.ok(reads > 0);
          missing = false;
          cpe.settings.netMode.LTEBand = "4";
          clock += 420_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.equal(cpe.settings.netMode.LTEBand, edited ? "4" : baseline);
          assert.equal(cpe.settings.lockFreq.nr?.mode, edited ? 3 : 0);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const problem of ["busy", "missing NR"] as const) {
    it(`protects the first H165 LTE mask if the identified peer is unreadable (${problem})`, async () => {
      let missing = false;
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
      cpe.settings.netMode.LTEBand = "5";
      cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }] };
      const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!missing || !url.endsWith("/api/net/lock-freq") || init?.method === "POST") return cpe.fetchImpl(input, init);
        if (problem === "busy") return new Response("<error><code>100004</code></error>");
        const reply = await cpe.fetchImpl(input, init);
        return new Response((await reply.text()).replace(/<nr_info>[\s\S]*?<\/nr_info>/, ""), { headers: reply.headers });
      } });
      try {
        assert.ok(await fx.core.monitor.identifyDevice());
        await fx.core.monitor.refreshTelemetry();
        missing = true;
        await assert.rejects(fx.core.controls.lockBands({ lteBands: [1] }), /cannot check/i);
        assert.equal(cpe.stats.writes.length, 0);
        assert.equal(cpe.settings.netMode.LTEBand, "5");
      } finally { await fx.cleanup(); }
    });
  }

  for (const action of ["ignore", "refuse", "edited", "changed again"]) {
    it(`rechecks the manual net-mode release even if lock-freq did not follow (${action})`, async () => {
      let release = false, missing = false;
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS,
        writes: { shared: {}, modelWrite: path => release && path === "/api/net/lock-freq"
          ? action === "refuse" ? "100004" : true : undefined } });
      const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (release && url.endsWith("/api/net/net-mode")) {
          if (init?.method === "POST") missing = true;
          else if (missing) {
            missing = false;
            return new Response("<error><code>100004</code></error>");
          }
        }
        return cpe.fetchImpl(input, init);
      } });
      const { scheduler, controls, monitor } = fx.core;
      let clock = Date.now();
      const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
      let heal = new WanSelfHeal(options);
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        assert.ok(await monitor.identifyDevice());
        await monitor.refreshTelemetry();
        let lock = await controls.lockBands({ lteBands: [3], nrBands: [78] });
        release = true;
        if (action === "refuse") await assert.rejects(controls.unlockAllLocks(), /100004/);
        else await controls.unlockAllLocks();
        release = false;
        assert.equal(cpe.settings.netMode.LTEBand, "7fffffffffffffff");
        assert.equal(cpe.settings.lockFreq.nr?.mode, 3);
        if (action === "changed again") lock = await controls.lockBands({ lteBands: [1, 3] });
        if (action === "edited") cpe.settings.netMode.LTEBand = "40";
        cpe.setConnectionStatus("902");
        const count = cpe.stats.writes.length;
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        heal = new WanSelfHeal(options);
        heal.start();
        clock = Date.parse(lock.updatedAtIso) + 180_000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        if (action === "edited") {
          assert.equal(cpe.stats.writes.length, count);
          assert.equal(cpe.settings.netMode.LTEBand, "40");
        } else {
          assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
          assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
        }
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const model of ["H165-383", UNCONFIRMED, "H155-381"]) {
    for (const kind of ["LTE cell", "NR cell", "LTE bands", "NR bands"] as const) {
      for (const next of ["refused lock", "refused unlock", "ignored unlock", "refused release"] as const) {
        // It differs from the H165-383 in the forms of a lock on lock-freq alone
        if (model === UNCONFIRMED && (next !== "refused lock" || kind === "LTE bands")) continue;
        for (const edit of [false, true]) {
          for (const restart of [false, true]) {
            it(`retires a superseded lock even on failure (${model}, ${kind}, ${next}, edit ${edit}, restart ${restart})`, async () => {
              const lte = kind.startsWith("LTE"), cell = kind.endsWith("cell");
              const mask = model === "H165-383" && kind === "LTE bands";
              const key = lte ? "lte" : "nr";
              let fail = false, faulted = 0;
              const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
              const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
                const path = new URL(input instanceof Request ? input.url : input).pathname;
                if (fail && init?.method === "POST" && path === (mask ? "/api/net/net-mode" : "/api/net/lock-freq")) {
                  faulted++;
                  return new Response(next === "ignored unlock" ? "<response>OK</response>" : "<error><code>100004</code></error>");
                }
                return await cpe.fetchImpl(input, init);
              } });
              const { scheduler, controls, monitor } = fx.core;
              let clock = Date.now();
              const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
              let heal = new WanSelfHeal(options);
              controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
              const freq = cpe.settings.lockFreq;
              const startingMask = cpe.settings.netMode.LTEBand;
              assert.ok(startingMask);
              const target = (pci: number) => ({ rat: lte ? "LTE" as const : "NR" as const, band: lte ? 3 : 78, arfcn: lte ? 1850 : 650000, pci });
              const apply = (first: boolean) => cell ? controls.lockCell(target(first ? 211 : 212)) :
                controls.lockBands(lte ? { lteBands: first ? [3] : [3, 7] } : { nrBands: first ? [78] : [28, 78] });
              try {
                assert.ok(await monitor.identifyDevice());
                await monitor.refreshTelemetry();
                const original = await apply(true);
                const own = structuredClone(freq[key]);
                if (edit) {
                  if (mask) cpe.settings.netMode.LTEBand = "5";
                  else freq[key] = cell ? { mode: 2, entries: [{ band: lte ? 3 : 78, freq: lte ? 1850 : 650000, pci: 209 }] }
                    : { mode: 3, entries: [{ band: lte ? 1 : 41 }, { band: lte ? 3 : 78 }] };
                }
                fail = true;
                const again = next.endsWith("unlock") ? controls.unlockAllLocks() : next === "refused release"
                  ? controls.lockBands(lte && (!cell || model === "H155-381") ? { lteBands: "all" } : { nrBands: "all" })
                  : apply(false);
                // A manual unlock may still lift a restriction on the other radio.
                if (next.endsWith("unlock")) await again.catch(() => undefined);
                else await assert.rejects(again);
                fail = false;
                // A refused lock on lock-freq goes out once in each written form (a 4G cell has a third, with an idle nr_info), on the H165-383
                // in the confirmed one alone; the mask on net-mode has one form
                assert.equal(faulted, next !== "refused lock" || model === "H165-383" ? 1 : model === UNCONFIRMED && kind === "LTE cell" ? 3 : 2);
                const state = controls.getPersistedLockState();
                if (edit) {
                  if (mask) cpe.settings.netMode.LTEBand = "4";
                  else if (own) freq[key] = own;
                }
                if (restart) {
                  await heal.stop();
                  heal = new WanSelfHeal(options);
                  heal.start();
                }
                cpe.setConnectionStatus("902");
                const snap = await monitor.refreshTelemetry();
                assert.ok(snap);
                const count = posts(cpe).length;
                clock = Date.parse(original.updatedAtIso) + 181_000;
                await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
                if (edit) {
                  assert.equal(posts(cpe).length, count);
                  assert.ok(!fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
                  if (cell) assert.equal(state.cellLock?.pci, 209);
                  else assert.deepEqual(lte ? state.lteBands : state.nrBands, lte ? [1, 3] : [41, 78]);
                } else {
                  assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
                  if (mask) assert.equal(cpe.settings.netMode.LTEBand?.toLowerCase(), startingMask.toLowerCase());
                  else assert.equal(freq[key]?.mode, 0);
                }
                assert.equal(heal.lockDeadlineMs, null);
              } finally { await heal.stop(); await fx.cleanup(); }
            });
          }
        }
      }
    }
  }

  for (const model of ["H165-383", "H155-381"]) {
    for (const rat of ["LTE", "NR"] as const) {
      for (const path of ["after", "after paired", "pending", "pending cell", "pending bands", "pending unlock", "pending then busy NR", "pending then busy release", "pending then busy unlock"] as const) {
        for (const edited of [true, false]) {
          it(`honors the ${rat} choice alongside a partial unlock on ${model} (${path}, edited ${edited})`, async () => {
            const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
            const pending = path.startsWith("pending");
            const later = path.startsWith("pending then busy");
            let partial = false, writes = 0, after = false, rereads = 0;
            const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
              const url = new URL(input instanceof Request ? input.url : input);
              if (!partial || url.pathname !== "/api/net/lock-freq") return cpe.fetchImpl(input, init);
              if (init?.method === "POST") {
                writes++;
                after = true;
                return new Response(writes === 1 ? "<response>OK</response>" : "<error><code>100004</code></error>");
              }
              if (later && after && ++rereads > 2) return new Response("<error><code>100004</code></error>");
              const response = await cpe.fetchImpl(input, init);
              let body = await response.text();
              if (pending && after && (!later || rereads === 1)) body = body.replace(rat === "LTE" ? /<nr_info>.*?<\/nr_info>/s : /<lte_info>.*?<\/lte_info>/s, "");
              if (!pending && !after) body = body.replace(rat === "LTE" ? "<pci>209</pci>" : "<pci>139</pci>", "")
                .replace(rat === "LTE" ? "<pci>211</pci>" : "<pci>142</pci>", "");
              return new Response(body, { headers: response.headers });
            } });
            const { scheduler, controls, monitor } = fx.core;
            let clock = Date.now();
            const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
            let heal = new WanSelfHeal(options);
            controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
            const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
            const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
            try {
              assert.ok(await monitor.identifyDevice());
              await monitor.refreshTelemetry();
              const pair = path !== "after";
              if (pair) await controls.lockCell(nr);
              const lock = await controls.lockCell(pair || rat === "LTE" ? lte : nr);
              cpe.setConnectionStatus("902");
              const snap = await monitor.refreshTelemetry();
              assert.ok(snap);
              const original = structuredClone(cpe.settings.lockFreq);
              const edit = () => {
                if (edited) (rat === "LTE" ? cpe.settings.lockFreq.lte : cpe.settings.lockFreq.nr)!.entries[0]!.pci = rat === "LTE" ? 209 : 139;
              };
              partial = true;
              if (!pending) edit();
              await controls.unlockAllLocks();
              assert.equal(writes, 1);
              clock = Date.parse(lock.updatedAtIso) + 181_000;
              if (pending) {
                edit();
                if (later) {
                  const peer = rat === "NR" ? "lte" : "nr";
                  cpe.settings.lockFreq[peer] = { mode: 0, entries: [] };
                  original[peer] = { mode: 0, entries: [] };
                }
                if (path === "pending") await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
                else {
                  const task = path === "pending cell" ? controls.lockCell({ ...lte, pci: 212 }) :
                    path === "pending bands" ? controls.lockBands({ lteBands: [3, 7] }) :
                    path === "pending then busy NR" ? controls.lockBands({ nrBands: [78] }) :
                    path === "pending then busy release" ? controls.lockBands({ nrBands: "all" }) : controls.unlockAllLocks();
                  await task.catch(() => undefined);
                  // H155 bands use a single combined form, with no second GET.
                  if (later) assert.ok(rereads >= (model === "H155-381" && !path.endsWith("unlock") ? 2 : 3));
                }
              }
              partial = false;
              Object.assign(cpe.settings.lockFreq, original);
              await heal.stop();
              heal = new WanSelfHeal(options);
              heal.start();
              clock += 420_000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
              if (edited) assert.deepEqual(cpe.settings.lockFreq, original);
              else {
                assert.equal(cpe.settings.lockFreq.lte.mode, 0);
                assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
              }
            } finally { await heal.stop(); await fx.cleanup(); }
          });
        }
      }
    }
  }

  for (const model of ["H165-383", "H155-381"]) {
    for (const edit of ["LTE channel", "NR channel", "LTE beside missing PCI", "NR beside missing PCI", "LTE beside missing radio", "unchanged"] as const) {
      for (const action of ["recovery", "unlock", "bands", "cell"] as const) {
        it(`honors a confirmed change even with a partial read on ${model} (${edit}, ${action})`, async () => {
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          let partial = false, checks = 0;
          const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
            const path = new URL(input instanceof Request ? input.url : input).pathname;
            if (partial && init?.method === "POST" && (path === "/api/net/lock-freq" || path === "/api/net/net-mode")) {
              return new Response("<error><code>100004</code></error>");
            }
            const response = await cpe.fetchImpl(input, init);
            if (partial && path === "/api/net/lock-freq") {
              const body = await response.text();
              const missing = edit === "LTE channel" || edit === "NR beside missing PCI" ? "<pci>211</pci>" : "<pci>142</pci>";
              if (body.includes(missing)) checks++;
              const short = edit === "LTE beside missing radio" ? body.replace(/<nr_info>.*?<\/nr_info>/s, "") : body.replace(missing, "");
              return new Response(short, { headers: response.headers });
            }
            return response;
          } });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          const isNr = edit.startsWith("NR");
          try {
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            // The H165 NR form clears LTE. Set NR first to keep both.
            const nrLast = isNr && (model === "H155-381" || edit === "NR channel");
            if (!edit.endsWith("channel")) await controls.lockCell(nrLast ? lte : nr);
            const lock = await controls.lockCell(nrLast ? nr : lte);
            cpe.setConnectionStatus("902");
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            const original = structuredClone(cpe.settings.lockFreq);
            if (edit === "LTE channel") cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 1, freq: 300, pci: 211 }] };
            else if (edit === "NR channel") cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 41, freq: 520000, pci: 142 }] };
            else if (isNr) cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 139 }] };
            else if (edit !== "unchanged") cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 209 }] };
            partial = true;
            clock = Date.parse(lock.updatedAtIso) + 181_000;
            if (action === "recovery") await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            else {
              const task = action === "unlock" ? controls.unlockAllLocks() :
                action === "cell" ? controls.lockCell({ ...lte, pci: 212 }) : controls.lockBands({ lteBands: [3, 7] });
              await task.catch(() => undefined);
            }
            assert.ok(checks > 0);
            partial = false;
            Object.assign(cpe.settings.lockFreq, original);
            await heal.stop();
            heal = new WanSelfHeal(options);
            heal.start();
            clock += 420_000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            if (edit === "unchanged") {
              assert.equal(cpe.settings.lockFreq.lte.mode, 0);
              assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
            } else assert.deepEqual(cpe.settings.lockFreq, original);
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const model of ["H165-383", "H155-381"]) {
    for (const missing of ["LTE", "NR"] as const) {
      for (const attempted of ["unlock", "LTE bands", "both bands"] as const) {
        for (const answer of ["accepted", "rejected", "ignored"]) {
          if (answer === "accepted" && attempted !== "unlock") continue;
          it(`does not retire a paired lock on missing ${missing} PCI (${model}, ${attempted}, ${answer})`, async () => {
            const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
            let incomplete = false, missingReads = 0;
            const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
              const path = new URL(input instanceof Request ? input.url : input).pathname;
              if (incomplete && answer !== "accepted" && init?.method === "POST" && (path === "/api/net/lock-freq" || path === "/api/net/net-mode")) {
                return new Response(answer === "ignored" ? "<response>OK</response>" : "<error><code>100004</code></error>");
              }
              const response = await cpe.fetchImpl(input, init);
              if (incomplete && !missingReads && path === "/api/net/lock-freq") {
                const tag = missing === "LTE" ? "<pci>211</pci>" : "<pci>142</pci>";
                const body = await response.text();
                if (body.includes(tag)) missingReads++;
                return new Response(body.replace(tag, ""), { headers: response.headers });
              }
              return response;
            } });
            const { scheduler, controls, monitor } = fx.core;
            let clock = Date.now();
            const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
            let heal = new WanSelfHeal(options);
            controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
            try {
              assert.ok(await monitor.identifyDevice());
              await monitor.refreshTelemetry();
              const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
              const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
              // The net-mode variant leaves NR intact when adding LTE.
              const nrFirst = model === "H165-383" || missing === "NR";
              await controls.lockCell(nrFirst ? nr : lte);
              const lock = await controls.lockCell(nrFirst ? lte : nr);
              assert.equal(cpe.settings.lockFreq.lte.mode, 2);
              assert.equal(cpe.settings.lockFreq.nr?.mode, 2);
              incomplete = true;
              const task = attempted === "unlock" ? controls.unlockAllLocks() :
                controls.lockBands(attempted === "LTE bands" ? { lteBands: [3, 7] } : { lteBands: [3, 7], nrBands: [78] });
              if (answer === "accepted") {
                assert.equal((await task).mode, "unlocked");
                assert.equal(cpe.settings.lockFreq.lte.mode, 0);
                assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
              } else await task.catch(() => undefined);
              assert.equal(missingReads, 1);
              incomplete = false;
              await heal.stop();
              heal = new WanSelfHeal(options);
              heal.start();
              cpe.setConnectionStatus("902");
              const snap = await monitor.refreshTelemetry();
              assert.ok(snap);
              clock = Date.parse(lock.updatedAtIso) + 181_000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
              assert.equal(cpe.settings.lockFreq.lte.mode, 0);
              assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
            } finally { await heal.stop(); await fx.cleanup(); }
          });
        }
      }
    }
  }

  for (const rat of ["LTE", "NR"] as const) {
    for (const next of ["LTE", "NR", "both"] as const) {
      it(`keeps both observed edits to the LTE mask and ${rat} cell on a refused ${next} band write`, async () => {
        let refuse = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (refuse && init?.method === "POST" && (path === "/api/net/lock-freq" || path === "/api/net/net-mode")) {
            return new Response("<error><code>100004</code></error>");
          }
          return await cpe.fetchImpl(input, init);
        } });
        const { controls, monitor } = fx.core;
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const band = rat === "LTE" ? 3 : 78, arfcn = rat === "LTE" ? 1850 : 650000;
          await controls.lockCell({ rat, band, arfcn, pci: 211 });
          cpe.settings.lockFreq[rat === "LTE" ? "lte" : "nr"] = { mode: 2, entries: [{ band, freq: arfcn, pci: 209 }] };
          cpe.settings.netMode.LTEBand = "5";
          refuse = true;
          await assert.rejects(controls.lockBands({ ...(next !== "NR" ? { lteBands: [3, 7] } : {}), ...(next !== "LTE" ? { nrBands: [28, 78] } : {}) }));
          const held = controls.getPersistedLockState();
          assert.deepEqual([held.lteBands, held.cellLock?.rat, held.cellLock?.pci], [[1, 3], rat, 209]);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const [model, rat] of [["H165-383", "LTE"], ["H155-381", "LTE"], ["H155-381", "NR"]] as const) {
    for (const action of ["ignored", "manual after ignored", "unchanged peer", "replaced peer"] as const) {
      for (const restart of [false, true]) {
        for (const ordinary of [false, true]) {
          it(`honors only confirmed cell changes after an edit (${model} ${rat}, ${action}, restart ${restart}, ordinary ${ordinary})`, async () => {
            const lte = rat === "LTE", direct = model === "H155-381", ignored = action.includes("ignored");
            let ignore = false;
            const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS,
              writes: { shared: {}, modelWrite: path => ignore && path === "/api/net/lock-freq" ? true : undefined } });
            const fx = fixture({ password: cpe.password, fetchImpl: cpe.fetchImpl });
            const { scheduler, controls, monitor } = fx.core;
            let clock = Date.now();
            const options = { scheduler, controls, monitor, lockRollbackAfterMs: ordinary ? 180_000 : 0,
              reconnectAfterMs: 0, now: () => clock, log: () => undefined };
            let heal = new WanSelfHeal(options);
            controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
            const current = lte ? "lte" : "nr", opposite = lte ? "nr" : "lte";
            const freq = cpe.settings.lockFreq;
            const command = (four: boolean, pci: number) => ({
              rat: four ? "LTE" as const : "NR" as const, band: four ? 3 : 78, arfcn: four ? 1850 : 650000, pci,
            });
            const cell = (four: boolean, pci: number) => ({ mode: 2, entries: [{ band: four ? 3 : 78, freq: four ? 1850 : 650000, pci }] });
            try {
              cpe.settings.netMode.LTEBand = "5";
              assert.ok(await monitor.identifyDevice());
              await monitor.refreshTelemetry();
              if (ignored) {
                await controls.lockBands(lte ? { lteBands: [3] } : { nrBands: [78] });
                if (direct) freq[current] = cell(lte, 226);
                else cpe.settings.netMode.LTEBand = "5";
              } else {
                await controls.lockCell(command(!lte, 142));
                if (direct) freq[current] = cell(lte, 226);
                else cpe.settings.netMode.LTEBand = "4";
                if (action === "replaced peer") freq[opposite] = cell(!lte, 139);
              }
              ignore = ignored;
              const lock = await controls.lockCell(command(lte, 211));
              ignore = false;
              assert.equal(scheduler.genericWrites.at(-1)?.readback, ignored ? "mismatch" : "match");
              if (action === "manual after ignored") freq[current] = cell(lte, 211);
              if (action === "ignored") {
                assert.equal(lock.cellLock?.pci ?? null, direct ? 226 : null);
                assert.equal(controls.getPersistedLockState().cellLock?.pci ?? null, direct ? 226 : null);
                if (!direct) assert.deepEqual(lock.lteBands, [1, 3]);
                assert.equal(heal.lockDeadlineMs, null);
              }
              const prior = structuredClone(freq);
              const postsBefore = posts(cpe).length;
              if (restart) {
                await heal.stop();
                heal = new WanSelfHeal(options);
                heal.start();
              }
              cpe.setConnectionStatus("902");
              const snap = await monitor.refreshTelemetry();
              assert.ok(snap);
              clock = Date.parse(lock.updatedAtIso) + 181_000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
              if (action === "unchanged peer") {
                assert.equal(freq[current]?.mode, 0);
                assert.deepEqual(freq[opposite], prior[opposite]);
                assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
              } else {
                assert.equal(posts(cpe).length, postsBefore);
                assert.deepEqual(freq, prior);
                assert.ok(!fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
              }
              if (!direct) assert.equal(cpe.settings.netMode.LTEBand, ignored ? "5" : "4");
              assert.equal(heal.lockDeadlineMs, null);
            } finally { await heal.stop(); await fx.cleanup(); }
          });
        }
      }
    }
  }

  for (const failure of ["refused", "ignored compensation", "ignored NR"] as const) {
    for (const both of [false, true]) {
      for (const cell of [false, true]) {
        for (const restart of [false, true]) {
          it(`keeps owner cells on a partial dual lock (${failure}, both ${both}, cell ${cell}, restart ${restart})`, async () => {
            const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
            const freq = cpe.settings.lockFreq;
            let fault = false, attempts = 0;
            const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
              const path = new URL(input instanceof Request ? input.url : input).pathname;
              if (fault && init?.method === "POST") {
                if (path === "/api/net/lock-freq") {
                  return new Response(failure === "ignored NR" ? "<response>OK</response>" : "<error><code>100004</code></error>");
                }
                if (path === "/api/net/net-mode" && ++attempts === 2) {
                  return new Response(failure === "ignored compensation" ? "<response>OK</response>" : "<error><code>100006</code></error>");
                }
              }
              return await cpe.fetchImpl(input, init);
            } });
            const { scheduler, controls, monitor } = fx.core;
            let clock = Date.now();
            const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
            let heal = new WanSelfHeal(options);
            controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
            try {
              cpe.settings.netMode.LTEBand = "5";
              freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 139 }] };
              if (both) freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 209 }] };
              const owner = structuredClone(freq);
              assert.ok(await monitor.identifyDevice());
              await monitor.refreshTelemetry();
              fault = true;
              const request = controls.lockBands({ lteBands: [3], nrBands: [78] });
              if (failure === "ignored NR") await request;
              else await assert.rejects(request);
              fault = false;
              assert.equal(cpe.settings.netMode.LTEBand, "4");
              assert.equal(attempts, failure === "ignored NR" ? 1 : 2);
              if (cell) await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
              else await controls.lockBands({ lteBands: [3, 7] });
              const lock = controls.getPersistedLockState();
              if (restart) {
                await heal.stop();
                heal = new WanSelfHeal(options);
                heal.start();
              }
              cpe.setConnectionStatus("902");
              const snap = await monitor.refreshTelemetry();
              assert.ok(snap);
              clock = Date.parse(lock.updatedAtIso) + 180_000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
              assert.deepEqual(freq.nr, owner.nr);
              // Mixed band + cell watches lift both restrictions. A second
              // band-only change must restore the mask from the first read.
              assert.equal(cpe.settings.netMode.LTEBand, cell ? "7fffffffffffffff" : "5");
              if (cell) assert.equal(freq.lte?.mode, 0);
              else assert.deepEqual(freq.lte, owner.lte);
              assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
              assert.equal(heal.lockDeadlineMs, null);
            } finally { await heal.stop(); await fx.cleanup(); }
          });
        }
      }
    }
  }

  for (const [model, rat] of [["H165-383", "LTE"], ["H155-381", "LTE"], ["H155-381", "NR"]] as const) {
    for (const after of [false, true]) {
      for (const restart of [false, true]) {
        it(`retains an intervening peer cell during a new lock (${model} ${rat}, changed again ${after}, restart ${restart})`, async () => {
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          const fx = fixture({ password: cpe.password, fetchImpl: cpe.fetchImpl });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const lte = rat === "LTE";
          const freq = cpe.settings.lockFreq;
          const peer = lte ? "nr" : "lte";
          const owner = (pci: number) => ({ mode: 2, entries: [{ band: lte ? 78 : 3, freq: lte ? 650000 : 1850, pci }] });
          try {
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            await controls.lockBands(lte ? { lteBands: [3] } : { nrBands: [78] });
            freq[peer] = owner(151);
            const lock = await controls.lockCell({ rat, band: lte ? 3 : 78, arfcn: lte ? 1850 : 650000, pci: 211 });
            if (after) freq[peer] = owner(152);
            if (restart) {
              await heal.stop();
              heal = new WanSelfHeal(options);
              heal.start();
            }
            cpe.setConnectionStatus("902");
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            const count = posts(cpe).length;
            clock = Date.parse(lock.updatedAtIso) + 180_000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            assert.deepEqual(freq[peer], owner(after ? 152 : 151));
            assert.equal(freq[lte ? "lte" : "nr"]?.mode, after ? 2 : 0);
            if (model === "H165-383") assert.equal(cpe.settings.netMode.LTEBand, "4");
            if (after) assert.equal(posts(cpe).length, count);
            assert.equal(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), !after);
            assert.equal(heal.lockDeadlineMs, null);
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const next of ["prior NR", "later NR", "drop NR", "replace LTE", "drop LTE", "drop both", "drop LTE cell"] as const) {
    for (const ignored of [false, true]) {
      it(`tracks the applied LTE half when NR and compensation fail (${next}, ignored ${ignored})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        let fault = false, attempts = 0;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (fault && init?.method === "POST") {
            if (path === "/api/net/lock-freq") return new Response("<error><code>100004</code></error>");
            if (path === "/api/net/net-mode" && ++attempts === 2) {
              return new Response(ignored ? "<response>OK</response>" : "<error><code>100006</code></error>");
            }
          }
          return await cpe.fetchImpl(input, init);
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        const release = next.startsWith("drop LTE") || next === "drop both";
        try {
          cpe.settings.netMode.LTEBand = "5";
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          if (next === "drop LTE cell") {
            await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
            await controls.lockBands({ lteBands: [3] });
          } else if (next !== "later NR") await controls.lockBands(release ? { lteBands: [3], nrBands: [78] } : { nrBands: [78] });
          fault = true;
          await assert.rejects(controls.lockBands({ lteBands: release ? "all" : [3], nrBands: next === "drop both" ? "all" : [78] }));
          fault = false;
          assert.equal(attempts, 2);
          assert.equal(cpe.settings.netMode.LTEBand, release ? "7fffffffffffffff" : "4");
          if (next === "later NR") await controls.lockBands({ nrBands: [78] });
          if (next === "drop NR") await controls.lockBands({ nrBands: "all" });
          if (next === "replace LTE") await controls.lockBands({ lteBands: [3, 7] });
          const lock = controls.getPersistedLockState();
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal = new WanSelfHeal(options);
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
          assert.equal(cpe.settings.netMode.LTEBand, release ? "7fffffffffffffff" : "5");
          assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
          assert.equal(heal.lockDeadlineMs, null);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const stage of ["cell first", "band first", "change cell", "two owner cells", "cell after telemetry"] as const) {
    for (const restart of [false, true]) {
      it(`narrows delayed release to the remaining cell (${stage}, restart ${restart})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
        const freq = cpe.settings.lockFreq;
        let fault = false, posted = false;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (fault && path === "/api/net/net-mode") {
            if (init?.method === "POST") posted = true;
            else if (posted) {
              fault = false;
              return new Response("<error><code>100004</code></error>");
            }
          }
          return await cpe.fetchImpl(input, init);
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        const cell = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
        try {
          if (stage === "two owner cells") {
            freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 209 }] };
            freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 139 }] };
          } else freq.nr = { mode: 3, entries: [{ band: 41 }, { band: 78 }] };
          const expected = structuredClone(freq.nr);
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          if (stage === "cell first") await controls.lockCell(cell);
          await controls.lockBands({ lteBands: [3] });
          if (stage !== "two owner cells" && stage !== "cell first") await controls.lockCell(cell);
          fault = true;
          let lock = await controls.lockBands({ lteBands: "all" });
          assert.equal(fault, false);
          if (restart) { heal = new WanSelfHeal(options); heal.start(); }
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          if (stage === "cell after telemetry") {
            clock = Date.parse(lock.updatedAtIso) + 90_000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          if (stage !== "band first" && stage !== "cell first") lock = await controls.lockCell({ ...cell, pci: 212 });
          const count = cpe.stats.writes.length;
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.deepEqual(cpe.stats.writes.slice(count).map(w => w.path), ["/api/net/lock-freq"]);
          assert.equal(freq.lte.mode, 0);
          assert.deepEqual(freq.nr, expected);
          assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
          assert.equal(heal.lockDeadlineMs, null);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const nr of [false, true]) {
      for (const step of ["cell", "band", "auto", "repeat", "uncertain", "mask"] as const) {
        const direct = model === "H155-381";
        if (step === "mask" && (direct || nr)) continue;
        it(`consumes a partial release of ${nr ? "NR" : "LTE"} before ${step} on ${model}`, async () => {
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          const freq = cpe.settings.lockFreq;
          const path = step === "mask" ? "/api/net/net-mode" : "/api/net/lock-freq";
          let stage = "", posted = false, missing = 0;
          const unavailable = () => new Response("<error><code>100004</code></error>");
          const repeat = step === "repeat" || step === "uncertain" || step === "mask";
          const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
            if (stage && new URL(input instanceof Request ? input.url : input).pathname === path) {
              if (init?.method === "POST") {
                if (stage === "next" && repeat && step !== "uncertain") return unavailable();
                posted = true;
              } else if (posted) {
                posted = false;
                return unavailable();
              } else if (stage === "next" && missing++ === 0) {
                if (repeat) return unavailable();
                const tag = nr ? "nr_info" : "lte_info";
                return new Response(`<response><${tag}><lock_mode>0</lock_mode></${tag}></response>`);
              }
            }
            return await cpe.fetchImpl(input, init);
          } });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          const five = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          try {
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            if (step === "mask") await controls.lockBands({ lteBands: [3] });
            else {
              await controls.lockCell(five);
              await controls.lockCell(lte);
            }
            const prior = structuredClone(freq);
            stage = "release";
            const lock = await controls.unlockAllLocks();
            stage = "next";
            cpe.setConnectionStatus("902");
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            const check = async (ms: number) => {
              clock = Date.parse(lock.updatedAtIso) + ms;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            };
            if (repeat) await controls.unlockAllLocks().catch(() => undefined);
            else if (step === "auto") await check(180_000);
            else if (step === "cell") await assert.rejects(controls.lockCell(nr ? lte : five));
            else await assert.rejects(controls.lockBands(nr ? { lteBands: [3] } : { nrBands: [78] }));
            stage = "";
            assert.ok(missing > 0);
            if (step === "mask") cpe.settings.netMode.LTEBand = "4";
            else if (nr) freq.nr = prior.nr!;
            else freq.lte = prior.lte;
            const count = cpe.stats.writes.length;
            heal = new WanSelfHeal(options);
            heal.start();
            await check(300_000);
            await check(360_000);
            assert.equal(cpe.stats.writes.length, count);
            assert.equal(heal.lockDeadlineMs, null);
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const nr of [false, true]) {
      for (const step of ["new cell", "pending new cell", "same masks", "pending same masks", "both changed", "pending both changed", "relock", "pending relock", "peer"] as const) {
        const direct = model === "H155-381";
        if (!direct && step === "peer") continue;
        it(`tracks only the changed radios after releasing ${nr ? "NR" : "LTE"} on ${model} (${step})`, async () => {
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          const freq = cpe.settings.lockFreq;
          const path = direct || nr ? "/api/net/lock-freq" : "/api/net/net-mode";
          let fail = false, release = false, missed = false;
          const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
            if (release && new URL(input instanceof Request ? input.url : input).pathname === path) {
              if (init?.method === "POST") fail = true;
              else if (fail) {
                missed = true;
                fail = false;
                return new Response("<error><code>100004</code></error>");
              }
            }
            return await cpe.fetchImpl(input, init);
          } });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const next = step.endsWith("cell") || step === "peer";
          const relock = step.endsWith("relock");
          const otherChanged = step.endsWith("both changed") || relock;
          const cell = nr ? { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const
            : { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          try {
            if (step === "peer") {
              if (nr) freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 209 }] };
              else freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 139 }] };
            } else {
              if (nr || !next) {
                if (direct) freq.lte = { mode: 3, entries: [{ band: 1 }, { band: 3 }], allBands: "1,3" };
                else cpe.settings.netMode.LTEBand = "5";
              }
              if (!nr || !next) freq.nr = { mode: 3, entries: [{ band: 41 }, { band: 78 }], allBands: "41,78" };
            }
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            if (step === "peer") await controls.lockCell(cell);
            else await controls.lockBands(otherChanged ? { nrBands: [78], lteBands: [3] } : nr ? { nrBands: [78] } : { lteBands: [3] });
            release = step.startsWith("pending") || step === "peer";
            let lock = await controls.lockBands(nr ? { nrBands: "all" } : { lteBands: "all" });
            assert.equal(missed, release);
            release = false;
            if (next) lock = await controls.lockCell({ ...cell, pci: cell.pci + 1 });
            if (relock) lock = await controls.lockBands(nr ? { nrBands: [28, 78] } : { lteBands: [3, 7] });
            const count = cpe.stats.writes.length;
            cpe.setConnectionStatus("902");
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            heal = new WanSelfHeal(options);
            heal.start();
            clock = Date.parse(lock.updatedAtIso) + 180_000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            if (step === "peer") {
              assert.equal((nr ? freq.lte : freq.nr)?.entries[0]?.pci, nr ? 209 : 139);
            } else if (nr) {
              if (direct) assert.deepEqual(freq.lte.entries.map(e => e.band), [1, 3]);
              else assert.equal(cpe.settings.netMode.LTEBand, "5");
            } else assert.deepEqual(freq.nr?.entries.map(e => e.band), [41, 78]);
            assert.equal((nr ? freq.nr : freq.lte)?.mode, 0);
            if (!nr && !direct) assert.equal(cpe.settings.netMode.LTEBand, "7fffffffffffffff");
            if (!next && !otherChanged) assert.equal(cpe.stats.writes.length, count);
            assert.equal(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), next || otherChanged);
            assert.equal(heal.lockDeadlineMs, null);
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const target of ["LTE band", "NR band", "LTE cell", "NR cell"] as const) {
      for (const next of ["new restriction", "automatic", "rejected unlock", "uncertain unlock"] as const) {
        it(`retires a confirmed release of ${target} before ${next} on ${model}`, async () => {
          const direct = model === "H155-381";
          const nr = target.startsWith("NR");
          const cell = target.endsWith("cell");
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          const freq = cpe.settings.lockFreq;
          const endpoint = direct || cell || nr ? "/api/net/lock-freq" : "/api/net/net-mode";
          let stage = "", missed = "", replies = 0;
          const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
            const path = new URL(input instanceof Request ? input.url : input).pathname;
            if (init?.method === "POST" && (path === "/api/net/lock-freq" || path === "/api/net/net-mode")) {
              if (stage === "rejected unlock") return new Response("<error><code>100003</code></error>");
              if ((stage === "release" && path === endpoint) || stage === "uncertain unlock") missed = path;
            } else if (path === missed) {
              missed = "";
              replies++;
              return new Response("<error><code>100004</code></error>");
            }
            return await cpe.fetchImpl(input, init);
          } });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const keepMask = cell && nr && next !== "uncertain unlock" && next !== "rejected unlock";
          try {
            if (keepMask || target === "LTE band") {
              if (direct) freq.lte = { mode: 3, entries: [{ band: 1 }, { band: 3 }], allBands: "1,3" };
              else cpe.settings.netMode.LTEBand = "5";
            }
            if (target === "NR band") freq.nr = { mode: 3, entries: [{ band: 41 }, { band: 78 }], allBands: "41,78" };
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            if (cell) await controls.lockCell(nr ? { rat: "NR", band: 78, arfcn: 650000, pci: 142 }
              : { rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
            else await controls.lockBands(nr ? { nrBands: [78] } : { lteBands: [3] });
            const selected = structuredClone(cpe.settings.lockFreq);
            const mask = cpe.settings.netMode.LTEBand!;
            stage = "release";
            if (nr || direct) await controls.lockBands(nr ? { nrBands: "all" } : { lteBands: "all" });
            else if (cell) await controls.lockBands({ nrBands: "all" });
            else await controls.lockBands({ lteBands: "all" });
            assert.equal(replies, 1);
            const expected = cpe.settings.netMode.LTEBand!;
            stage = next;
            if (next === "new restriction") await controls.lockBands(nr ? { lteBands: [3, 7] } : { nrBands: [28, 78] });
            if (next === "rejected unlock") await assert.rejects(controls.unlockAllLocks());
            if (next === "uncertain unlock") await controls.unlockAllLocks();
            stage = "";
            const lock = controls.getPersistedLockState();
            cpe.setConnectionStatus("902");
            heal = new WanSelfHeal(options);
            heal.start();
            const check = async (ms: number) => {
              const snap = await monitor.refreshTelemetry();
              assert.ok(snap);
              clock = Date.parse(lock.updatedAtIso) + ms;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            };
            const count = cpe.stats.writes.length;
            if (next === "new restriction") {
              await check(180_000);
              assert.equal(freq.nr?.mode, 0);
              assert.equal(freq.lte.mode, keepMask && direct ? 3 : 0);
              if (keepMask && direct) assert.deepEqual(freq.lte.entries.map(e => e.band), [1, 3]);
              if (!direct) assert.equal(cpe.settings.netMode.LTEBand?.toLowerCase(), expected.toLowerCase());
              assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
            } else {
              if (next === "automatic") await check(180_000);
              // The owner re-selects that exact target after the release was confirmed.
              Object.assign(freq, selected);
              cpe.settings.netMode.LTEBand = mask;
              await check(240_000);
              await check(360_000);
              assert.equal(cpe.stats.writes.length, count);
              assert.equal(heal.lockDeadlineMs, null);
              assert.ok(!fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
            }
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const first of ["LTE", "NR"] as const) {
    for (const second of ["LTE cell", "NR cell", "release LTE"] as const) {
      if (first === "NR" && second === "release LTE") continue;
      for (const next of ["restore", "external edit", "lock after", "external after confirmation"] as const) {
        it(`checks the independent LTE mask after incomplete ${first} to ${second} readback (${next})`, async () => {
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
          const release = second === "release LTE";
          let fail = false, writing = false, missed = false;
          const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (writing && init?.method === "POST" && url.endsWith(release ? "/api/net/net-mode" : "/api/net/lock-freq")) fail = true;
            if (fail && init?.method !== "POST" && url.endsWith("/api/net/net-mode")) {
              missed = true;
              fail = false;
              return new Response("<error><code>100004</code></error>");
            }
            return cpe.fetchImpl(input, init);
          } });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          try {
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            await controls.lockBands(first === "LTE" ? { lteBands: [3] } : { nrBands: [78] });
            writing = true;
            let lock = release ? await controls.lockBands({ lteBands: "all", nrBands: [78] })
              : second === "LTE cell" ? await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 })
              : await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
            writing = false;
            assert.equal(missed, true);
            cpe.setConnectionStatus("902");
            if (next === "external after confirmation") {
              const snap = await monitor.refreshTelemetry();
              assert.ok(snap);
              clock = Date.parse(lock.updatedAtIso) + 95_000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            }
            if (next === "lock after") lock = await controls.lockBands({ lteBands: [1, 3] });
            const edited = next.startsWith("external");
            // A re-selected original mask after a confirmed release is also an edit.
            const manual = release && next === "external after confirmation" ? "4" : "40";
            if (edited) cpe.settings.netMode.LTEBand = manual;
            const count = cpe.stats.writes.length;
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            heal = new WanSelfHeal(options);
            heal.start();
            clock = Date.parse(lock.updatedAtIso) + 180_000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            if (edited) {
              assert.equal(cpe.stats.writes.length, count);
              assert.equal(cpe.settings.netMode.LTEBand, manual);
            } else {
              assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
              assert.equal(cpe.settings.lockFreq.lte.mode, 0);
              assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
            }
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const released of ["LTE", "NR"] as const) {
      for (const reply of ["full", "partial", "busy", "edit"] as const) {
        it(`rechecks an incomplete manual unlock on ${model} (${released}, ${reply})`, async () => {
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          let unlocking = false, sent = false;
          const freq = cpe.settings.lockFreq;
          const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (!unlocking || !url.endsWith("/api/net/lock-freq")) return cpe.fetchImpl(input, init);
            if (init?.method === "POST") {
              sent = true;
              const old = structuredClone(freq);
              const response = await cpe.fetchImpl(input, init);
              if (released === "LTE") freq.nr = old.nr!;
              else freq.lte = old.lte;
              return response;
            }
            if (!sent || reply === "full") return cpe.fetchImpl(input, init);
            if (reply === "busy") return new Response("<error><code>100004</code></error>");
            const read = await cpe.fetchImpl(input, init);
            const omit = released === "LTE" ? /<lte_info>[\s\S]*?<\/lte_info>/ : /<nr_info>[\s\S]*?<\/nr_info>/;
            return new Response((await read.text()).replace(omit, ""), { headers: read.headers });
          } });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
          let heal = new WanSelfHeal(options);
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          try {
            assert.ok(await monitor.identifyDevice());
            await monitor.refreshTelemetry();
            await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
            const lock = await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
            unlocking = true;
            await controls.unlockAllLocks();
            unlocking = false;
            assert.equal(sent, true);
            assert.equal(freq.lte.mode, released === "LTE" ? 0 : 2);
            assert.equal(freq.nr?.mode, released === "NR" ? 0 : 2);
            const count = cpe.stats.writes.length;
            if (reply === "edit") {
              if (released === "LTE") freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 209 }] };
              else freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 175 }] };
            }
            cpe.setConnectionStatus("902");
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            heal = new WanSelfHeal(options);
            heal.start();
            clock = Date.parse(lock.updatedAtIso) + 180_000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            if (reply === "edit") assert.equal(cpe.stats.writes.length, count);
            else {
              assert.equal(freq.lte.mode, 0);
              assert.equal(freq.nr?.mode, 0);
              assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
            }
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const [model, scenario] of [
    ["H165-383", "release NR bands"], ["H155-381", "release NR bands"], ["H155-381", "release LTE bands"],
    ["H155-381", "release LTE cell"], ["H155-381", "release NR cell"], ["H155-381", "release owner LTE cell"],
    ["H165-383", "keep NR bands"], ["H155-381", "keep NR cell"], ["H155-381", "keep LTE bands"],
  ] as const) {
    for (const reply of ["full", "partial", "busy", "changed"] as const) {
      it(`recovers a partial radio record on ${model} (${scenario}, ${reply})`, async () => {
        const lte = scenario.includes("LTE");
        const owner = scenario === "release owner LTE cell";
        const keep = scenario.startsWith("keep");
        const before = keep && model === "H155-381";
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        const freq = cpe.settings.lockFreq;
        if (owner) freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 209 }] };
        const original = cpe.settings.netMode.LTEBand;
        let writing = false, sent = false;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!writing || !url.endsWith("/api/net/lock-freq")) return cpe.fetchImpl(input, init);
          if (init?.method === "POST") sent = true;
          if (reply === "full" || sent === before || init?.method === "POST") return cpe.fetchImpl(input, init);
          if (reply === "busy") return new Response("<error><code>100004</code></error>");
          const read = await cpe.fetchImpl(input, init);
          const omit = lte ? /<lte_info>[\s\S]*?<\/lte_info>/ : /<nr_info>[\s\S]*?<\/nr_info>/;
          return new Response((await read.text()).replace(omit, ""), { headers: read.headers });
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const nrCell = { rat: "NR" as const, band: 78, arfcn: 650000, pci: 142 };
          const lteCell = { rat: "LTE" as const, band: 3, arfcn: 1850, pci: 211 };
          if (!keep && !owner && scenario.endsWith("cell")) await controls.lockCell(lteCell);
          let lock = scenario.endsWith("cell") ? await controls.lockCell(nrCell)
            : await controls.lockBands(lte ? { lteBands: [3] } : { nrBands: [78] });
          writing = true;
          const operation = keep ? scenario.endsWith("cell") ? controls.lockBands({ lteBands: "all" }) : controls.lockCell(lte ? nrCell : lteCell)
            : scenario.endsWith("cell") ? controls.lockBands(lte ? { lteBands: "all" } : { nrBands: "all" })
            : controls.lockBands(lte ? { lteBands: "all", nrBands: [78] } : { lteBands: [3], nrBands: "all" });
          if (before && reply !== "full") {
            await assert.rejects(operation);
            assert.equal(sent, false);
          } else {
            lock = await operation;
            assert.equal(sent, true);
          }
          writing = false;
          const count = cpe.stats.writes.length;
          if (reply === "changed") {
            if (lte) freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 212 }] };
            else freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 175 }] };
          }
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal = new WanSelfHeal(options);
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          if (reply === "changed") {
            assert.equal(cpe.stats.writes.length, count);
            assert.equal((lte ? freq.lte : freq.nr)?.entries[0]?.pci, lte ? 212 : 175);
          } else {
            assert.equal(freq.nr?.mode, 0);
            assert.equal(freq.lte.mode, 0);
            // Mixed band and cell recovery releases the LTE mask. Two band
            // changes instead restore the exact original selection.
            const expected = keep && model === "H165-383" ? "7fffffffffffffff" : original;
            assert.ok(expected);
            assert.equal(cpe.settings.netMode.LTEBand?.toLowerCase(), expected.toLowerCase());
            assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const step of ["bands", "cell", "both"] as const) {
      it(`checks secondary carriers before any new ${step} POST on ${model}`, async () => {
        let missing = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        const freq = cpe.settings.lockFreq;
        cpe.settings.netMode.LTEBand = "5";
        if (model === "H155-381") freq.lte = { mode: 3, entries: [{ band: 3 }, { band: 1 }], allBands: "1,3" };
        freq.nr = { mode: 3, entries: [{ band: 78 }], allBands: "41,78" };
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const reply = await cpe.fetchImpl(input, init);
          if (!missing || !url.endsWith("/api/net/lock-freq") || init?.method === "POST") return reply;
          return new Response((await reply.text()).replace(/<all_bands>41,78<\/all_bands>/, ""), { headers: reply.headers });
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const lock = await controls.lockBands({ lteBands: [3] });
          const sent = cpe.stats.writes.length;
          missing = true;
          await assert.rejects(step === "cell" ? controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })
            : controls.lockBands({ ...(step === "both" ? { lteBands: [1] } : {}), nrBands: [28, 78] }), /cannot check/i);
          missing = false;
          assert.equal(cpe.stats.writes.length, sent);
          assert.equal(freq.nr?.allBands, "41,78");
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          if (model === "H165-383") assert.equal(cpe.settings.netMode.LTEBand, "5");
          else assert.deepEqual(freq.lte.entries.map(e => e.band), [1, 3]);
          assert.equal(freq.nr?.allBands, "41,78");
          assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const [model, scenario] of [
    ["H165-383", "both cells"], ["H165-383", "cell second"],
    ["H165-383", "auxiliary NR"], ["H155-381", "auxiliary NR"], ["H155-381", "auxiliary LTE"],
    ["H165-383", "missing entries"],
  ] as const) {
    it(`preserves both existing sides when changing one mask twice on ${model} (${scenario})`, async () => {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
      const freq = cpe.settings.lockFreq;
      const nr = scenario === "auxiliary LTE";
      cpe.settings.netMode.LTEBand = "5";
      freq.lte = { mode: 3, entries: [{ band: 3 }, { band: 1 }], allBands: "1,3" };
      if (scenario === "both cells" || scenario === "cell second") {
        freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 211 }] };
        freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 143 }] };
      } else if (nr) {
        freq.lte = { mode: 3, entries: [{ band: 3 }], allBands: "1,3" };
        freq.nr = { mode: 3, entries: [{ band: 41 }], allBands: "41" };
      } else {
        if (model === "H165-383") freq.lte = { mode: 0, entries: [] };
        freq.nr = scenario === "missing entries" ? { mode: 3, entries: [], allBands: "78" }
          : { mode: 3, entries: [{ band: 78 }], allBands: "41,78" };
      }
      const fx = fixture(cpe);
      const { scheduler, controls, monitor } = fx.core;
      let clock = Date.now();
      const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
      let heal = new WanSelfHeal(options);
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        assert.ok(await monitor.identifyDevice());
        await monitor.refreshTelemetry();
        if (scenario === "missing entries") {
          await assert.rejects(controls.lockBands({ lteBands: [3] }), /cannot check/i);
          assert.equal(cpe.stats.writes.length, 0);
          return;
        }
        const original = structuredClone(freq);
        await controls.lockBands(nr ? { nrBands: [78] } : { lteBands: [3] });
        assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
        const lock = scenario === "cell second" ? await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 212 })
          : await controls.lockBands(nr ? { nrBands: [41, 78] } : { lteBands: [3, 7] });
        assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
        cpe.setConnectionStatus("902");
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        heal = new WanSelfHeal(options);
        heal.start();
        clock = Date.parse(lock.updatedAtIso) + 180_000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        if (scenario === "cell second") assert.equal(freq.lte.mode, 0);
        else if (model === "H165-383") assert.equal(cpe.settings.netMode.LTEBand, "5");
        else if (nr) assert.deepEqual(freq.nr?.entries.map(e => e.band), [41]);
        else assert.deepEqual(freq.lte.entries.map(e => e.band), [1, 3]);
        assert.deepEqual(nr ? freq.lte : freq.nr, nr ? original.lte : original.nr);
        assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const next of ["release", "replace"] as const) {
    it(`preserves the original LTE mask across a subsequent NR ${next} when NR was restricted before identification`, async () => {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, writes: { shared: {} } });
      cpe.settings.netMode.LTEBand = "5";
      cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }] };
      const fx = fixture(cpe);
      const { scheduler, controls, monitor } = fx.core;
      let clock = Date.now();
      const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
      let heal = new WanSelfHeal(options);
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        assert.ok(await monitor.identifyDevice());
        await monitor.refreshTelemetry();
        await controls.lockBands({ lteBands: [1] });
        assert.equal(cpe.settings.netMode.LTEBand, "1");
        const lock = await controls.lockBands({ nrBands: next === "replace" ? [41] : "all" });
        assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
        cpe.setConnectionStatus("902");
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        heal = new WanSelfHeal(options);
        heal.start();
        clock = Date.parse(lock.updatedAtIso) + 180_000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        assert.equal(cpe.settings.netMode.LTEBand, "5");
        assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const [model, rat] of [["H165-383", "LTE"], ["H155-381", "LTE"], ["H155-381", "NR"]] as const) {
    for (const edited of [true, false]) for (const bandFirst of [true, false]) {
      it(`preserves an owner cell present at first identification on ${model} when locking ${rat} (later edit ${edited}, band first ${bandFirst})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        const freq = cpe.settings.lockFreq;
        const key = rat === "LTE" ? "nr" : "lte";
        const original = rat === "LTE" ? { band: 78, freq: 650000, pci: 143 } : { band: 3, freq: 1850, pci: 213 };
        freq[key] = { mode: 2, entries: [original] };
        const fx = fixture(cpe);
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          if (bandFirst) {
            await controls.lockBands(rat === "LTE" ? { lteBands: [1] } : { nrBands: [78] });
            assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
          }
          const lock = await controls.lockCell(rat === "LTE" ? { rat, band: 3, arfcn: 1850, pci: 211 }
            : { rat, band: 78, arfcn: 650000, pci: 142 });
          assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
          const sent = cpe.stats.writes.length;
          if (edited) freq[key] = { mode: 2, entries: [{ ...original, pci: 165 }] };
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal = new WanSelfHeal(options);
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          if (!edited && bandFirst && model === "H165-383") {
            assert.notEqual(cpe.settings.netMode.LTEBand, "1");
            assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
          } else assert.equal(cpe.stats.writes.length, sent + (edited ? 0 : 1));
          assert.equal(freq[key]?.entries[0]?.pci, edited ? 165 : original.pci);
          assert.equal(freq[rat === "LTE" ? "lte" : "nr"]?.mode, edited ? 2 : 0);
          if (!edited) assert.equal(controls.getPersistedLockState().cellLock?.pci, original.pci);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const form of ["cell", "band"] as const) {
    for (const result of ["NR only", "NR only with owner LTE", "NR only with settled LTE", "LTE only", "LTE only with NR still held", "LTE only with owner NR"] as const) {
      it(`tracks each side of an H165 partial NR ${form} write (${result}) across restart`, async () => {
        let partial = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS,
          writes: { shared: {}, modelWrite: path => {
            if (partial && path === "/api/net/lock-freq") {
              if (result.startsWith("NR only")) cpe.settings.lockFreq.nr = form === "cell"
                ? { mode: 2, entries: [{ band: 78, freq: 650000, pci: 143 }] } : { mode: 3, entries: [{ band: 41 }] };
              else cpe.settings.lockFreq.lte = { mode: 0, entries: [] };
              return true;
            }
          } } });
        const fx = fixture(cpe);
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 180_000, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        const prior = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 142 }] };
        try {
          assert.ok(await monitor.identifyDevice());
          cpe.settings.netMode.LTEBand = "5";
          await monitor.refreshTelemetry();
          heal.start();
          if (result === "LTE only with NR still held") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          if (result === "LTE only with owner NR") cpe.settings.lockFreq.nr = structuredClone(prior);
          const keepLte = result === "NR only with owner LTE" || result === "NR only with settled LTE";
          if (result === "NR only with owner LTE") {
            cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 211 }] };
          } else {
            const lte = await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
            if (result === "NR only with settled LTE") {
              const up = await monitor.refreshTelemetry();
              assert.ok(up);
              for (const delta of [1, 120_001]) {
                clock = Date.parse(lte.updatedAtIso) + delta;
                await heal.ingestTelemetry({ ...up, capturedAtMs: clock });
              }
              assert.equal(heal.lockDeadlineMs, null);
            }
          }
          const originalLte = structuredClone(cpe.settings.lockFreq.lte);
          partial = true;
          const state = form === "cell" ? await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 143 })
            : await controls.lockBands({ nrBands: [41] });
          partial = false;
          const check = scheduler.genericWrites.at(-1)?.readback;
          await heal.stop();
          const sent = cpe.stats.writes.length;
          // The owner now selects precisely the cell/band the router ignored.
          if (result === "LTE only") cpe.settings.lockFreq.nr = form === "cell"
            ? { mode: 2, entries: [{ band: 78, freq: 650000, pci: 143 }] } : { mode: 3, entries: [{ band: 41 }] };
          const expected = result === "LTE only" ? structuredClone(cpe.settings.lockFreq.nr) :
            result === "LTE only with owner NR" ? prior : { mode: 0, entries: [] };
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal = new WanSelfHeal(options);
          heal.start();
          for (const delta of [180_000, 240_000, 420_000]) {
            clock = Date.parse(state.updatedAtIso) + delta;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          assert.deepEqual(cpe.settings.lockFreq.nr, expected);
          assert.deepEqual(cpe.settings.lockFreq.lte, keepLte ? originalLte : { mode: 0, entries: [] });
          if (result !== "NR only" || form === "cell") assert.equal(cpe.settings.netMode.LTEBand, "5");
          if (result === "LTE only" || result === "LTE only with owner NR") assert.equal(cpe.stats.writes.length, sent);
          assert.equal(check, "mismatch");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const retained of model === "H165-383" ? ["nr"] as const : ["nr", "lte"] as const) {
      it(`restores only the applied side of a partial dual band lock on ${model}, keeping the ${retained} cell`, async () => {
        let partial = true;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS,
          writes: { shared: {}, modelWrite: path => {
            if (partial && path === "/api/net/lock-freq") {
              if (model === "H155-381") {
                if (retained === "lte") cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
                else cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 1 }] };
              }
              return true;
            }
          } } });
        const fx = fixture(cpe);
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          cpe.settings.netMode.LTEBand = "5";
          cpe.settings.lockFreq[retained] = { mode: 2, entries: [retained === "nr"
            ? { band: 78, freq: 650000, pci: 143 } : { band: 3, freq: 1850, pci: 211 }] };
          await monitor.refreshTelemetry();
          const original = structuredClone(cpe.settings.lockFreq);
          const lock = await controls.lockBands({ lteBands: [1], nrBands: [41] });
          partial = false;
          assert.equal(scheduler.genericWrites.at(-1)?.readback, "mismatch");
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal = new WanSelfHeal(options);
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.deepEqual(cpe.settings.lockFreq, original);
          assert.equal(cpe.settings.netMode.LTEBand, "5");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const model of ["H165-383", "H155-381"]) {
    for (const target of model === "H155-381" ? ["cell", "band", "auto"] : ["cell", "auto"]) {
      it(`retires the final confirmed ${target} on ${model} even with a missing peer in the reply`, async () => {
        let releasing = false, omit = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS,
          writes: { shared: {}, modelWrite: path => {
            if (releasing && path === "/api/net/lock-freq") {
              cpe.settings.lockFreq.lte = { mode: 0, entries: [] };
              omit = true;
              return true;
            }
          } } });
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!omit || !url.endsWith("/api/net/lock-freq") || init?.method === "POST") return cpe.fetchImpl(input, init);
          omit = false;
          const peer = cpe.settings.lockFreq.nr;
          cpe.settings.lockFreq.nr = null;
          try { return await cpe.fetchImpl(input, init); }
          finally { cpe.settings.lockFreq.nr = peer; }
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const options = { scheduler, controls, monitor, lockRollbackAfterMs: 180_000, reconnectAfterMs: 0, now: () => clock, log: () => undefined };
        let heal = new WanSelfHeal(options);
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          heal.start();
          const lock = target === "band" ? await controls.lockBands({ lteBands: [3] }) :
            await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          const original = structuredClone(cpe.settings.lockFreq.lte);
          releasing = true;
          if (target === "auto") {
            cpe.setConnectionStatus("902");
            const down = await monitor.refreshTelemetry();
            assert.ok(down);
            clock = Date.parse(lock.updatedAtIso) + 180_000;
            await heal.ingestTelemetry({ ...down, capturedAtMs: clock });
            assert.equal(heal.lockDeadlineMs, null);
          } else await controls.unlockAllLocks();
          releasing = false;
          assert.equal(cpe.settings.lockFreq.lte.mode, 0);
          assert.notEqual(scheduler.genericWrites.at(-1)?.readback, "match");
          await heal.stop();
          cpe.settings.lockFreq.lte = original;
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          const sent = cpe.stats.writes.length;
          heal = new WanSelfHeal(options);
          heal.start();
          for (const elapsed of [180_000, 240_000, 420_000]) {
            clock = Date.parse(lock.updatedAtIso) + elapsed;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          assert.equal(cpe.stats.writes.length, sent);
          assert.equal(controls.getPersistedLockState().mode, "unlocked");
          assert.equal(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), false);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
    for (const edited of [true, false]) {
      it(`waits for the earlier cell PCI on ${model} before deciding whether it changed (edit ${edited})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        const fx = fixture(cpe);
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          const lock = await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          const sent = cpe.stats.writes.length;
          const peer = cpe.settings.lockFreq.nr!.entries[0]!;
          delete peer.pci;
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.equal(cpe.stats.writes.length, sent);
          assert.equal(scheduler.stateStore.getState().selfHealLockWatch?.settled, false);
          peer.pci = edited ? 164 : 142;
          clock += 240_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], edited ? [2, 2] : [0, 0]);
          if (edited) assert.equal(cpe.stats.writes.length, sent);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
    for (const released of ["lte", "nr"] as const) for (const manual of [true, false, ...(model === "H165-383" ? ["nr", "both"] : [])]) for (const reselected of [true, false]) {
      it(`retires only the released HiLink radio on ${model} (${released}, manual ${manual}, reselected ${reselected})`, async () => {
        let partial = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS,
          writes: { shared: {}, modelWrite: path => {
            if (partial && path === "/api/net/lock-freq") {
              cpe.settings.lockFreq[released] = { mode: 0, entries: [] };
              return true;
            }
          } } });
        const fx = fixture(cpe);
        const { scheduler, controls, monitor } = fx.core;
        const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0 });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          const lock = await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          const before = structuredClone(cpe.settings.lockFreq[released]!);
          cpe.setConnectionStatus("902");
          const undo = () => controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true);
          partial = true;
          if (typeof manual === "string") {
            await controls.lockBands(manual === "nr" ? { nrBands: "all" } : { lteBands: "all", nrBands: "all" });
          } else if (manual) await controls.unlockAllLocks();
          else await assert.rejects(undo());
          partial = false;
          const left = released === "lte" ? "NR" : "LTE";
          const pending = scheduler.stateStore.getState().selfHealLockWatch;
          assert.equal(pending?.guardedCells?.[released === "lte" ? "LTE" : "NR"], undefined);
          assert.equal(pending?.guardedCells?.[left]?.rat, left);
          assert.equal(controls.getPersistedLockState().cellLock?.rat, left);
          const at = controls.getPersistedLockState().updatedAtIso;
          if (typeof manual !== "string") assert.equal(at, lock.updatedAtIso);
          if (reselected) cpe.settings.lockFreq[released] = before;
          assert.equal((await controls.rollBackLocks(at, undefined, "cell", () => true, true)).applied, !reselected);
          assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], reselected ? [2, 2] : [0, 0]);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
    for (const target of ["LTE", "NR", "band"] as const) {
      it(`waits for complete HiLink target fields before rollback on ${model} (${target})`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        const fx = fixture(cpe);
        const { monitor, controls } = fx.core;
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const lock = target === "band" ? await controls.lockBands({ nrBands: [78] })
            : await controls.lockCell(target === "LTE" ? { rat: target, band: 3, arfcn: 1850, pci: 211 } :
              { rat: target, band: 78, arfcn: 650000, pci: 142 });
          cpe.setConnectionStatus("902");
          const radio = target === "LTE" ? cpe.settings.lockFreq.lte : cpe.settings.lockFreq.nr!;
          const entries = structuredClone(radio.entries);
          if (target === "band") { radio.entries = []; radio.allBands = ""; }
          else delete radio.entries[0]!.pci;
          const undo = () => controls.rollBackLocks(lock.updatedAtIso, undefined, target === "band" ? "band" : "cell", () => true, true);
          const sent = cpe.stats.writes.length;
          await assert.rejects(undo(), CpeControlValidationError);
          assert.equal(cpe.stats.writes.length, sent);
          radio.entries = target === "band" ? [{ band: 41 }] : [{ ...entries[0]!, pci: 177 }];
          assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
          assert.equal(cpe.stats.writes.length, sent);
          radio.entries = entries;
          assert.equal((await undo()).applied, true);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const action of ["manual", "partial before and after", "explicit NR", "recovery"] as const) {
    it(`requires the released HiLink radio to be present in readback (${action})`, async () => {
      let releasing = false;
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS,
        writes: { shared: {}, modelWrite: path => releasing && path === "/api/net/lock-freq" ? true : undefined } });
      let omit = false;
      const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const saved = cpe.settings.lockFreq.nr;
        if (releasing && url.endsWith("/api/net/lock-freq")) {
          if (init?.method === "POST") omit = true;
          else if (omit) { cpe.settings.lockFreq.nr = null; omit = false; }
        }
        try { return await cpe.fetchImpl(input, init); }
        finally { if (!cpe.settings.lockFreq.nr) cpe.settings.lockFreq.nr = saved; }
      } });
      const { monitor, controls, scheduler } = fx.core;
      try {
        assert.ok(await monitor.identifyDevice());
        await monitor.refreshTelemetry();
        const lock = await controls.lockBands({ nrBands: [78] });
        cpe.setConnectionStatus("902");
        releasing = true;
        omit = action === "partial before and after";
        if (action === "manual" || omit) await controls.unlockAllLocks();
        else if (action === "explicit NR") await controls.lockBands({ nrBands: "all" });
        else await assert.rejects(controls.rollBackLocks(lock.updatedAtIso, { lteMask: ADVERTISED_MASK, nrMask: "all" }, "band", () => true, true));
        assert.notEqual(scheduler.genericWrites.at(-1)?.readback, "match");
        assert.deepEqual(controls.getPersistedLockState().nrBands, [78]);
        assert.equal(cpe.settings.lockFreq.nr?.mode, 3);
      } finally { await fx.cleanup(); }
    });
  }

  for (const model of ["H165-383", "H155-381"]) for (const scenario of [
    "LTE release", "NR release", "LTE unlock", "NR unlock", "cell first", "bands first", "same only", "LTE ignored", "NR ignored", "ignored cell", "ignored band", "edited cell",
  ]) {
    it(`honors existing restrictions and keeps unconfirmed releases watched on ${model} (${scenario})`, async () => {
      const writes: FamilyWrites = { shared: {}, ignore: false };
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes });
      const fx = fixture(cpe);
      const { controls, monitor, scheduler } = fx.core;
      let clock = Date.now(), probes = 0;
      const heal = new WanSelfHeal({ controls, monitor, scheduler, lockRollbackAfterMs: 180_000, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined, lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      const cell = () => controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const freq = model === "H155-381";
      const repeat = !scenario.startsWith("LTE") && !scenario.startsWith("NR");
      try {
        if (repeat) {
          if (freq) cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 1 }, { band: 3 }] };
          else cpe.settings.netMode.LTEBand = "5";
        }
        assert.ok(await monitor.identifyDevice());
        await monitor.refreshTelemetry();
        scheduler.on("control:applied", event => heal.noteControl(event));
        if (scenario.startsWith("ignored ") || scenario === "edited cell") {
          const first = await cell();
          writes.ignore = true;
          if (scenario === "ignored band") await controls.lockBands({ lteBands: [3] });
          else await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 143 });
          writes.ignore = false;
          assert.equal(scheduler.genericWrites.at(-1)?.readback, "mismatch");
          assert.deepEqual(controls.getPersistedLockState(), first);
          if (scenario === "edited cell") cpe.settings.lockFreq.nr!.entries[0]!.pci = 144;
        } else if (repeat) {
          if (scenario === "cell first") await cell();
          await controls.lockBands({ lteBands: [1, 3] });
          if (scenario === "bands first") await cell();
        } else {
          const lte = scenario.startsWith("LTE");
          await controls.lockBands(lte ? { lteBands: [3] } : { nrBands: [78] });
          writes.ignore = true;
          if (scenario.endsWith("unlock")) await controls.unlockAllLocks();
          else if (scenario.endsWith("ignored")) {
            const state = await controls.lockBands(lte ? { lteBands: [1] } : { nrBands: [41] });
            assert.deepEqual(lte ? state.lteBands : state.nrBands, lte ? [3] : [78]);
          } else await controls.lockBands(lte ? { lteBands: "all" } : { nrBands: "all" });
          writes.ignore = false;
          assert.equal(scheduler.genericWrites.at(-1)?.readback, "mismatch");
          assert.equal(controls.getPersistedLockState().mode, "band_lock");
        }
        const lock = controls.getPersistedLockState();
        cpe.setConnectionStatus("902");
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        const requests = cpe.stats.requests.length;
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(probes, scenario === "same only" ? 0 : 9);
        if (scenario === "same only") assert.equal(cpe.stats.requests.length, requests);
        else if (scenario === "edited cell") assert.equal(cpe.settings.lockFreq.nr?.entries[0]?.pci, 144);
        else assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), fx.alerts.map(a => a.code).join(","));
        if (scenario !== "edited cell") assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
        if (freq) assert.deepEqual(cpe.settings.lockFreq.lte.entries.map(e => e.band), repeat ? [1, 3] : []);
        else if (repeat) assert.equal(cpe.settings.netMode.LTEBand, "5");
        else assert.notEqual(cpe.settings.netMode.LTEBand, "4");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }
});

describe("experimental gate: by default", () => {
  it("carries a missing upload direction to telemetry and speed events without erasing a measured zero", async () => {
    const endpoints = { ...ENDPOINTS, "/api/monitoring/traffic-statistics": "<response><CurrentDownloadRate>0</CurrentDownloadRate></response>" };
    const f = fixture(createCpeFamily({ login: "sha256", tokenFlow: "token", model: MODEL, firmware: "11.0", endpoints }));
    try {
      await f.core.monitor.identifyDevice();
      const ticks: { downloadBps: number; unreportedRates?: string[] }[] = [];
      f.core.monitor.on("speed", tick => ticks.push(tick));
      const first = await f.core.monitor.refreshTelemetry();
      assert.deepEqual(first?.traffic.unreportedRates, ["upload"]);
      assert.deepEqual(ticks[0]?.unreportedRates, ["upload"]);
      assert.equal(ticks[0]?.downloadBps, 0);
      endpoints["/api/monitoring/traffic-statistics"] = "<response><CurrentUploadRate>10</CurrentUploadRate></response>";
      const second = await f.core.monitor.refreshTelemetry();
      assert.deepEqual(second?.traffic.unreportedRates, ["download"]);
      assert.deepEqual(ticks[1]?.unreportedRates, ["download"]);
      endpoints["/api/monitoring/traffic-statistics"] = "<response><CurrentConnectTime>100</CurrentConnectTime></response>";
      const last = await f.core.monitor.refreshTelemetry();
      assert.deepEqual(last?.traffic.unreportedRates, ["download", "upload"]);
      assert.equal(ticks.length, 2);
    } finally { await f.cleanup(); }
  });

  it("has the writes FengSui implements for the model on, and refuses the rest before any session", async () => {
    const { cpe, fx } = await identified();
    try {
      const { features, writes } = fx.core.scheduler.getStatus().device;
      assert.equal(writes, "experimental");
      assert.deepEqual([features.bandLock, features.reboot, features.reconnect, features.mobileData, features.smsWrite], ["enabled", "enabled", "enabled", "enabled", "enabled"]);
      // The H168-383's locks and switches: implemented for HiLink, but this router has none of their endpoints
      assert.deepEqual([features.cellLock, features.securitySwitches, features.wifi, features.antenna, features.accessControl], Array.from({ length: 5 }, () => "unsupported"));
      const sent = cpe.stats.requests.length;
      const unimplemented = WRITES.filter(([action]) => features[CONTROL_FEATURES[action]] === "unsupported");
      assert.equal(unimplemented.length, 6);
      for (const [action, run] of unimplemented) {
        await assert.rejects(run(fx), (err) => refused(action)(err) && !(err instanceof DeviceWriteDisabledError) && (err as DeviceReadOnlyError).errorCode === "DEVICE_UNVERIFIED_READ_ONLY", action);
      }
      assert.deepEqual(cpe.stats.writes, []);
      assert.equal(cpe.stats.requests.length, sent, "not even a login");
      assert.deepEqual(fx.core.scheduler.genericWrites, [], "nothing to record");
      // With nothing asked of its owner, an implemented write goes out
      await fx.core.controls.setMobileData(false);
      assert.deepEqual(posts(cpe), ["/api/dialup/mobile-dataswitch <request><dataswitch>0</dataswitch></request>"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses every write once its owner turned them all off, before any session, and says which kind of refusal it is", async () => {
    const { cpe, fx } = await identified();
    try {
      fx.only();
      const { features } = fx.core.scheduler.getStatus().device;
      assert.deepEqual([features.bandLock, features.reboot, features.reconnect, features.mobileData, features.smsWrite], ["disabled", "disabled", "disabled", "disabled", "disabled"]);
      assert.equal(features.cellLock, "unsupported", "turning off a write the router showed no sign of changes nothing");
      const sent = cpe.stats.requests.length;
      for (const [action, run] of WRITES) {
        const off = features[CONTROL_FEATURES[action]] === "disabled";
        await assert.rejects(
          run(fx),
          (err) => refused(action)(err) && err instanceof DeviceWriteDisabledError === off && (err as DeviceReadOnlyError).errorCode === (off ? "DEVICE_WRITE_DISABLED" : "DEVICE_UNVERIFIED_READ_ONLY"),
          action
        );
      }
      assert.deepEqual(cpe.stats.writes, []);
      assert.equal(cpe.stats.requests.length, sent, "not even a login");
      assert.deepEqual(fx.core.scheduler.genericWrites, [], "nothing to record");
      const audit = fx.audits.find((a) => a.action === "reboot_cpe");
      assert.deepEqual([audit?.outcome, /turned off for this router \(B535-232\)/.test(audit?.detail ?? "")], ["refused", true]);
    } finally {
      await fx.cleanup();
    }
  });

  it("has a second line: a write the router showed no sign of reads first and writes nothing, should one ever get past the gate", async () => {
    const { cpe, fx } = await identified();
    try {
      // A gate that let every write through on this model (it never does: these stay unsupported)
      fx.core.scheduler.device.writeAccess = () => "experimental";
      const shared = WRITES.filter(([action]) => ["cellLock", "securitySwitches", "wifi", "antenna", "accessControl"].includes(CONTROL_FEATURES[action]));
      assert.equal(shared.length, 6);
      for (const [action, run] of shared) await assert.rejects(run(fx), (err) => err instanceof CpeControlValidationError || err instanceof CpeApiError, action);
      assert.deepEqual(cpe.stats.writes, [], "the router got no write");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("experimental gate: the H168-383's locks and switches on an H165-383 (#71)", () => {
  /** What the probe reads for the access control: the filter, its size, and the host list naming the machine running FengSui. */
  const H165_ENDPOINTS: Readonly<Record<string, string>> = {
    ...ENDPOINTS,
    "/api/wlan/multi-macfilter-settings-ex":
      "<response><Ssids><Ssid><wifimacwhitelist></wifimacwhitelist><Index>0</Index><wifimacblacklist></wifimacblacklist></Ssid></Ssids><wifimacfilterstatus>2</wifimacfilterstatus><enable>0</enable></response>",
    "/api/wlan/wifi-feature-switch": "<response><wifimaxmacfilternum>64</wifimaxmacfilternum></response>",
    "/api/system/HostInfo": JSON.stringify([{ MACAddress: "00:00:5E:00:53:01", HostName: "nas", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", IsLocalDevice: true }]),
  };
  async function h165(writes: FamilyWrites = {}, wrap: (f: typeof fetch) => typeof fetch = (f) => f, model = "H165-383") {
    // The filter write is taken and kept nowhere: the mock's filter answer never changes
    const cpe = createCpeFamily({
      login: "sha256",
      tokenFlow: "token",
      model,
      firmware: "4.4.0.1(H1600SP1C983)",
      endpoints: H165_ENDPOINTS,
      writes: { shared: {}, modelWrite: (path) => (path === "/api/wlan/multi-macfilter-settings" ? true : undefined), ...writes },
    });
    const fx = fixture({ fetchImpl: wrap(cpe.fetchImpl), password: cpe.password });
    assert.ok(await fx.core.monitor.identifyDevice());
    return { cpe, fx };
  }
  const record = (fx: Fixture) => fx.core.scheduler.genericWrites.map((r) => [r.action, r.feature, r.endpoints.join(" "), r.outcome, r.readback]);

  it("opens them where the probe found their endpoints; each is read first, sent once and read back", async () => {
    const { cpe, fx } = await h165();
    try {
      const { features } = fx.core.scheduler.getStatus().device;
      // Its retests confirmed these, and of the security switches all but the firewall, which stays open as an experimental write
      assert.deepEqual([features.cellLock, features.securitySwitches, features.wifi, features.antenna, features.accessControl], ["verified", "enabled", "verified", "verified", "verified"]);
      assert.deepEqual(fx.core.scheduler.getStatus().device.verifiedSwitches, ["upnp", "dmz"]);
      assert.deepEqual(fx.core.scheduler.getStatus().device.lockRats, ["LTE", "NR"]);

      // A band lock with 5G bands: LTE through net-mode, 5G through lock-freq, one record for both
      const lock = await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: ["N78"] });
      assert.deepEqual([lock.mode, lock.lteBands, lock.nrBands], ["band_lock", [1, 3], [78]]);
      assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 3, entries: [{ band: 78 }] });
      // A cell lock, an unlock of every lock, the switches, Wi-Fi 7 and the antenna
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      assert.deepEqual([cell.mode, cell.cellLock?.pci], ["cell_lock", 211]);
      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([unlocked.mode, cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], ["unlocked", 0, 0]);
      await fx.core.controls.setSecuritySwitches({ upnpEnabled: false });
      await fx.core.controls.setWifi7Settings({ mloEnable: true });
      await fx.core.controls.setAntennaMode("external");
      assert.deepEqual([cpe.settings.switches.upnp["UpnpStatus"], cpe.settings.wifi7.MloEnable, cpe.settings.antenna()], ["0", true, "2"]);
      // The filter write the router took but did not keep must not be presented as a verified second step.
      const wifiResult = await fx.core.controls.setWifiAccess({ kind: "block", macAddress: "00:00:5E:00:53:03", name: "phone" }, { requesterIp: null, confirm: true });
      assert.equal(wifiResult.verified, false);
      assert.equal(wifiResult.changed, false);

      assert.deepEqual(record(fx), [
        ["lock_band", "bandLock", "/api/net/net-mode /api/net/lock-freq", "applied", "match"],
        ["lock_cell", "cellLock", "/api/net/lock-freq", "applied", "match"],
        ["unlock_rf_locks", "bandLock", "/api/net/net-mode /api/net/lock-freq", "applied", "match"],
        ["set_security_switches", "securitySwitches", "/api/security/upnp", "applied", "match"],
        ["set_wifi7_mlo", "wifi", "/api/wlan/wlandbho", "applied", "match"],
        ["set_antenna_mode", "antenna", "/api/device/antenna_set_type", "applied", "match"],
        ["set_wifi_access", "accessControl", "/api/wlan/multi-macfilter-settings", "applied", "mismatch"],
      ]);
      assert.ok(fx.alerts.some((a) => /set_wifi_access|Wi-Fi/i.test(JSON.stringify(a))), "the mismatch raises the alert of an experimental write");
      // Every write sent once: no request was repeated
      assert.deepEqual(
        cpe.stats.writes.map((w) => w.path),
        [
          "/api/net/net-mode",
          "/api/net/lock-freq",
          "/api/net/lock-freq",
          "/api/net/net-mode",
          "/api/net/lock-freq",
          "/api/security/upnp",
          "/api/wlan/wlandbho",
          "/api/device/antenna_set_type",
          "/api/wlan/multi-macfilter-settings",
        ]
      );
      // Every field but the record's own id and time, which are random digits and can hold "211" by chance
      const json = JSON.stringify(fx.core.scheduler.genericWrites.map((r) => [r.action, r.feature, r.model, r.endpoints, r.outcome, r.code, r.readback, r.reason]));
      for (const value of ["211", '"300"', "650000", "00:00:5E:00:53:03", "UpnpStatus"]) assert.ok(!json.includes(value), `no payload value: ${value}`);
    } finally {
      await fx.cleanup();
    }
  });

  for (const [model, verified] of [["H165-383", true], [UNCONFIRMED, false]] as const) it(`offers the cell lock and Wi-Fi 7 as ${verified ? "verified" : "experimental"} writes on the ${model}, and its owner can turn them off`, async () => {
    const { cpe, fx } = await h165({}, undefined, model);
    try {
      const { device } = fx.core.scheduler;
      const writes = [
        ["cellLock", () => fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 })],
        ["wifi", () => fx.core.controls.setWifi7Settings({ mloEnable: true })],
      ] as const;
      for (const [feature, write] of writes) {
        assert.deepEqual([device.writeState(feature), device.writeReason(feature)], [verified ? "verified" : "enabled", "open"], feature);
        assert.equal(unconfirmedWrite(fx.core.scheduler.getStatus(), [feature]), !verified, `${feature}: whether the console's confirmation says it was never checked`);
        await write();
        assert.equal(/Experimental write/i.test(fx.applied.at(-1)?.summaryEn ?? ""), !verified, feature);
      }
      device.setDisabledWrites(writes.map(([feature]) => ({ model, feature })));
      const sent = cpe.stats.requests.length;
      for (const [feature, write] of writes) await assert.rejects(write(), (err: unknown) => err instanceof DeviceWriteDisabledError && err.feature === feature, feature);
      assert.equal(cpe.stats.requests.length, sent, "nothing was sent");
    } finally {
      await fx.cleanup();
    }
  });

  /** Each security switch alone, and two together. */
  const SWITCHES = [
    ["upnp", { upnpEnabled: false }, ["/api/security/upnp"]],
    ["dmz", { dmz: { enabled: true, ipAddress: "192.168.8.100" } }, ["/api/security/dmz"]],
    ["firewall", { firewall: { wanPortPingSwitch: true } }, ["/api/security/firewall-switch"]],
    ["upnp and dmz", { upnpEnabled: true, dmz: { enabled: false } }, ["/api/security/upnp", "/api/security/dmz"]],
    ["upnp and firewall", { upnpEnabled: false, firewall: { wanPortPingSwitch: false } }, ["/api/security/upnp", "/api/security/firewall-switch"]],
  ] as const;

  it("writes UPnP and the DMZ as verified, and a change with the firewall in it as experimental, UPnP or not", async () => {
    const { cpe, fx } = await h165();
    try {
      for (const [name, command, endpoints] of SWITCHES) {
        const sent = cpe.stats.writes.length;
        await fx.core.controls.setSecuritySwitches(command);
        const event = fx.applied.at(-1);
        const experimental = name.includes("firewall");
        assert.equal(event?.action, "set_security_switches", name);
        assert.deepEqual([/Experimental write/i.test(event?.summaryEn ?? ""), /实验性写入/.test(event?.summaryZh ?? "")], [experimental, experimental], `${name}: ${event?.summaryEn}`);
        assert.equal(fx.audits.at(-1)?.detail, event?.summaryEn, "the audit says the same");
        // Either way each part goes out once, is read back and recorded
        assert.deepEqual(cpe.stats.writes.slice(sent).map((w) => w.path), endpoints, name);
        assert.deepEqual(event?.check, { endpoints, readback: "match", reason: null }, name);
        assert.deepEqual(record(fx).at(-1), ["set_security_switches", "securitySwitches", endpoints.join(" "), "applied", "match"], name);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the one switch over all three: turned off, every change is refused before any session", async () => {
    const { cpe, fx } = await h165();
    try {
      fx.core.scheduler.device.setDisabledWrites([{ model: "H165-383", feature: "securitySwitches" }]);
      assert.equal(fx.core.scheduler.getStatus().device.features.securitySwitches, "disabled");
      const sent = cpe.stats.requests.length;
      for (const [name, command] of SWITCHES) {
        await assert.rejects(fx.core.controls.setSecuritySwitches(command), (err: unknown) => err instanceof DeviceWriteDisabledError && err.errorCode === "DEVICE_WRITE_DISABLED" && err.feature === "securitySwitches", name);
        assert.equal(fx.audits.at(-1)?.outcome, "refused", name);
      }
      assert.equal(cpe.stats.requests.length, sent, "nothing was sent");
    } finally {
      await fx.cleanup();
    }
  });

  it("asks of the firewall, which no report confirmed, what it asks of any experimental write: that the identification found its endpoints", async () => {
    const { "/api/system/HostInfo": hosts } = H165_ENDPOINTS;
    // No switch endpoint answered the probe: the firewall stays closed, alone and with UPnP
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", firmware: "4.4.0.1(H1600SP1C983)", endpoints: { ...ENDPOINTS, "/api/system/HostInfo": hosts ?? "[]" }, writes: {} });
    const fx = fixture(cpe);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const { device } = fx.core.scheduler;
      assert.deepEqual([device.writeState("securitySwitches"), device.writeState("securitySwitches", ["upnp", "dmz"])], ["unsupported", "verified"]);
      const sent = cpe.stats.requests.length;
      for (const [name, command] of SWITCHES.filter(([switches]) => switches.includes("firewall"))) await assert.rejects(fx.core.controls.setSecuritySwitches(command), DeviceReadOnlyError, name);
      assert.equal(cpe.stats.requests.length, sent, "nothing was sent");
    } finally {
      await fx.cleanup();
    }
  });

  it("drops the rest of a change with the firewall in it once its owner turns the write off", async () => {
    let off = () => {};
    const { cpe, fx } = await h165({}, (f) => async (input, init) => {
      const res = await f(input, init);
      if (init?.method === "POST" && String(input).endsWith("/api/security/upnp")) off();
      return res;
    });
    try {
      off = () => fx.core.scheduler.device.setDisabledWrites([{ model: "H165-383", feature: "securitySwitches" }]);
      await assert.rejects(fx.core.controls.setSecuritySwitches({ upnpEnabled: false, firewall: { wanPortPingSwitch: true } }));
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/security/upnp"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("unlocks the LTE bands through net-mode first, the request verified on it, even when lock-freq then refuses", async () => {
    const { cpe, fx } = await h165({ modelWrite: (path) => (path === "/api/wlan/multi-macfilter-settings" ? true : path === "/api/net/lock-freq" ? "-1" : undefined) });
    try {
      await fx.core.controls.lockBands({ lteBands: [1] });
      await assert.rejects(fx.core.controls.unlockAllLocks());
      assert.equal(cpe.stats.writes.find((w) => w.path === "/api/net/net-mode" && w.body.includes("<LTEBand>7fffffffffffffff</LTEBand>"))?.path, "/api/net/net-mode", "the LTE bands were unlocked");
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the 5G bands a lock of the LTE bands alone left as they were in the state after its rollback", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      await fx.core.controls.lockBands({ lteBands: [1] });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "200000000800800c5" });
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.nrBands, cpe.settings.lockFreq.nr], ["band_lock", [78], { mode: 3, entries: [{ band: 78 }] }]);
    } finally {
      await fx.cleanup();
    }
  });

  for (const model of ["H165-383", UNCONFIRMED, "H155-381"]) {
    it(`rechecks the cell against the final lock-freq read on ${model}, even after an earlier busy read`, async () => {
      for (const busy of [false, true]) {
        let read = 0, armed = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, firmware: "4.0", endpoints: H165_ENDPOINTS, writes: { shared: {} } });
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (armed && init?.method !== "POST" && url.endsWith("/api/net/lock-freq")) {
            if (++read === 1 && busy) return new Response("<error><code>100004</code></error>");
            if (read === 2) cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] };
          }
          return await cpe.fetchImpl(input, init);
        } });
        try {
          await fx.core.monitor.identifyDevice();
          const lock = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          cpe.setConnectionStatus("902");
          const sent = posts(cpe);
          armed = true;
          assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true),
            { applied: false, skipped: "lock_changed" });
          assert.equal(read, 2);
          assert.deepEqual(posts(cpe), sent);
          assert.equal(cpe.settings.lockFreq.nr?.entries[0]?.pci, 211);
        } finally { await fx.cleanup(); }
      }
    });

    it(`does not widen a refused ${model} cell rollback into a request to clear both radios`, async () => {
      let refuse = false;
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, firmware: "4.0", endpoints: H165_ENDPOINTS,
        writes: { shared: {}, modelWrite: p => (refuse && p === "/api/net/lock-freq" ? "100004" : undefined) } });
      const fx = fixture(cpe);
      try {
        await fx.core.monitor.identifyDevice();
        const lock = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
        cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 7 }] };
        cpe.setConnectionStatus("902");
        const sent = posts(cpe).length;
        refuse = true;
        await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true), /100004/);
        refuse = false;
        // The same release once in each written form of all_bands (the kept 4G band lock is what differs), on the H165-383 once,
        // each keeping that lock
        const tried = posts(cpe).slice(sent);
        assert.equal(tried.length, model === "H165-383" ? 1 : 2);
        for (const body of tried) assert.match(body, /<lte_info><lock_mode>3<\/lock_mode><freq_infos><freq_info><band>7<\/band><\/freq_info><\/freq_infos>/);
        assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 7 }] });
        assert.equal(cpe.settings.lockFreq.nr?.mode, 2);
        assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.endpoints, ["/api/net/lock-freq"]);
      } finally { await fx.cleanup(); }
    });
  }

  it("records a completed LTE write when the final read reports that the NR lock changed during rollback", async () => {
    for (const saved of [true, false]) {
      let armed = false;
      const { cpe, fx } = await h165({}, fetch => async (input, init) => {
        const response = await fetch(input, init);
        if (armed && init?.method === "POST" && String(input).endsWith("/api/net/net-mode")) {
          cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
        }
        return response;
      });
      try {
        const lock = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
        cpe.setConnectionStatus("902");
        const sent = posts(cpe).length;
        armed = true;
        const restore = saved ? { lteMask: "4", nrMask: "all" as const } : undefined;
        await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, restore, "band", () => true, true), /lock changed/i);
        assert.deepEqual(cpe.stats.writes.slice(sent).map(w => w.path), ["/api/net/net-mode"]);
        assert.deepEqual(cpe.settings.lockFreq.nr?.entries, [{ band: 41 }]);
        assert.deepEqual(fx.core.controls.getPersistedLockState().lteBands, saved ? [3] : "all");
        assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.endpoints, ["/api/net/net-mode"]);
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.outcome, "failed");
      } finally { await fx.cleanup(); }
    }
  });

  it("checks the LTE mask and preserved NR bands before removing a mixed band and cell lock", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      const lock = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "band", () => true, true);
      for (const [lte, nr] of [["4", 41], ["40", 78]] as const) {
        cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: nr }] };
        cpe.settings.netMode.LTEBand = lte;
        assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
        assert.deepEqual(posts(cpe), sent);
      }
      cpe.settings.netMode.LTEBand = "4";
      assert.ok((await undo()).applied);
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], [0, 0]);
    } finally { await fx.cleanup(); }
  });

  it("does not mistake an edited LTE mask for all when the router advertised no LTE bands", async () => {
    const { cpe, fx } = await h165({}, fetch => async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/net/net-mode-list")) return new Response("<response><LTEBandList/></response>");
      return await fetch(input, init);
    });
    try {
      assert.equal(fx.core.scheduler.device.experimentalLteBands, null);
      cpe.settings.netMode.LTEBand = "7fffffffffffffff";
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "7fffffffffffffff", nrMask: "all" }, "band", () => true, true);
      cpe.settings.netMode.LTEBand = "40";
      assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), sent);
      cpe.settings.netMode.LTEBand = "7fffffffffffffff";
      assert.ok((await undo()).applied);
    } finally { await fx.cleanup(); }
  });

  it("recognizes the NR cell it set just before an LTE cell in the same watch", async () => {
    const { cpe, fx } = await h165();
    const { scheduler, monitor, controls } = fx.core;
    const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0 });
    controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
    try {
      await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      const undo = () => controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true);
      cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] };
      assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), sent);
      cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 142 }] };
      assert.ok((await undo()).applied);
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], [0, 0]);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  it("keeps a new channel or cell on the opposite RAT during cell rollback", async () => {
    for (const rat of ["LTE", "NR"] as const) {
      const { cpe, fx } = await h165();
      try {
        const lock = await fx.core.controls.lockCell(rat === "LTE"
          ? { rat, band: 1, arfcn: 300, pci: 211 }
          : { rat, band: 78, arfcn: 650000, pci: 142 });
        cpe.setConnectionStatus("902");
        if (rat === "LTE") cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 142 }] };
        else cpe.settings.lockFreq.lte = { mode: 1, entries: [{ band: 1, freq: 300 }] };
        const sent = posts(cpe);
        assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true),
          { applied: false, skipped: "lock_changed" });
        assert.deepEqual(posts(cpe), sent);
      } finally { await fx.cleanup(); }
    }
  });

  it("keeps a cell lock in the state when the rollback of a later LTE band lock writes only the LTE bands back", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      await fx.core.controls.lockBands({ lteBands: [3] });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "200000000800800c5" });
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.cellLock?.pci, cpe.settings.lockFreq.lte.mode], ["cell_lock", 211, 2]);
    } finally {
      await fx.cleanup();
    }
  });

  it("retains a partial unlock without a saved mask after the NR request failed", async () => {
    let fail = false;
    const { cpe, fx } = await h165({ modelWrite: p => fail && p === "/api/net/lock-freq" ? "100006" : undefined });
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      cpe.setConnectionStatus("902");
      const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "band", () => true, true);
      fail = true;
      await assert.rejects(undo(), /100006/);
      const left = fx.core.controls.getPersistedLockState();
      assert.deepEqual([left.updatedAtIso, left.lteBands, left.nrBands], [lock.updatedAtIso, "all", [78]]);
      fail = false;
      assert.ok((await undo()).applied);
      assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
    } finally { await fx.cleanup(); }
  });

  for (const edit of ["lte", "nr", "none"] as const) {
    it(`honors manual ${edit} changes between a band and a cell request with net-mode`, async () => {
      await checkMixedRecovery(await h165(), "net-mode", edit);
    });
  }

  for (const scenario of ["missing", "conflicting", "other"] as const) {
    it(`honors contradictory cell masks on h165 with ${scenario} entries`, async () => {
      await checkCellMask(await h165(), scenario);
    });
  }

  it("honors a new LTE mask between locks on h165", async () => {
    const { cpe, fx } = await h165();
    const { scheduler, controls, monitor } = fx.core;
    let clock = Date.now();
    const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
    controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
    try {
      await controls.lockBands({ lteBands: [3] });
      cpe.settings.netMode.LTEBand = "1";
      const lock = await controls.lockBands({ nrBands: [78] });
      cpe.setConnectionStatus("902");
      const snap = await monitor.refreshTelemetry();
      assert.ok(snap);
      clock = Date.parse(lock.updatedAtIso) + 180_000;
      await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
      assert.equal(cpe.settings.netMode.LTEBand, "1");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const edit of ["band", "cell", "lteCell", "removed", "unchanged", "dual"] as const) {
    it(`starts a separate net-mode rollback only when the earlier lock-freq setting changed (${edit})`, async () => {
      const { cpe, fx } = await h165();
      const { scheduler, controls, monitor } = fx.core;
      let clock = Date.now();
      const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        cpe.settings.netMode.LTEBand = "5";
        const freq = cpe.settings.lockFreq;
        if (edit === "cell" || edit === "dual") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
        else if (edit !== "lteCell") await controls.lockBands({ nrBands: [78] });
        if (edit === "lteCell" || edit === "dual") await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
        if (edit === "band") freq.nr = { mode: 3, entries: [{ band: 41 }] };
        if (edit === "removed") freq.nr = { mode: 0, entries: [] };
        if (edit === "cell") freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] };
        if (edit === "lteCell") freq.lte = { mode: 1, entries: [{ band: 3, freq: 1850 }] };
        const before = structuredClone(freq);
        const lock = await controls.lockBands({ lteBands: [3] });
        const watch = scheduler.stateStore.getState().selfHealLockWatch;
        const writes = cpe.stats.writes.length;
        cpe.setConnectionStatus("902");
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(cpe.settings.netMode.LTEBand, edit === "dual" ? "7fffffffffffffff" : "5");
        assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
        if (edit === "unchanged" || edit === "dual") {
          assert.equal(freq.nr?.mode, 0);
          assert.equal(freq.lte.mode, 0);
          return;
        }
        assert.equal(watch?.restoreLteMask, "5");
        assert.equal(watch?.restoreNrMask, undefined);
        // Any manually replaced cell is comparison-only. Neither radio is ours to release.
        assert.deepEqual(watch?.guardedCells, lock.cellLock ? { retained: lock.cellLock } : undefined);
        assert.deepEqual(cpe.stats.writes.slice(writes).map(w => w.path), ["/api/net/net-mode"]);
        assert.deepEqual(freq, before);
        const state = controls.getPersistedLockState();
        for (const recorded of [lock, state]) {
          assert.deepEqual(recorded.nrBands, edit === "cell" ? [78] : edit === "band" ? [41] : []);
          if (edit === "cell") assert.equal(recorded.cellLock?.pci, 211);
          else if (edit === "lteCell") assert.deepEqual(recorded.cellLock, { rat: "LTE", band: 3, arfcn: 1850, pci: null });
          else assert.equal(recorded.cellLock, null);
        }
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("never adds an LTE restriction to an unreadable prior NR lock and still allows freeing LTE", async () => {
    let unavailable = false;
    const { cpe, fx } = await h165({}, fetch => async (input, init) => {
      if (unavailable && new URL(input instanceof Request ? input.url : input).pathname === "/api/net/lock-freq") {
        return new Response("<error><code>100004</code></error>");
      }
      return fetch(input, init);
    });
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      unavailable = true;
      const writes = posts(cpe);
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [3] }), /lock-freq/i);
      assert.deepEqual(posts(cpe), writes);
      await fx.core.controls.lockBands({ lteBands: "all" });
      assert.equal(cpe.settings.netMode.LTEBand, "7fffffffffffffff");
    } finally { await fx.cleanup(); }
  });

  it("keeps a replacement NR lock safe if the LTE setting needed to restore only LTE is absent", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
      delete cpe.settings.netMode.LTEBand;
      const writes = posts(cpe);
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [3] }), /mask/i);
      assert.deepEqual(posts(cpe), writes);
    } finally { await fx.cleanup(); }
  });

  it("uses the current LTE mask even for the first NR-only command", async () => {
    const { cpe, fx } = await h165();
    try {
      cpe.settings.netMode.LTEBand = "4";
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([lock.mode, lock.lteBands], ["band_lock", [3]]);
      cpe.setConnectionStatus("902");
      const result = await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "4", nrMask: "all" }, "band", () => true, true);
      assert.ok(result.applied);
      assert.deepEqual([result.lockState?.lteBands, result.lockState?.nrBands, cpe.settings.netMode.LTEBand], [[3], [], "4"]);
    } finally { await fx.cleanup(); }
  });

  it("keeps a confirmed LTE restore under observation when NR fails, and only finishes the remaining part", async () => {
    let fail = false;
    const { cpe, fx } = await h165({ modelWrite: p => fail && p === "/api/net/lock-freq" ? "100006" : undefined });
    try {
      cpe.settings.netMode.LTEBand = "4";
      const lock = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      cpe.setConnectionStatus("902");
      const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "4", nrMask: "all" }, "band", () => true, true);
      fail = true;
      await assert.rejects(undo(), /100006/);
      const left = fx.core.controls.getPersistedLockState();
      assert.deepEqual([left.updatedAtIso, left.lteBands, left.nrBands], [lock.updatedAtIso, [3], [78]]);
      const sent = posts(cpe);
      fail = false;
      cpe.settings.netMode.LTEBand = "40";
      assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), sent);
      cpe.settings.netMode.LTEBand = "4";
      const result = await undo();
      assert.ok(result.applied);
      assert.deepEqual([result.lockState?.lteBands, result.lockState?.nrBands], [[3], []]);
      assert.deepEqual(posts(cpe).slice(sent.length).map(p => p.split(" ")[0]), ["/api/net/lock-freq"]);
    } finally { await fx.cleanup(); }
  });

  it("records the LTE bands net-mode holds, by the bands it advertises, when a 5G band lock follows a cell lock", async () => {
    const { fx } = await h165();
    try {
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      await fx.core.monitor.refreshTelemetry();
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      // net-mode holds every band the router advertises (B66 among them): no LTE lock
      assert.deepEqual([lock.mode, lock.lteBands, lock.nrBands], ["band_lock", "all", [78]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("hands every lock to the 3-minute watch, and rolls back the bands from before or takes off what it set", async () => {
    const { cpe, fx } = await h165();
    const watched: Array<{ mode: string; saved: unknown }> = [];
    fx.core.controls.onExperimentalLock = ({ lock, saved }) => watched.push({ mode: lock.mode, saved });
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      await fx.core.controls.lockBands({ lteBands: [1], nrBands: "all" });
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      assert.deepEqual(watched, [
        // Only 5G bands changed: the LTE mask read in the lock's own session, and every 5G band (none locked before)
        { mode: "band_lock", saved: { lteMask: "200000000800800c5", nrMask: "all" } },
        // The 5G bands from before were a band lock: written back as such
        { mode: "band_lock", saved: { lteMask: "200000000800800c5", nrMask: "20000000000000000000" } },
        { mode: "cell_lock", saved: null },
      ]);

      // Still no connection three minutes on. No saved setting: every lock it may have set comes off
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso);
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], [0, 0]);
      assert.equal(cpe.stats.writes.at(-1)?.path, "/api/net/lock-freq", "a cell lock leaves the LTE bands alone");
      // A saved setting: the LTE mask and the 5G bands from before
      await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "200000000800800c5", nrMask: "20000000000000000000" });
      assert.deepEqual([cpe.settings.netMode.LTEBand, cpe.settings.lockFreq.nr], ["200000000800800c5", { mode: 3, entries: [{ band: 78 }] }]);
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "200000000800800c5", nrMask: "all" });
      assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 0, entries: [] });
      assert.ok(fx.core.scheduler.genericWrites.every((r) => r.outcome === "applied" && r.readback === "match"), JSON.stringify(record(fx)));
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a band lock from before a cell lock in the state when the rollback takes the cell lock off", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ lteBands: [1, 3] });
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso);
      // Only lock-freq was written: the LTE bands are still locked on the router, and the state says so
      assert.equal(cpe.stats.writes.at(-1)?.path, "/api/net/lock-freq");
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.lteBands, state.nrBands, state.cellLock], ["band_lock", [1, 3], [], null]);
    } finally {
      await fx.cleanup();
    }
  });

  it("falls back to what it last saw when the LTE mask cannot be read: the poll's for a 5G-only lock, every band after a rollback", async () => {
    let busy = false;
    const busyNetMode = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (busy && (init?.method ?? "GET") === "GET" && url.endsWith("/api/net/net-mode")) {
        return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      }
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, busyNetMode);
    const watched: Array<{ mode: string; saved: unknown }> = [];
    fx.core.controls.onExperimentalLock = ({ lock, saved }) => watched.push({ mode: lock.mode, saved });
    try {
      // The poll saw the LTE mask; the lock's own read of it is refused (busy)
      await fx.core.monitor.refreshTelemetry();
      const polled = fx.core.monitor.getCachedTelemetry()?.bandConfig.lteBandHex;
      assert.ok(polled, "the poll read the LTE mask");
      busy = true;
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(watched, [{ mode: "band_lock", saved: { lteMask: polled, nrMask: "all" } }]);
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/net/lock-freq"], "the read changes nothing it writes");

      // A cell lock rolled back while the LTE mask cannot be read: the state cannot say which LTE bands stay, so every one
      busy = false;
      await fx.core.controls.lockBands({ lteBands: [1, 3] });
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      busy = true;
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso);
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.lteBands, state.cellLock], ["unlocked", "all", null]);
      assert.equal(cpe.stats.writes.at(-1)?.path, "/api/net/lock-freq");
    } finally {
      await fx.cleanup();
    }
  });

  it("compares the LTE mask written alongside an existing NR cell lock before restoring it", async () => {
    const { cpe, fx } = await h165();
    try {
      cpe.settings.netMode.LTEBand = "40";
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      assert.equal(lock.mode, "cell_lock");
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      cpe.settings.netMode.LTEBand = "4";
      const outcome = await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "40" }, "band", () => true, true);
      assert.deepEqual(outcome, { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), sent);
      cpe.settings.netMode.LTEBand = "1";
      const restored = await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "40" }, "band", () => true, true);
      assert.ok(restored.applied);
      assert.equal(cpe.settings.netMode.LTEBand, "40");
      assert.equal(restored.lockState?.cellLock?.pci, 142);
    } finally { await fx.cleanup(); }
  });

  it("leaves a replacement LTE mask alone even when it appeared only in the rollback session", async () => {
    const { cpe, fx } = await h165();
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      cpe.settings.netMode.LTEBand = "40";
      for (const saved of [undefined, { lteMask: "4" }]) {
        const outcome = await fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true);
        assert.deepEqual(outcome, { applied: false, skipped: "lock_changed" });
        assert.deepEqual(posts(cpe), sent);
      }
    } finally { await fx.cleanup(); }
  });

  it("does not partially undo a replacement NR band or remove a replacement cell", async () => {
    const { cpe, fx } = await h165();
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
      assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "4", nrMask: "all" }, "band", () => true, true),
        { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), sent, "not even the LTE half");
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 1, freq: 300, pci: 212 }] };
      const withCell = posts(cpe);
      assert.deepEqual(await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell", () => true, true),
        { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), withCell);
    } finally { await fx.cleanup(); }
  });

  for (const change of ["model", "modem", "missing"] as const) {
    it(`verifies the HiLink identity in the final rollback session (${change})`, async () => {
      const replacement = createCpeFamily({ login: "sha256", tokenFlow: "token", model: change === "model" ? MODEL : "H165-383",
        firmware: "4.4.0.1", endpoints: H165_ENDPOINTS, writes: { shared: {} } });
      let swapped = false, checks = 0;
      const { cpe, fx } = await h165({}, original => async (input, init) => {
        if (!swapped) return original(input, init);
        if (String(input).endsWith("/api/device/information")) {
          checks++;
          if (change !== "model") {
            const imei = change === "modem" ? "86".padEnd(15, "1") : "";
            return new Response(`<response><DeviceName>H165-383</DeviceName><Imei>${imei}</Imei></response>`);
          }
        }
        return replacement.fetchImpl(input, init);
      });
      const { controls, monitor, scheduler } = fx.core;
      let clock = Date.now(), probes = 0;
      const heal = new WanSelfHeal({ controls, monitor, scheduler, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined, lockProbeFetch: async () => {
          if (++probes === 7) swapped = true;
          throw new Error("offline");
        } });
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        cpe.settings.netMode.LTEBand = "5";
        await monitor.refreshTelemetry();
        const lock = await controls.lockBands({ lteBands: [3] });
        cpe.setConnectionStatus("902");
        replacement.settings.netMode.LTEBand = "4";
        replacement.setConnectionStatus("902");
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        const offline = async (seconds: number[]) => {
          for (const sec of seconds) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
        };
        const observed = scheduler.nicknameScope;
        assert.ok(observed);
        await offline([120, 150, 180]);
        assert.notEqual(scheduler.nicknameScope, observed, "the rollback preflight must retire the old device binding");
        if (change === "missing") assert.equal(scheduler.nicknameScope, null);
        assert.equal(probes, 9);
        assert.equal(replacement.settings.netMode.LTEBand, "4");
        assert.deepEqual(replacement.stats.writes, []);
        assert.equal(checks, 1);
        assert.ok(!fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
        assert.equal(heal.lockDeadlineMs === null, change !== "missing");
        if (change === "missing") {
          swapped = false;
          await offline([210, 240]);
          assert.equal(cpe.settings.netMode.LTEBand, "4");
          await offline([270]);
          assert.equal(cpe.settings.netMode.LTEBand, "5");
          assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
        }
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("reports a refused band rollback without a saved mask instead of claiming the lock came off", async () => {
    let omit = false;
    const { cpe, fx } = await h165({}, fetchImpl => async (input, init) => {
      if (omit && init?.method !== "POST" && String(input).endsWith("/api/net/net-mode")) {
        omit = false;
        return new Response("<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand></response>");
      }
      return fetchImpl(input, init);
    });
    let clock = Date.now(), probes = 0;
    const { controls, monitor, scheduler } = fx.core;
    const heal = new WanSelfHeal({ controls, monitor, scheduler, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
      now: () => clock, log: () => undefined, lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
    controls.onExperimentalLock = change => { assert.equal(change.saved, null); heal.guardExperimentalLock(change); };
    try {
      omit = true;
      const lock = await controls.lockBands({ lteBands: [3] });
      assert.equal(cpe.settings.netMode.LTEBand, "4");
      scheduler.device.setDisabledWrites([{ model: "H165-383", feature: "bandLock" }]);
      cpe.setConnectionStatus("902");
      const snap = await monitor.refreshTelemetry();
      assert.ok(snap);
      const requests = cpe.stats.requests.length;
      for (const sec of [120, 150, 180]) {
        clock = Date.parse(lock.updatedAtIso) + sec * 1000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      }
      assert.equal(probes, 9);
      assert.ok(!fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
      assert.ok(fx.alerts.some(a => a.code === "SELF_HEAL_READ_ONLY"));
      assert.ok(!fx.applied.some(a => a.action === "auto_unlock_rf_locks"));
      assert.equal(cpe.stats.requests.length, requests);
      assert.equal(controls.getPersistedLockState().mode, "band_lock");
      assert.equal(cpe.settings.netMode.LTEBand, "4");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  it("never borrows the cell switch to restore a saved band mask after band writes were disabled", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const saved = { lteMask: cpe.settings.netMode.LTEBand ?? "" };
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      const band = cpe.settings.netMode.LTEBand;
      cpe.setConnectionStatus("902");
      const requests = cpe.stats.requests.length;
      fx.core.scheduler.device.setDisabledWrites([{ model: "H165-383", feature: "bandLock" }]);
      assert.equal(fx.core.scheduler.device.writeState("cellLock"), "verified");
      await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true), DeviceWriteDisabledError);
      assert.equal(cpe.stats.requests.length, requests);
      assert.equal(cpe.settings.netMode.LTEBand, band);
      assert.equal(fx.audits.at(-1)?.outcome, "refused");
      await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "band"), DeviceWriteDisabledError);
      assert.equal(cpe.stats.requests.length, requests);
      // A manual unlock still clears the cell side and reports the band that remains.
      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual(unlocked.lteBands, [1]);
      assert.equal(cpe.settings.netMode.LTEBand, band);
    } finally { await fx.cleanup(); }
  });

  it("honours a band opt-out even while the rollback is waiting for its last HiLink read", async () => {
    let beforePost: (() => void) | undefined;
    const { cpe, fx } = await h165({}, (fetchImpl) => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/net/net-mode") && init?.method !== "POST") beforePost?.();
      return await fetchImpl(input, init);
    });
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      beforePost = () => fx.core.scheduler.device.setDisabledWrites([{ model: "H165-383", feature: "bandLock" }]);
      const outcome = await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "4" }, "band", () => true, true);
      assert.deepEqual(outcome, { applied: false, skipped: "check_expired" });
      assert.deepEqual(posts(cpe), sent);
    } finally { await fx.cleanup(); }
  });

  it("rolls a 5G band lock after a 5G cell lock back to the LTE bands it found, not to every band", async () => {
    const { cpe, fx } = await h165();
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = ({ saved }) => watched.push(saved);
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const b3 = cpe.settings.netMode.LTEBand ?? "";
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      // The 5G cell lock has no band setting to write back: 5G goes back to every band, the LTE bands stay
      assert.deepEqual(watched.at(-1), { lteMask: b3, nrMask: "all" });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: b3, nrMask: "all" }, "band");
      assert.deepEqual([cpe.settings.netMode.LTEBand, cpe.settings.lockFreq.nr?.mode], [b3, 0]);
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.lteBands, state.nrBands], ["band_lock", [3], []]);
    } finally {
      await fx.cleanup();
    }
  });

  it("rolls a 5G band lock after a 4G cell lock back to the LTE bands it found: the 4G cell lock was gone already", async () => {
    const { cpe, fx } = await h165();
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = ({ saved }) => watched.push(saved);
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const b3 = cpe.settings.netMode.LTEBand ?? "";
      await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the 5G band lock's request took the 4G cell lock off");
      assert.deepEqual(watched.at(-1), { lteMask: b3, nrMask: "all" });
    } finally {
      await fx.cleanup();
    }
  });

  it("does not take a band number outside 1 to 255 from lock-freq: a cell lock's rollback still takes it off", async () => {
    const { cpe, fx } = await h165();
    try {
      cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 0 }] };
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      assert.deepEqual(cell.nrBands, [], "band 0 is no band");
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell");
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the cell lock is off");
    } finally {
      await fx.cleanup();
    }
  });

  for (const rollback of [0, 180_000]) {
    it(`does not arm a new ${rollback} ms rollback or a host check when freeing just LTE`, async () => {
      const { cpe, fx } = await h165();
      const { scheduler, monitor, controls } = fx.core;
      let clock = Date.now(), probes = 0;
      const make = (delay: number) => new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: delay,
        reconnectAfterMs: 0, now: () => clock, log: () => undefined,
        lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
      let heal = make(rollback);
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        heal.start();
        const original = await controls.lockBands({ lteBands: [1], nrBands: [78] });
        for (const sec of [1, 61, 121]) {
          clock = Date.parse(original.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock, device: { ...snap.device, connectionStatus: "901" } });
        }
        assert.equal(heal.lockDeadlineMs, null);
        const wider = await controls.lockBands({ lteBands: "all" });
        assert.deepEqual(wider.nrBands, [78]);
        assert.equal(heal.lockDeadlineMs, null);
        assert.deepEqual(scheduler.stateStore.getState().selfHealLockWatch, { lockUpdatedAtIso: wider.updatedAtIso, settled: true });
        const sent = posts(cpe);
        cpe.setConnectionStatus("902");
        await heal.stop();
        clock = Date.parse(wider.updatedAtIso) + 60_000;
        heal = make(180_000);
        heal.start();
        assert.equal(heal.lockDeadlineMs, null);
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(wider.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock, device: { ...snap.device, connectionStatus: "902" } });
        }
        assert.equal(probes, 0);
        assert.deepEqual(posts(cpe), sent);
        assert.deepEqual(controls.getPersistedLockState().nrBands, [78]);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("marks a request that only takes a lock off, so it opens no watch of its own", async () => {
    const { fx } = await h165();
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = ({ widensOnly }) => watched.push(widensOnly === true);
    try {
      await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      const state = await fx.core.controls.lockBands({ lteBands: "all" });
      assert.deepEqual([state.mode, state.lteBands, state.nrBands], ["band_lock", "all", [78]]);
      await fx.core.controls.lockBands({ lteBands: "all", nrBands: [78] });
      // Repeating the same 5G list added no restriction. Changing the
      // 4G selection in the same command still needs a new watch.
      await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      assert.deepEqual(watched, [false, true, true, false]);
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses a two-radio lock when the net-mode response cannot supply the recovery mask", async () => {
    let reads = 0;
    const { cpe, fx } = await h165({ errors: { "/api/net/lock-freq": "100005" } }, fetchImpl => async (input, init) => {
      // The first GET checks 4G-only mode. The GET immediately before the write loses the mask.
      if (init?.method !== "POST" && String(input).endsWith("/api/net/net-mode") && ++reads === 2) {
        return new Response("<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand></response>");
      }
      return fetchImpl(input, init);
    });
    try {
      reads = 0;
      const before = cpe.settings.netMode.LTEBand;
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] }));
      assert.ok(reads >= 2);
      assert.deepEqual(cpe.stats.writes, []);
      assert.equal(cpe.settings.netMode.LTEBand, before);
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
    } finally { await fx.cleanup(); }
  });

  /** The written forms a refused lock on lock-freq goes out in: the confirmed one alone on the H165-383, both on a model nobody confirmed one on. */
  const FORMS = [["H165-383", ["decimal"]], [UNCONFIRMED, ["decimal", "mask"]]] as const;

  for (const [model, forms] of FORMS) it(`puts the LTE bands back at once when the router refuses the 5G part of a lock of both, and is watched for none (${model})`, async () => {
    const { cpe, fx } = await h165({ errors: { "/api/net/lock-freq": "100005" } }, undefined, model);
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = (change) => watched.push(change);
    try {
      const before = { ...cpe.settings.netMode };
      const lockBefore = fx.core.controls.getPersistedLockState();
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] }), /100005/);
      // The LTE bands, the refused 5G part once in each written form of all_bands, then the LTE mask from before
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/net/net-mode", ...forms.map(() => "/api/net/lock-freq"), "/api/net/net-mode"]);
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((a) => `${a.form}:${a.result}:${a.code}`), forms.map((form) => `${form}:refused:100005`));
      assert.equal(BigInt(`0x${cpe.settings.netMode.LTEBand}`), BigInt(`0x${before.LTEBand}`), "the router keeps the LTE bands it had");
      assert.deepEqual(fx.core.controls.getPersistedLockState(), lockBefore, "no lock recorded");
      assert.deepEqual(watched, [], "nothing for the rollback to watch");
      assert.deepEqual(record(fx), [["lock_band", "bandLock", "/api/net/net-mode /api/net/lock-freq /api/net/net-mode", "failed", "none"]]);
    } finally {
      await fx.cleanup();
    }
  });

  for (const [model, forms] of FORMS) it(`keeps the 5G refusal as the error when putting the LTE bands back is refused too, and sends nothing more (${model})`, async () => {
    let netModeWrites = 0;
    const { cpe, fx } = await h165({
      errors: { "/api/net/lock-freq": "100005" },
      // The LTE write goes through; the one putting the bands back is refused
      modelWrite: (path) => (path === "/api/net/net-mode" && ++netModeWrites === 2 ? "100006" : undefined),
    }, undefined, model);
    const { scheduler, monitor, controls } = fx.core;
    const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0 });
    controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
    const original = cpe.settings.netMode.LTEBand!.toLowerCase();
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] }), /100005/);
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/net/net-mode", ...forms.map(() => "/api/net/lock-freq"), "/api/net/net-mode"], "the 5G part once in each written form, the rest once");
      assert.deepEqual(record(fx), [["lock_band", "bandLock", "/api/net/net-mode /api/net/lock-freq /api/net/net-mode", "failed", "none"]]);
      const lock = controls.getPersistedLockState();
      assert.deepEqual(lock.lteBands, [1, 3]);
      const watch = scheduler.stateStore.getState().selfHealLockWatch;
      assert.equal(watch?.restoreLteMask, original);
      assert.equal(watch?.guard, true);
      assert.equal(watch?.lockUpdatedAtIso, lock.updatedAtIso);
      assert.equal(watch?.restoreNrMask, undefined);
      cpe.setConnectionStatus("902");
      assert.ok((await controls.rollBackLocks(lock.updatedAtIso, { lteMask: original }, "band", () => true, true)).applied);
      assert.equal(cpe.settings.netMode.LTEBand!.toLowerCase(), original);
      assert.equal(netModeWrites, 3);
    } finally {
      await heal.stop();
      await fx.cleanup();
    }
  });

  for (const [model, forms] of FORMS) it(`leaves an unrelated LTE edit alone when the NR part of a paired lock fails (${model})`, async () => {
    let move = false;
    const { cpe, fx } = await h165({ errors: { "/api/net/lock-freq": "100005" } }, f => async (input, init) => {
      const response = await f(input, init);
      if (move && init?.method === "POST" && String(input).endsWith("/api/net/lock-freq")) cpe.settings.netMode.LTEBand = "40";
      return response;
    }, model);
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = change => watched.push(change);
    try {
      move = true;
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] }), /100005/);
      assert.equal(cpe.settings.netMode.LTEBand, "40");
      assert.deepEqual(watched, []);
      assert.deepEqual(cpe.stats.writes.map(w => w.path), ["/api/net/net-mode", ...forms.map(() => "/api/net/lock-freq")]);
    } finally { await fx.cleanup(); }
  });

  it("writes nothing when lock-freq cannot be read before a lock of both", async () => {
    let busy = false;
    const busyLockFreq = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (busy && (init?.method ?? "GET") === "GET" && url.endsWith("/api/net/lock-freq")) {
        return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      }
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, busyLockFreq);
    try {
      busy = true;
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] }), /100004/);
      assert.deepEqual(cpe.stats.writes, [], "the LTE bands were not written either");
    } finally {
      await fx.cleanup();
    }
  });

  it("takes a 4G cell lock off a router whose lock-freq has no 5G part, naming only the 4G part", async () => {
    const { cpe, fx } = await h165({ shared: { lockFreq: "lte" } });
    try {
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      assert.equal(cpe.settings.lockFreq.lte.mode, 2);
      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([unlocked.mode, cpe.settings.lockFreq.lte.mode], ["unlocked", 0]);
      assert.doesNotMatch(cpe.stats.writes.at(-1)?.body ?? "", /nr_info/);
      // And the cell lock's rollback the same way
      const again = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(again.updatedAtIso, undefined, "cell");
      assert.equal(cpe.settings.lockFreq.lte.mode, 0);
      assert.ok(cell.updatedAtIso);
      assert.ok(fx.core.scheduler.genericWrites.every((r) => r.outcome === "applied"), JSON.stringify(fx.core.scheduler.genericWrites.map((r) => [r.action, r.outcome, r.code])));
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a 5G band lock that a 4G cell lock leaves alone, in the state and through the cell lock's rollback", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 3, entries: [{ band: 78 }] }, "the router keeps the 5G band lock");
      assert.deepEqual([cell.mode, cell.nrBands, cell.cellLock?.rat], ["cell_lock", [78], "LTE"]);
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell");
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr], [0, { mode: 3, entries: [{ band: 78 }] }]);
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.lteBands, state.nrBands, state.cellLock], ["band_lock", [3], [78], null]);
    } finally {
      await fx.cleanup();
    }
  });

  it("still takes a cell lock off in its rollback when lock-freq cannot be read first", async () => {
    let busy = false;
    const busyRead = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (busy && (init?.method ?? "GET") === "GET" && url.endsWith("/api/net/lock-freq")) {
        busy = false;
        return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      }
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, busyRead);
    try {
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      busy = true;
      await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell");
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the cell lock is off");
    } finally {
      await fx.cleanup();
    }
  });

  for (const [model, form, allBands] of [
    ["H165-383", "as the list the router reads it back in", "78"],
    [UNCONFIRMED, "as the list it leads with", "78"],
    [MASK_FIRST, "in its own hexadecimal form, whatever form the router reads it back in", "20000000000000000000"],
  ] as const) it(`writes a kept 5G band lock back ${form} (${model})`, async () => {
    const { cpe, fx } = await h165({}, undefined, model);
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell");
      const body = cpe.stats.writes.at(-1)?.body ?? "";
      assert.match(body, new RegExp(`<nr_info><lock_mode>3</lock_mode>.*<all_bands>${allBands}</all_bands></nr_info>`));
    } finally {
      await fx.cleanup();
    }
  });

  it("calls an internal or external antenna unknown when the router does not say which antenna each port uses", async () => {
    const noPorts = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/device/antenna_type")) return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100002</code><message></message></error>');
      return await f(input, init);
    };
    const { fx } = await h165({}, noPorts);
    try {
      await fx.core.controls.setAntennaMode("internal");
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
      await fx.core.controls.setAntennaMode("auto");
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match", "auto needs no port report");
    } finally {
      await fx.cleanup();
    }
  });

  it("reads the network mode in its own session before a 5G band lock: before any poll, 4G only refuses it", async () => {
    const { cpe, fx } = await h165({}, (f) => f);
    try {
      cpe.settings.netMode.NetworkMode = "03";
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] }), /4G-only/);
      assert.deepEqual(cpe.stats.writes, [], "nothing written");
    } finally {
      await fx.cleanup();
    }
  });

  it("waits for a current lock before automatic recovery and names only the identified side on a manual unlock", async () => {
    let busy = false;
    const busyRead = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (busy && (init?.method ?? "GET") === "GET" && url.endsWith("/api/net/lock-freq")) {
        return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      }
      return await f(input, init);
    };
    const { cpe, fx } = await h165({ shared: { lockFreq: "lte" } }, busyRead);
    try {
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      busy = true;
      const before = posts(cpe);
      await assert.rejects(fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell"), CpeControlValidationError);
      assert.deepEqual(posts(cpe), before);
      assert.equal(cpe.settings.lockFreq.lte.mode, 2);
      await fx.core.controls.unlockAllLocks();
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the cell lock is off");
      assert.doesNotMatch(cpe.stats.writes.at(-1)?.body ?? "", /nr_info/);
      assert.notEqual(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
    } finally {
      await fx.cleanup();
    }
  });

  it("takes a cell lock off in an unlock even when the LTE bands cannot be written", async () => {
    let busy = false;
    const busyNetMode = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (busy && url.endsWith("/api/net/net-mode")) return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, busyNetMode);
    try {
      await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      busy = true;
      await assert.rejects(fx.core.controls.unlockAllLocks(), /100004/, "neither written nor read: the error is reported");
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the cell lock is off all the same");
    } finally {
      await fx.cleanup();
    }
  });

  it("records an unlock whose LTE write was refused as a mismatch, with the cell lock off in the state", async () => {
    let refuse = false;
    const refuseWrite = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (refuse && init?.method === "POST" && url.endsWith("/api/net/net-mode")) return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, refuseWrite);
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      refuse = true;
      const state = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([state.mode, state.lteBands, state.cellLock, cpe.settings.lockFreq.lte.mode], ["band_lock", [3], null, 0]);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
    } finally {
      await fx.cleanup();
    }
  });

  it("drops expired rollback evidence after the last HiLink read, including the unlock fallback", async () => {
    let expireOn = "";
    let valid = true;
    const { cpe, fx } = await h165({}, (fetchImpl) => async (input, init) => {
      const response = await fetchImpl(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (expireOn && init?.method !== "POST" && url.endsWith(expireOn)) valid = false;
      return response;
    });
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      const history = record(fx);
      for (const kind of ["band", "cell"] as const) {
        valid = true;
        expireOn = kind === "band" ? "/api/net/net-mode" : "/api/net/lock-freq";
        const outcome = await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, kind, () => valid);
        assert.equal(valid, false);
        assert.deepEqual(outcome, { applied: false, skipped: "check_expired" });
        assert.deepEqual(posts(cpe), sent);
        assert.deepEqual(record(fx), history);
        assert.deepEqual(fx.core.controls.getPersistedLockState(), cell);
      }
    } finally { await fx.cleanup(); }
  });

  for (const original of ["net-mode", "lock-freq"] as const) {
    it(`uses the actual H155 ${original} lock path after restarting the watch and a changed probe`, async () => {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H155-381", endpoints: ENDPOINTS, writes: { shared: {} } });
      let hasFreq = original === "lock-freq";
      const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
        if (!hasFreq && new URL(input instanceof Request ? input.url : input).pathname === "/api/net/lock-freq") {
          return new Response("<error><code>100002</code></error>");
        }
        return await cpe.fetchImpl(input, init);
      } });
      const { monitor, controls, scheduler } = fx.core;
      let clock = Date.now();
      const session = () => new WanSelfHeal({ monitor, controls, scheduler, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
      let heal = session();
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        cpe.settings.netMode.LTEBand = "5";
        await monitor.identifyDevice();
        await monitor.refreshTelemetry();
        const lock = await controls.lockBands({ lteBands: [3] });
        assert.deepEqual(cpe.stats.writes.map(w => w.path), [`/api/net/${original}`]);
        assert.equal(cpe.settings.netMode.LTEBand, original === "net-mode" ? "4" : "5");
        cpe.setConnectionStatus("902");
        hasFreq = !hasFreq;
        await monitor.identifyDevice();
        assert.equal(scheduler.device.experimentalLockRats?.includes("LTE"), hasFreq);
        const offline = await monitor.refreshTelemetry();
        assert.ok(offline);
        hasFreq = original === "lock-freq";
        clock = Date.parse(lock.updatedAtIso) + 60_000;
        heal = session();
        heal.start();
        assert.ok(heal.lockDeadlineMs);
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...offline, capturedAtMs: clock });
        }
        assert.deepEqual(cpe.stats.writes.map(w => w.path), Array<string>(2).fill(`/api/net/${original}`));
        assert.equal(cpe.settings.netMode.LTEBand, "5");
        assert.equal(cpe.settings.lockFreq.lte.mode, 0);
        if (original === "net-mode") {
          const restored = controls.getPersistedLockState();
          assert.deepEqual(restored.lteBands, [1, 3]);
          assert.equal(scheduler.driver.lteLockOnNetMode?.(scheduler.device, restored), true);
        }
        assert.equal(heal.lockDeadlineMs, null);
        assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const model of ["H165-383", "H155-381"]) {
    for (const target of ["5G band", "5G cell", "4G cell", "4G band"] as const) {
      it(`rechecks ${model} ${target} rollback when identification lost lock-freq`, async () => {
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
        let missing = false;
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (missing && path === "/api/net/lock-freq" && init?.method !== "POST") return new Response("<error><code>100004</code></error>");
          return await cpe.fetchImpl(input, init);
        } });
        const { monitor, controls, scheduler } = fx.core;
        const watched: ExperimentalLockChange[] = [];
        controls.onExperimentalLock = change => watched.push(change);
        try {
          assert.ok(await monitor.identifyDevice());
          await monitor.refreshTelemetry();
          const nr = target.startsWith("5G");
          const cell = target.endsWith("cell");
          const lock = cell ? await controls.lockCell(nr ? { rat: "NR", band: 78, arfcn: 650000, pci: 142 }
            : { rat: "LTE", band: 1, arfcn: 300, pci: 211 }) : await controls.lockBands(nr ? { nrBands: [78] } : { lteBands: [3] });
          missing = true;
          cpe.setConnectionStatus("902");
          assert.ok(await monitor.identifyDevice());
          assert.deepEqual(scheduler.device.experimentalLockRats, []);
          assert.equal(watched.length, 1);
          const undo = () => controls.rollBackLocks(lock.updatedAtIso, watched[0]?.saved ?? undefined, cell ? "cell" : "band", () => true, true);
          const needsFreq = model === "H155-381" || cell || nr;
          const before = posts(cpe);
          if (needsFreq) {
            await assert.rejects(undo);
            assert.deepEqual(controls.getPersistedLockState(), lock);
            assert.deepEqual(posts(cpe), before);
          }
          missing = false;
          assert.equal((await undo()).applied, true);
          assert.equal(controls.getPersistedLockState().mode, "unlocked");
          assert.equal(posts(cpe).length, before.length + 1);
          assert.equal(cpe.stats.writes.at(-1)?.path, needsFreq ? "/api/net/lock-freq" : "/api/net/net-mode");
          assert.equal(nr ? cpe.settings.lockFreq.nr?.mode : cpe.settings.lockFreq.lte.mode, 0);
          assert.equal(scheduler.genericWrites.at(-1)?.readback, "match");
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const step of ["lte", "cell", "first", "last", "unlock"] as const) {
    it(`stops a HiLink rollback on a confirmed ${step} mismatch even when the POST was accepted`, async () => {
      const lte = step === "lte" || step === "first";
      const sent: string[] = [];
      let undo = false;
      const { cpe, fx } = await h165({}, f => async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        if (undo && path === "/api/monitoring/status" && !new Headers(init?.headers).has("Update-Cookie")) {
          return new Response("<error><code>100002</code></error>");
        }
        if (undo && init?.method === "POST" && path.startsWith("/api/net/")) {
          sent.push(path);
          if (path === (lte ? "/api/net/net-mode" : "/api/net/lock-freq")) return new Response("<response>OK</response>");
        }
        return await f(input, init);
      });
      const { controls } = fx.core;
      try {
        cpe.settings.netMode.LTEBand = "5";
        const lock = step === "cell" ? await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 })
          : await controls.lockBands({ lteBands: [3], ...(step === "lte" ? {} : { nrBands: [78] }) });
        undo = true;
        const saved = step === "cell" || step === "unlock" ? undefined : { lteMask: "5", ...(step === "lte" ? {} : { nrMask: "all" as const }) };
        await assert.rejects(controls.rollBackLocks(lock.updatedAtIso, saved, step === "cell" ? "cell" : "band", () => true, true),
          (err: unknown) => err instanceof Error && err.name === "PartialRollbackConflict");
        assert.deepEqual(sent, step === "cell" ? ["/api/net/lock-freq"] : lte ? ["/api/net/net-mode"] : ["/api/net/net-mode", "/api/net/lock-freq"]);
        const left = controls.getPersistedLockState();
        assert.equal(left.updatedAtIso, lock.updatedAtIso);
        assert.deepEqual(left.lteBands, step === "last" ? [1, 3] : step === "unlock" ? "all" : lock.lteBands);
        assert.deepEqual([left.nrBands, left.cellLock], [lock.nrBands, lock.cellLock]);
        assert.equal(fx.applied.some(e => e.action === "auto_unlock_rf_locks"), false);
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.outcome, "failed");
      } finally { await fx.cleanup(); }
    });
  }

  for (const reason of ["WAN status missing", "data switch denied", "data switch unreadable"] as const) {
    it(`does not roll back without a host check when ${reason}`, async () => {
      let checking = false;
      const { cpe, fx } = await h165({}, (fetchImpl) => async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (checking && url.endsWith("/api/monitoring/status") && !new Headers(init?.headers).has("Update-Cookie")) {
          return new Response(reason === "WAN status missing" ? "<response/>" : "<response><ConnectionStatus>902</ConnectionStatus></response>");
        }
        if (checking && url.endsWith("/api/dialup/mobile-dataswitch")) {
          if (reason === "data switch denied") return new Response("<error><code>100003</code></error>");
          return new Response(reason === "data switch unreadable" ? "<response/>" : "<response><dataswitch>1</dataswitch></response>");
        }
        return await fetchImpl(input, init);
      });
      try {
        const lock = await fx.core.controls.lockBands({ lteBands: [3] });
        const sent = posts(cpe);
        checking = true;
        const outcome = fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "5" }, "band", () => true);
        if (reason === "data switch denied") await assert.rejects(outcome, /100003/);
        else assert.deepEqual(await outcome, { applied: false, skipped: "check_expired" });
        assert.deepEqual(posts(cpe), sent);
        assert.equal(fx.core.controls.getPersistedLockState().updatedAtIso, lock.updatedAtIso);
      } finally { await fx.cleanup(); }
    });
  }

  it("accepts only an explicitly unsupported WAN read with live evidence and still checks mobile data", async () => {
    let code = "";
    let disabled = false;
    let switchDenied = false;
    const { cpe, fx } = await h165({}, (fetchImpl) => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // Only the in-session WAN read is absent. Login still requires its own cookie handshake.
      if (code && url.endsWith("/api/monitoring/status") && !new Headers(init?.headers).has("Update-Cookie")) return new Response(`<error><code>${code}</code></error>`);
      if (switchDenied && url.endsWith("/api/dialup/mobile-dataswitch")) return new Response("<error><code>100003</code></error>");
      if (disabled && url.endsWith("/api/dialup/mobile-dataswitch")) return new Response("<response><dataswitch>0</dataswitch></response>");
      return await fetchImpl(input, init);
    });
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [3] });
      const restore = { lteMask: "5" };
      const rollback = (current?: () => boolean) => fx.core.controls.rollBackLocks(lock.updatedAtIso, restore, "band", current, true);
      const sent = posts(cpe);
      code = "100003";
      await assert.rejects(rollback(() => true), /100003/);
      code = "100002";
      await assert.rejects(rollback(), /100002/);
      await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, restore, "band", () => true), /100002/,
        "checking a queued watch alone does not provide external evidence");
      assert.deepEqual(await rollback(() => false), { applied: false, skipped: "check_expired" });
      switchDenied = true;
      await assert.rejects(rollback(() => true), /100003/);
      switchDenied = false;
      disabled = true;
      assert.deepEqual(await rollback(() => true), { applied: false, skipped: "mobile_data_off" });
      assert.deepEqual(posts(cpe), sent);
      disabled = false;
      assert.equal((await rollback(() => true)).applied, true);
      assert.equal(posts(cpe).length, sent.length + 1);
      assert.deepEqual(fx.core.controls.getPersistedLockState().lteBands, [1, 3]);
    } finally { await fx.cleanup(); }
  });

  it("finishes a multi-part rollback once its first HiLink write was sent in time", async () => {
    const { cpe, fx } = await h165();
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      const sent = posts(cpe).length;
      assert.equal((await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "band", () => posts(cpe).length === sent)).applied, true);
      assert.equal(posts(cpe).length, sent + 2);
      assert.equal(cpe.settings.lockFreq.lte.mode, 0);
    } finally { await fx.cleanup(); }
  });

  it("reports a rollback whose LTE write was refused as failed, so it is tried again, after taking lock-freq off", async () => {
    let refuse = false;
    const refuseWrite = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (refuse && init?.method === "POST" && url.endsWith("/api/net/net-mode")) return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, refuseWrite);
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      refuse = true;
      await assert.rejects(fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "band"), /100004/);
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "lock-freq is off all the same");
      // The router answered: its code is recorded, and its model stays confirmed
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.code, "100004");
      assert.equal(fx.core.scheduler.device.confirmed, true);
      // The state says what is left, and stays the watched lock's, so the next try still goes ahead
      const left = fx.core.controls.getPersistedLockState();
      assert.deepEqual([left.mode, left.lteBands, left.cellLock, left.updatedAtIso], ["band_lock", [3], null, cell.updatedAtIso]);
      await assert.rejects(fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "band"), /100004/, "tried again, not skipped");
    } finally {
      await fx.cleanup();
    }
  });

  it("leaves the state alone when a rollback's lock-freq unlock does not read back, so the next try sends it again", async () => {
    let refuse = false;
    const refuseBoth = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (refuse && init?.method === "POST" && url.endsWith("/api/net/net-mode")) return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      // Taken, but not applied
      if (refuse && init?.method === "POST" && url.endsWith("/api/net/lock-freq")) return new Response('<?xml version="1.0" encoding="UTF-8"?><response>OK</response>');
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, refuseBoth);
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      cpe.setConnectionStatus("902");
      refuse = true;
      await assert.rejects(fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "band"), /100004/);
      assert.equal(fx.core.controls.getPersistedLockState().cellLock?.pci, 211, "the cell lock is still on, and the state says so");
      const sent = cpe.stats.requests.filter((r) => r.path === "/api/net/lock-freq" && r.method === "POST").length;
      refuse = false;
      await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "band");
      assert.equal(cpe.stats.requests.filter((r) => r.path === "/api/net/lock-freq" && r.method === "POST").length, sent + 1, "the next try sends the unlock again");
      assert.equal(cpe.settings.lockFreq.lte.mode, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("calls a rollback done when its LTE write was refused but every band reads back", async () => {
    let refuse = false;
    const refuseWrite = (f: typeof fetch): typeof fetch => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (refuse && init?.method === "POST" && url.endsWith("/api/net/net-mode")) return new Response('<?xml version="1.0" encoding="UTF-8"?><error><code>100004</code><message></message></error>');
      return await f(input, init);
    };
    const { cpe, fx } = await h165({}, refuseWrite);
    try {
      await fx.core.controls.lockBands({ lteBands: "all" });
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      cpe.setConnectionStatus("902");
      refuse = true;
      const outcome = await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "band");
      assert.equal(outcome.applied, true);
      assert.deepEqual([fx.core.controls.getPersistedLockState().mode, cpe.settings.lockFreq.nr?.mode], ["unlocked", 0]);
    } finally {
      await fx.cleanup();
    }
  });

  it("unlocks lock-freq alone where the band lock is closed: no net-mode write", async () => {
    const cpe = createCpeFamily({
      login: "sha256",
      tokenFlow: "token",
      model: "H122-373",
      firmware: "10.0.0.1(H1220SP1C983)",
      endpoints: { ...ENDPOINTS, "/api/net/net-mode": '<error><code>100002</code><message></message></error>', "/api/net/net-mode-list": '<error><code>100002</code><message></message></error>' },
      writes: { shared: {} },
    });
    const fx = fixture({ fetchImpl: cpe.fetchImpl, password: cpe.password });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const { features } = fx.core.scheduler.getStatus().device;
      assert.deepEqual([features.bandLock, features.cellLock], ["unsupported", "enabled"]);
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([unlocked.cellLock, cpe.settings.lockFreq.nr?.mode], [null, 0]);
      assert.ok(!cpe.stats.writes.some((w) => w.path === "/api/net/net-mode"));
    } finally {
      await fx.cleanup();
    }
  });

  it("checks a lock against this router before any session: the 3GPP tables, its LTE bands, the sides of its lock-freq", async () => {
    const { cpe, fx } = await h165({ shared: { lockFreq: "lte" } });
    try {
      assert.deepEqual(fx.core.scheduler.getStatus().device.lockRats, ["LTE"]);
      const sent = cpe.stats.requests.length;
      await assert.rejects(fx.core.controls.lockBands({ nrBands: [78] }), /no 5G band lock/);
      await assert.rejects(fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 }), /no 5G part/);
      await assert.rejects(fx.core.controls.lockCell({ rat: "LTE", band: 28, arfcn: 9300, pci: 1 }), /not among the LTE bands this router advertises/);
      await assert.rejects(fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 1850, pci: 1 }), /Invalid ARFCN 1850 for B1/);
      await assert.rejects(fx.core.controls.setAntennaMode("hybrid"), CpeControlValidationError);
      assert.equal(cpe.stats.requests.length, sent, "not even a login");
      // B66, which the H168-383 does not have, is this router's
      await fx.core.controls.lockCell({ rat: "LTE", band: 66, arfcn: 66500, pci: 211 });
      assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 2, entries: [{ band: 66, freq: 66500, pci: 211 }] });
    } finally {
      await fx.cleanup();
    }
  });
});

describe("experimental gate: one write left on", () => {
  it("reports only supported locks and the actual read-back in H165-383 events and audits (#71)", async () => {
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", firmware: "4.4.0.1(H1600SP1C983)", endpoints: ENDPOINTS, writes: {} });
    const fx = fixture(cpe);
    try {
      await fx.core.monitor.identifyDevice();
      await fx.core.controls.unlockAllLocks();
      assert.deepEqual(cpe.stats.writes.map(w => w.path), ["/api/net/net-mode"]);
      const event = fx.applied.at(-1);
      assert.equal(event?.check?.readback, "match");
      assert.match(event?.summaryEn ?? "", /locks FengSui supports on this router.*read back: matches/);
      assert.match(event?.summaryZh ?? "", /烽燧在这台路由器上支持的锁定.*回读一致/);
      assert.doesNotMatch(event?.summaryEn ?? "", /experimental|every band and cell|full-band/i);
      assert.doesNotMatch(event?.summaryZh ?? "", /实验性|全部频段|全频段/);
      assert.equal(fx.audits.at(-1)?.detail, event?.summaryEn);
    } finally { await fx.cleanup(); }
  });

  it("writes that one, the generic way, and nothing else", async () => {
    const { cpe, fx } = await identified();
    try {
      fx.only("bandLock");
      const lock = await fx.core.controls.lockBands({ lteBands: ["B66", 1] });
      assert.deepEqual([lock.mode, lock.lteBands, lock.nrBands, lock.cellLock], ["band_lock", [1, 66], [], null]);
      assert.deepEqual(posts(cpe), ["/api/net/net-mode <request><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>20000000000000001</LTEBand></request>"]);
      assert.deepEqual(fx.core.controls.getPersistedLockState().lteBands, [1, 66]);

      for (const [action, run] of WRITES.filter(([action]) => CONTROL_FEATURES[action] !== "bandLock")) await assert.rejects(run(fx), refused(action), action);
      assert.equal(cpe.stats.writes.length, 1, "no other write reached the router");

      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([unlocked.mode, unlocked.lteBands], ["unlocked", "all"]);
      assert.equal(posts(cpe).at(-1), "/api/net/net-mode <request><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>7fffffffffffffff</LTEBand></request>");
      assert.ok(!cpe.stats.writes.some((w) => w.path === "/api/net/lock-freq"), "never the H168-383's lock-freq");

      const records = fx.core.scheduler.genericWrites;
      assert.deepEqual(
        records.map((r) => [r.action, r.feature, r.model, r.endpoints, r.outcome, r.code, r.readback, r.reason]),
        [
          ["lock_band", "bandLock", MODEL, ["/api/net/net-mode"], "applied", null, "match", null],
          ["unlock_rf_locks", "bandLock", MODEL, ["/api/net/net-mode"], "applied", null, "match", null],
        ]
      );
      const json = JSON.stringify(records);
      for (const value of ["20000000000000001", "7fffffffffffffff", "3FFFFFFF", '"66"', "B66"]) assert.ok(!json.includes(value), `no payload value: ${value}`);
      assert.match(fx.audits.find((a) => a.action === "lock_band" && a.outcome === "applied")?.detail ?? "", /experimental.*read back: match/);
      assert.deepEqual(fx.applied.find((e) => e.action === "lock_band")?.check, { endpoints: ["/api/net/net-mode"], readback: "match", reason: null });
      assert.match(fx.applied.find((e) => e.action === "lock_band")?.summaryEn ?? "", /experimental/);
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses a band net-mode-list does not advertise, an NR band and a cell lock before any session", async () => {
    const { cpe, fx } = await identified();
    try {
      fx.only("bandLock");
      const sent = cpe.stats.requests.length;
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [28] }), CpeControlValidationError, "B28 is the H168-383's, not this router's");
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [2] }), CpeControlValidationError);
      await assert.rejects(fx.core.controls.lockBands({ nrBands: ["N78"] }), CpeControlValidationError);
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1], nrBands: "all" }), CpeControlValidationError);
      await assert.rejects(fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 1 }), refused("lock_cell"), "a write FengSui has no implementation of here stays refused");
      assert.equal(cpe.stats.requests.length, sent);
      assert.deepEqual(cpe.stats.writes, []);
    } finally {
      await fx.cleanup();
    }
  });

  it("closes at once when it is turned off or the router turns out to be another model", async () => {
    const { cpe, fx } = await identified();
    try {
      fx.only("mobileData");
      await fx.core.controls.setMobileData(false);
      fx.only();
      await assert.rejects(fx.core.controls.setMobileData(true), refused("set_mobile_data"));
      fx.only("mobileData");
      fx.core.scheduler.noteRouterModel("E5576-320", null);
      await assert.rejects(fx.core.controls.setMobileData(true), DeviceNotIdentifiedError, "another router, not identified yet");
      assert.equal(cpe.stats.writes.length, 1);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("experimental gate: every generic write", () => {
  const cases: ReadonlyArray<{ feature: WriteFeature; action: ControlAction; run: (fx: Fixture) => Promise<unknown>; post: RegExp; readback: string }> = [
    { feature: "mobileData", action: "set_mobile_data", run: (fx) => fx.core.controls.setMobileData(false), post: /^\/api\/dialup\/mobile-dataswitch <request><dataswitch>0<\/dataswitch><\/request>$/, readback: "match" },
    { feature: "reconnect", action: "reconnect_cellular", run: (fx) => fx.core.controls.reconnectCellular(), post: /^\/api\/net\/reconnect <request><ReconnectAction>1<\/ReconnectAction><\/request>$/, readback: "pending" },
    { feature: "reboot", action: "reboot_cpe", run: (fx) => fx.core.controls.rebootRouter({ confirm: true }), post: /^\/api\/device\/control <request><Control>1<\/Control><\/request>$/, readback: "pending" },
    { feature: "smsWrite", action: "sms_send", run: (fx) => fx.sms.send({ phones: ["+353830000002"], content: "On my way", source: "web" }), post: /^\/api\/sms\/send-sms <request><Index>-1<\/Index><Phones><Phone>\+353830000002<\/Phone><\/Phones><Sca><\/Sca><Content>On my way<\/Content><Length>9<\/Length><Reserved>1<\/Reserved><Date>[\d :-]+<\/Date><\/request>$/, readback: "match" },
    { feature: "smsWrite", action: "sms_mark_read", run: (fx) => fx.sms.markRead({ uids: unread(fx).slice(0, 1) }), post: /^\/api\/sms\/set-read <request><Index>4000[12]<\/Index><\/request>$/, readback: "match" },
    { feature: "smsWrite", action: "sms_delete", run: (fx) => fx.sms.deleteMessages({ uids: fx.sms.mirror.list().filter((m) => m.index === 39001).map((m) => m.uid) }), post: /^\/api\/sms\/delete-sms <request><Index>39001<\/Index><\/request>$/, readback: "match" },
  ];

  for (const c of cases) {
    it(`${c.action}: the reference form, read back, recorded`, async () => {
      const { cpe, fx } = await identified();
      try {
        fx.only(c.feature);
        await c.run(fx);
        assert.equal(cpe.stats.writes.length, 1);
        assert.match(posts(cpe)[0] ?? "", c.post);
        const record = fx.core.scheduler.genericWrites.at(-1);
        assert.deepEqual([record?.action, record?.outcome, record?.readback], [c.action, "applied", c.readback]);
        assert.deepEqual(fx.alerts.filter((a) => a.code === "WRITE_READBACK_MISMATCH"), []);
      } finally {
        await fx.cleanup();
      }
    });
  }

  it("alerts when the read-back differs, and names neither value nor content", async () => {
    const { fx } = await identified({ ignore: true });
    try {
      fx.only("bandLock", "mobileData", "smsWrite");
      await fx.core.controls.lockBands({ lteBands: [3] });
      await fx.core.controls.setMobileData(false);
      await fx.sms.deleteMessages({ uids: fx.sms.mirror.list().filter((m) => m.index === 39001).map((m) => m.uid) });
      assert.deepEqual(
        fx.core.scheduler.genericWrites.map((r) => [r.action, r.readback, r.reason]),
        [
          ["lock_band", "mismatch", "differs"],
          ["set_mobile_data", "mismatch", "differs"],
          ["sms_delete", "mismatch", "no_change"],
        ]
      );
      const mismatches = fx.alerts.filter((a) => a.code === "WRITE_READBACK_MISMATCH");
      assert.equal(mismatches.length, 3);
      assert.ok(mismatches.every((a) => a.severity === "warning" && a.messageEn.includes(MODEL) && !/\+3538|See you|B3\b/.test(`${a.messageZh}${a.messageEn}`)));
      assert.equal(fx.applied.find((e) => e.action === "lock_band")?.check?.readback, "mismatch");
    } finally {
      await fx.cleanup();
    }
  });

  it("never retries: a refused write is one request, recorded with the router's code", async () => {
    const { cpe, fx } = await identified({ errors: { "/api/net/net-mode": "100003", "/api/device/control": "100002" } });
    try {
      fx.only("bandLock", "reboot");
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1] }), (err) => err instanceof CpeApiError && err.code === "100003");
      await assert.rejects(fx.core.controls.rebootRouter({ confirm: true }), (err) => err instanceof CpeApiError && err.code === "100002");
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/net/net-mode", "/api/device/control"], "one request each");
      assert.deepEqual(
        fx.core.scheduler.genericWrites.map((r) => [r.action, r.endpoints, r.outcome, r.code, r.readback]),
        [
          ["lock_band", ["/api/net/net-mode"], "failed", "100003", "none"],
          ["reboot_cpe", ["/api/device/control"], "failed", "100002", "none"],
        ]
      );
      assert.ok(fx.audits.filter((a) => a.outcome === "failed").length === 2);
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps HiLink's -1 refusal in the write history and API errors (#71)", async () => {
    const { cpe, fx } = await identified({ errors: { "/api/net/reconnect": "-1" } });
    try {
      await assert.rejects(fx.core.controls.reconnectCellular(), (err) => err instanceof CpeApiError && err.code === "-1");
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/net/reconnect"]);
      const write = fx.core.scheduler.genericWrites.at(-1);
      assert.equal(write?.code, "-1");
      assert.ok(isWriteResultRecord(write), "a saved refusal survives reload");
      assert.ok(fx.core.scheduler.apiErrorSnapshot().entries.some((e) => e.method === "POST" && e.path === "/api/net/reconnect" && e.code === "-1" && e.count === 1));
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps only a router code that is a code: router text in its place is not recorded", async () => {
    const { cpe, fx } = await identified({ errors: { "/api/dialup/mobile-dataswitch": "busy 860000000000000", "/api/device/control": "860000000000000" } });
    try {
      fx.only("mobileData", "reboot");
      await assert.rejects(fx.core.controls.setMobileData(false), CpeApiError);
      await assert.rejects(fx.core.controls.rebootRouter({ confirm: true }), CpeApiError);
      assert.equal(cpe.stats.writes.length, 2, "one request each");
      const kept = fx.core.scheduler.genericWrites;
      assert.deepEqual(kept.map((r) => [r.action, r.outcome, r.code]), [
        ["set_mobile_data", "failed", null],
        ["reboot_cpe", "failed", null],
      ]);
      // What this version stores, it can read back after a restart
      assert.ok(kept.every(isWriteResultRecord));
    } finally {
      await fx.cleanup();
    }
  });

  it("repairs the WAN the generic way, and stays refused where the owner turned that write off", async () => {
    const { cpe, fx } = await identified();
    try {
      cpe.setConnectionStatus("902");
      fx.only("reboot");
      await assert.rejects(fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso), (err) => refused("auto_unlock_rf_locks")(err) && err instanceof DeviceWriteDisabledError);
      await assert.rejects(fx.core.controls.reconnectWan(), (err) => refused("auto_reconnect_cellular")(err) && err instanceof DeviceWriteDisabledError);
      fx.only("bandLock", "reconnect");
      assert.deepEqual(await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso), { applied: true, lockState: fx.core.controls.getPersistedLockState() });
      assert.deepEqual(await fx.core.controls.reconnectWan(), { applied: true });
      assert.deepEqual(posts(cpe), [
        "/api/net/net-mode <request><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>7fffffffffffffff</LTEBand></request>",
        "/api/net/reconnect <request><ReconnectAction>1</ReconnectAction></request>",
      ]);
      cpe.setConnectionStatus("901");
      assert.deepEqual(await fx.core.controls.reconnectWan(), { applied: false, skipped: "wan_up" });
      assert.equal(cpe.stats.writes.length, 2, "a WAN that came back is left alone");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("experimental gate: a redial and a reboot are checked by the polls that follow", () => {
  const poll = (record: WriteResultRecord, afterSec: number, parts: { uptime?: number; connect?: number | null; wan?: string }): GlobalTelemetrySnapshot =>
    ({
      capturedAtMs: Date.parse(record.atIso) + afterSec * 1000,
      device: { uptimeSec: parts.uptime ?? 0, connectionStatus: parts.wan ?? "901" },
      traffic: { sessionConnectTimeSec: parts.connect ?? 0 },
      unavailable: parts.connect === null ? ["traffic"] : [],
    }) as unknown as GlobalTelemetrySnapshot;

  it("calls a reboot done when the uptime starts again, and alerts when the router kept running", async () => {
    const { fx } = await identified();
    try {
      fx.only("reboot");
      await fx.core.controls.rebootRouter({ confirm: true });
      const first = fx.core.scheduler.genericWrites.at(-1) as WriteResultRecord;
      fx.core.scheduler.notePollForWrites(poll(first, 30, { uptime: 100_000 }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending", "too early to tell");
      fx.core.scheduler.notePollForWrites(poll(first, 95, { uptime: 40 }));
      assert.deepEqual([fx.core.scheduler.genericWrites.at(-1)?.readback, fx.core.scheduler.genericWrites.at(-1)?.reason], ["match", null]);

      await fx.core.controls.rebootRouter({ confirm: true });
      const second = fx.core.scheduler.genericWrites.at(-1) as WriteResultRecord;
      fx.core.scheduler.notePollForWrites(poll(second, 200, { uptime: 100_200 }));
      assert.deepEqual([fx.core.scheduler.genericWrites.at(-1)?.readback, fx.core.scheduler.genericWrites.at(-1)?.reason], ["mismatch", "no_restart"]);
      assert.equal(fx.alerts.filter((a) => a.code === "WRITE_READBACK_MISMATCH").length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("calls a redial done when the connection starts again, and unknown when no poll could tell", async () => {
    const { fx } = await identified();
    try {
      fx.only("reconnect");
      await fx.core.controls.reconnectCellular();
      const redial = fx.core.scheduler.genericWrites.at(-1) as WriteResultRecord;
      fx.core.scheduler.notePollForWrites(poll(redial, 20, { connect: 5, wan: "902" }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending", "not back yet");
      fx.core.scheduler.notePollForWrites(poll(redial, 40, { connect: 12 }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");

      await fx.core.controls.reconnectCellular();
      const blind = fx.core.scheduler.genericWrites.at(-1) as WriteResultRecord;
      fx.core.scheduler.notePollForWrites(poll(blind, 300, { connect: null }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending");
      fx.core.scheduler.notePollForWrites(poll(blind, 16 * 60, { connect: null }));
      assert.deepEqual([fx.core.scheduler.genericWrites.at(-1)?.readback, fx.core.scheduler.genericWrites.at(-1)?.reason], ["unknown", "no_evidence"]);
      assert.deepEqual(fx.alerts.filter((a) => a.code === "WRITE_READBACK_MISMATCH"), [], "no evidence is not a mismatch");
    } finally {
      await fx.cleanup();
    }
  });

  it("takes a connection time of 0 for no evidence: traffic statistics without CurrentConnectTime read as 0", async () => {
    const { fx } = await identified();
    try {
      fx.only("reconnect", "reboot");
      await fx.core.controls.reconnectCellular();
      const redial = fx.core.scheduler.genericWrites.at(-1) as WriteResultRecord;
      fx.core.scheduler.notePollForWrites(poll(redial, 30, { connect: 0 }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending", "a counter at 0 may be one the router never named");
      fx.core.scheduler.notePollForWrites(poll(redial, 5 * 60, { connect: 0 }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending", "nor does it show the redial did not happen");
      fx.core.scheduler.notePollForWrites(poll(redial, 16 * 60, { connect: 0 }));
      assert.deepEqual([fx.core.scheduler.genericWrites.at(-1)?.readback, fx.core.scheduler.genericWrites.at(-1)?.reason], ["unknown", "no_evidence"]);

      // A reboot on a model naming no uptime falls back to the connection time, with the same rule
      await fx.core.controls.rebootRouter({ confirm: true });
      const reboot = fx.core.scheduler.genericWrites.at(-1) as WriteResultRecord;
      fx.core.scheduler.notePollForWrites(poll(reboot, 90, { uptime: 0, connect: 0 }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending");
      fx.core.scheduler.notePollForWrites(poll(reboot, 95, { uptime: 0, connect: 20 }));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match", "a counter that started again still counts");
      assert.deepEqual(fx.alerts.filter((a) => a.code === "WRITE_READBACK_MISMATCH"), []);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("experimental gate: the results kept", () => {
  it("keeps the last 20 across a restart and drops one it cannot read", async () => {
    const dir = tempDir("fengsui-xresults-");
    try {
      const file = path.join(dir, "state.json");
      const valid = (i: number): WriteResultRecord => ({
        id: `id-${i}`,
        atIso: new Date(Date.UTC(2026, 10, 3, 8, 0, i)).toISOString(),
        action: "set_mobile_data",
        feature: "mobileData",
        model: MODEL,
        endpoints: ["/api/dialup/mobile-dataswitch"],
        outcome: "applied",
        code: null,
        readback: "match",
        reason: null,
      });
      const store = new EncryptedStateStore({ filePath: file, encryptionKey: "results_key" });
      const odd = [
        { ...valid(90), action: "rm_rf" },
        { ...valid(91), feature: "reboot" },
        { ...valid(92), endpoints: ["https://cpe.example.com/x"] },
        { ...valid(93), code: "8935301000000000000x" },
        { ...valid(94), readback: "great" },
        { ...valid(95), reason: "because" },
        { ...valid(96), outcome: "maybe" },
        "nonsense",
      ];
      store.update({ genericWrites: [...Array.from({ length: 25 }, (_, i) => valid(i)), ...(odd as unknown as WriteResultRecord[])] });
      await store.flushAsync();
      const loaded = new EncryptedStateStore({ filePath: file, encryptionKey: "results_key" }).load();
      assert.deepEqual(loaded.genericWrites.map((r) => r.id), Array.from({ length: 20 }, (_, i) => `id-${i + 5}`));
    } finally {
      removeTempDir(dir);
    }
  });
});

describe("experimental gate: a check left pending by a restart", () => {
  it("is closed as unknown at the next start: no poll of the old run can decide it any more", async () => {
    const dir = tempDir("fengsui-xpending-");
    try {
      const file = path.join(dir, "state.json");
      const pending: WriteResultRecord = { id: "p1", atIso: "2026-11-03T08:00:00.000Z", action: "reboot_cpe", feature: "reboot", model: MODEL, endpoints: ["/api/device/control"], outcome: "applied", code: null, readback: "pending", reason: null };
      const done: WriteResultRecord = { ...pending, id: "d1", action: "set_mobile_data", feature: "mobileData", endpoints: ["/api/dialup/mobile-dataswitch"], readback: "match" };
      const before = new EncryptedStateStore({ filePath: file, encryptionKey: "pending_key" });
      before.update({ genericWrites: [pending, done] });
      await before.flushAsync();
      const stateStore = new EncryptedStateStore({ filePath: file, encryptionKey: "pending_key" });
      const core = createFengSuiCore({ connection: mockConnection({ password: "x", fetchImpl: blockedFetch }), stateStore, timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }) });
      core.monitor.init();
      assert.deepEqual(
        core.scheduler.genericWrites.map((r) => [r.id, r.readback, r.reason]),
        [
          ["p1", "unknown", "no_evidence"],
          ["d1", "match", null],
        ]
      );
      await stopFengSuiCore(core);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe("experimental gate: the H168-383", () => {
  it("writes what its verification covers as it always did, with no switch to turn off and nothing recorded", async () => {
    const cpe = createStrictCpe();
    const fx = fixture(cpe);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      // A list naming its verified writes (there is no way to make one in the console) changes nothing
      fx.core.scheduler.device.setDisabledWrites(WRITE_FEATURES.map((feature) => ({ model: "H168-383", feature })));
      // Verified: every write it had when it was verified, and what was checked on it since: the cellular
      // settings (issue #3), the firewall list and the LAN writes (issue #999), whatever this router showed
      const { features } = fx.core.scheduler.getStatus().device;
      assert.deepEqual(new Set([features.firewallMacFilter, features.deviceNickname, features.dhcpReservation, features.ipFilter, features.domainFilter, features.portForward, features.sipAlg]), new Set(["verified"]));
      assert.deepEqual(new Set(WRITE_FEATURES.filter((feature) => isProtocolVerified(feature)).map((feature) => features[feature])), new Set(["verified"]));
      assert.deepEqual(
        Object.fromEntries(CELLULAR_WRITE_FEATURES.map((feature) => [feature, features[feature]])),
        Object.fromEntries(CELLULAR_WRITE_FEATURES.map((feature) => [feature, ["networkMode", "operatorSelect", "roaming", "trafficReset"].includes(feature) ? "verified" : feature === "ussd" ? "unsupported" : "not_implemented"]))
      );
      await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: ["N78"] });
      await fx.core.controls.setMobileData(true);
      await fx.core.controls.reconnectCellular();
      assert.deepEqual(fx.core.scheduler.genericWrites, []);
      assert.ok(fx.applied.every((e) => e.check === undefined), "no read-back of its own on the verified model");
      assert.ok(fx.audits.every((a) => !/experimental/.test(a.detail ?? "")));
    } finally {
      await fx.cleanup();
    }
  });
});

describe("experimental gate: 4G bands on lock-freq where the model's own page writes them there (H155, H153, H158; #71)", () => {
  async function h155(netModeXml?: string, opts: { poll?: boolean; ignore?: boolean } = {}) {
    const cpe = createCpeFamily({
      login: "sha256",
      tokenFlow: "token",
      model: "H155-381",
      firmware: "4.0.0.5(H1550SP1C983)",
      endpoints: netModeXml ? { ...ENDPOINTS, "/api/net/net-mode": netModeXml } : ENDPOINTS,
      // Its net-mode answers -1 to a band (the mode part applied): a lock through it would be refused
      writes: { shared: {}, ...(opts.ignore ? { ignore: true } : {}), modelWrite: (p, xml) => (p === "/api/net/net-mode" && xml.includes("<LTEBand>") ? "-1" : undefined) },
    });
    const fx = fixture({ fetchImpl: cpe.fetchImpl, password: cpe.password });
    assert.ok(await fx.core.monitor.identifyDevice());
    if (opts.poll !== false) await fx.core.monitor.refreshTelemetry();
    return { cpe, fx };
  }
  for (const entries of [[], [{ band: 0 }]]) {
    it(`honors a conflicting all_bands with ${entries.length ? "invalid" : "missing"} frequency entries`, async () => {
      const { cpe, fx } = await h155();
      try {
        const lock = await fx.core.controls.lockBands({ lteBands: [3] });
        cpe.setConnectionStatus("902");
        cpe.settings.lockFreq.lte = { mode: 3, entries, allBands: "1" };
        const before = posts(cpe);
        const result = await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "7fffffffffffffff" }, "band", () => true, true);
        assert.deepEqual(result, { applied: false, skipped: "lock_changed" });
        assert.deepEqual(posts(cpe), before);
      } finally { await fx.cleanup(); }
    });
  }

  const MODE_08 = `<response><NetworkMode>08</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>200000000800800c5</LTEBand></response>`;
  const MODE_03 = `<response><NetworkMode>03</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>200000000800800c5</LTEBand></response>`;

  it("keeps a new channel or cell on the opposite RAT during cell rollback", async () => {
    for (const rat of ["LTE", "NR"] as const) {
      const { cpe, fx } = await h155();
      try {
        const lock = await fx.core.controls.lockCell(rat === "LTE"
          ? { rat, band: 1, arfcn: 300, pci: 211 }
          : { rat, band: 78, arfcn: 650000, pci: 142 });
        cpe.setConnectionStatus("902");
        if (rat === "LTE") cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 142 }] };
        else cpe.settings.lockFreq.lte = { mode: 1, entries: [{ band: 1, freq: 300 }] };
        const sent = posts(cpe);
        assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true),
          { applied: false, skipped: "lock_changed" });
        assert.deepEqual(posts(cpe), sent);
      } finally { await fx.cleanup(); }
    }
  });

  it("keeps a 4G band lock through a 5G cell lock and its rollback: the 4G side is written back as read", async () => {
    const { cpe, fx } = await h155();
    try {
      await fx.core.controls.lockBands({ lteBands: [1, 3] });
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 1 }, { band: 3 }] }, "the 4G band lock stays");
      assert.deepEqual([cell.mode, cell.lteBands], ["cell_lock", [1, 3]]);
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso);
      assert.deepEqual([cpe.settings.lockFreq.lte, cpe.settings.lockFreq.nr?.mode], [{ mode: 3, entries: [{ band: 1 }, { band: 3 }] }, 0]);
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.lteBands, state.cellLock], ["band_lock", [1, 3], null]);
      assert.ok(cpe.stats.writes.every((w) => w.path === "/api/net/lock-freq"));
    } finally {
      await fx.cleanup();
    }
  });

  it("checks a 4G band lock against the carriers, not against the net-mode mask it leaves alone (no LOCK_DRIFT)", async () => {
    const { fx } = await h155();
    try {
      await fx.core.controls.lockBands({ lteBands: [1, 3] });
      await fx.core.monitor.refreshTelemetry();
      const verification = fx.core.controls.getLockVerification();
      assert.ok(verification.issues.every((issue) => !issue.startsWith("LTE bands on the router")), JSON.stringify(verification.issues));
    } finally {
      await fx.cleanup();
    }
  });

  it("saves the 4G band lock for the rollback of a 5G band lock after a 5G cell lock, 5G to every band", async () => {
    const { cpe, fx } = await h155();
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = ({ saved }) => watched.push(saved);
    try {
      await fx.core.controls.lockBands({ lteBands: [1, 3] });
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(watched.at(-1), { lteMask: "5", nrMask: "all" });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "5", nrMask: "all" }, "band");
      assert.deepEqual([cpe.settings.lockFreq.lte, cpe.settings.lockFreq.nr?.mode], [{ mode: 3, entries: [{ band: 1 }, { band: 3 }] }, 0]);
    } finally {
      await fx.cleanup();
    }
  });

  it("still takes a 4G cell lock off in its rollback when the 5G side reads as nothing it would write back", async () => {
    const { cpe, fx } = await h155();
    try {
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      cpe.settings.lockFreq.nr = { mode: 5, entries: [] };
      cpe.setConnectionStatus("902");
      const sent = posts(cpe).length;
      await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell");
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the cell lock is off");
      assert.equal(cpe.settings.lockFreq.nr?.mode, 5, "the unrecognized side stays untouched");
      assert.equal(posts(cpe).length, sent + 1);
      assert.doesNotMatch(posts(cpe).at(-1)!, /nr_info/);
    } finally {
      await fx.cleanup();
    }
  });

  it("leaves an edited band list alongside a kept 5G cell alone during rollback", async () => {
    const { cpe, fx } = await h155();
    try {
      await fx.core.controls.lockBands({ lteBands: [7] });
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      assert.equal(lock.cellLock?.rat, "NR");
      cpe.setConnectionStatus("902");
      const sent = posts(cpe);
      cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 3 }] };
      assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "40" }, "band", () => true, true),
        { applied: false, skipped: "lock_changed" });
      assert.deepEqual(posts(cpe), sent);
    } finally { await fx.cleanup(); }
  });

  it("keeps the lock state to what lock-freq holds through band and cell locks in any order, and rolls back from it", async () => {
    const { cpe, fx } = await h155();
    const state = () => {
      const s = fx.core.controls.getPersistedLockState();
      return [s.mode, s.lteBands, s.nrBands, s.cellLock?.rat ?? null];
    };
    try {
      // A 4G band lock over a 4G cell lock replaces it
      await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      await fx.core.controls.lockBands({ lteBands: [1] });
      assert.deepEqual(state(), ["band_lock", [1], [], null]);
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso);
      assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the rollback takes the 4G band lock off");
      cpe.setConnectionStatus("901");
      // A 5G band lock after a 5G cell lock: the 4G bands are lock-freq's, not net-mode's
      await fx.core.controls.lockBands({ lteBands: [1, 3] });
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(state(), ["band_lock", [1, 3], [78], null]);
      // A 4G band lock beside a 5G cell lock keeps the cell lock in the state, and its rollback too
      await fx.core.controls.unlockAllLocks();
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      await fx.core.controls.lockBands({ lteBands: [1] });
      assert.deepEqual(state(), ["cell_lock", [1], [78], "NR"]);
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "7fffffffffffffff" });
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], [0, 2]);
      assert.deepEqual(state(), ["cell_lock", "all", [78], "NR"]);
      assert.ok(fx.core.scheduler.genericWrites.every((r) => r.outcome === "applied" && r.readback === "match"), JSON.stringify(record(fx)));
    } finally {
      await fx.cleanup();
    }
  });

  for (const rat of ["LTE", "NR"] as const) {
    for (const replaced of [true, false]) {
      it(`releasing the other radio after ${rat} cell ${replaced ? "replacement" : "selection"} preserves the owner's target`, async () => {
        const { cpe, fx } = await h155();
        const { controls, monitor, scheduler } = fx.core;
        let clock = Date.now(), checks = 0;
        const open = () => new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 180_000, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeFetch: async () => { checks++; throw new Error("offline"); } });
        let heal = open();
        const lte = rat === "LTE";
        const key = lte ? "lte" : "nr";
        try {
          cpe.setConnectionStatus("902");
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          heal.start();
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          await controls.lockCell({ rat, band: lte ? 1 : 78, arfcn: lte ? 300 : 650000, pci: 211 });
          if (replaced) cpe.settings.lockFreq[key] = { mode: 2, entries: [{ band: lte ? 3 : 78, freq: lte ? 1850 : 650000, pci: 142 }] };
          const lock = await controls.lockBands(lte ? { nrBands: "all" } : { lteBands: "all" });
          assert.equal(lock.cellLock?.pci, replaced ? 142 : 211);
          if (!lte) {
            await heal.stop();
            heal = open();
            heal.start();
          }
          const sent = cpe.stats.writes.length;
          for (const seconds of [120, 150, 180]) {
            clock = Date.parse(lock.updatedAtIso) + seconds * 1000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          assert.equal(cpe.settings.lockFreq[key]?.mode, replaced ? 2 : 0);
          assert.equal(cpe.stats.writes.length - sent, replaced ? 0 : 1);
          assert.equal(checks, replaced ? 0 : 9);
          assert.equal(heal.lockDeadlineMs, null);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const edit of ["lte", "nr", "none"] as const) {
    it(`honors manual ${edit} changes between a band and a cell request with lock-freq`, async () => {
      await checkMixedRecovery(await h155(), "lock-freq", edit);
    });
  }

  for (const scenario of ["missing", "conflicting", "other"] as const) {
    it(`honors contradictory cell masks on h155 with ${scenario} entries`, async () => {
      await checkCellMask(await h155(), scenario);
    });
  }

  for (const [rat, channel] of [["LTE", false], ["NR", true]] as const) {
    it(`checks the active ${rat} ${channel ? "channel" : "cell"} mask on every readback: both written forms, then the lock from before`, async () => {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H155-381", firmware: "4.0.0.5",
        endpoints: ENDPOINTS, writes: { shared: {} } });
      const lte = rat === "LTE";
      let interfere = true;
      const fx = fixture({ password: cpe.password, fetchImpl: async (url, opts) => {
        const response = await cpe.fetchImpl(url, opts);
        if (interfere && opts?.method === "POST" && String(url).endsWith("/api/net/lock-freq")) {
          cpe.settings.lockFreq[lte ? "lte" : "nr"]!.allBands = lte ? "1,3" : "41,78";
        }
        return response;
      } });
      try {
        await fx.core.monitor.identifyDevice();
        const command = { rat, band: lte ? 3 : 78, arfcn: lte ? 1850 : 650000, ...(channel ? {} : { pci: 211 }) };
        await fx.core.controls.lockCell(command);
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
        // Neither form of all_bands read back as the cell's band, so the lock from before went back (and read back odd too)
        assert.equal(posts(cpe).length, 3);
        assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((a) => `${a.form}:${a.result}`), ["decimal:differs", "mask:differs", "restore:differs"]);
        interfere = false;
        cpe.settings.lockFreq[lte ? "nr" : "lte"] = { mode: 2, entries: [{ band: lte ? 78 : 3, freq: lte ? 650000 : 1850, pci: 142 }],
          allBands: lte ? "41,78" : "1,3" };
        await fx.core.controls.lockCell(command);
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        assert.equal(posts(cpe).length, 4);
      } finally { await fx.cleanup(); }
    });
  }

  for (const prior of ["replacement", "channel", "secondary", "two cells", "own", "two bands", "kept cell"] as const) {
    for (const restart of [false, true]) {
      it(`limits a single-radio band rollback to the observed changes on H155 (${prior}, restart ${restart})`, async () => {
        const { cpe, fx } = await h155();
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const create = () => new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
        let heal = create();
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          const freq = cpe.settings.lockFreq;
          if (prior === "own" || prior === "replacement") await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
          if (prior === "replacement" || prior === "two cells" || prior === "two bands") freq.lte = { mode: 2, entries: [{ band: 3, freq: 1850, pci: 142 }] };
          if (prior === "channel") freq.lte = { mode: 1, entries: [{ band: 3, freq: 1850 }] };
          if (prior === "secondary") freq.lte = { mode: 3, entries: [{ band: 7 }], allBands: "3,7" };
          const onlyLte = prior === "two cells" || prior === "kept cell";
          if (onlyLte) freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 142 }] };
          else if (prior !== "own") freq.nr = { mode: 3, entries: [{ band: 41 }] };
          const original = structuredClone(freq);
          if (prior === "two bands") await controls.lockBands({ nrBands: [78] });
          const lock = await controls.lockBands(onlyLte || prior === "two bands" ? { lteBands: [1] } : { nrBands: [78] });
          cpe.setConnectionStatus("902");
          const snapshot = await monitor.refreshTelemetry();
          assert.ok(snapshot);
          if (restart) {
            await heal.stop();
            clock = Date.parse(lock.updatedAtIso) + 60_000;
            heal = create();
            heal.start();
          }
          const sent = cpe.stats.writes.length;
          for (const sec of [120, 150, 180]) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...snapshot, capturedAtMs: clock });
          }
          assert.deepEqual(cpe.stats.writes.slice(sent).map(w => w.path), ["/api/net/lock-freq"]);
          if (prior === "own") assert.deepEqual([freq.lte.mode, freq.nr?.mode], [0, 0]);
          else {
            if (onlyLte || prior === "two bands") original.lte = { mode: 0, entries: [] };
            assert.deepEqual(freq, original);
          }
          assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
          assert.equal(heal.lockDeadlineMs, null);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const peer of [true, false]) {
    for (const fault of ["retry", "read failed", "restart", "new LTE", "new mask", "masked later", "new NR"] as const) {
      it(`retries only the unfinished LTE mask after a confirmed release (${fault}, settled NR ${peer})`, async () => {
        let rejecting = false;
        let released = false;
        const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS,
          writes: { shared: {}, modelWrite: path => {
            if (rejecting && path === "/api/net/net-mode") return "100004";
            if (rejecting && path === "/api/net/lock-freq") {
              released = true;
              if (fault === "new mask") cpe.settings.netMode.LTEBand = "4";
            }
            return undefined;
          } } });
        const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (fault === "read failed" && rejecting && released && init?.method !== "POST" && url.endsWith("/api/net/net-mode")) {
            return new Response("<error><code>100004</code></error>");
          }
          return await cpe.fetchImpl(input, init);
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const create = () => new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
        let heal = create();
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
        const freq = cpe.settings.lockFreq;
        try {
          cpe.settings.netMode.LTEBand = "5";
          await monitor.identifyDevice();
          cpe.setConnectionStatus("901");
          const online = await monitor.refreshTelemetry();
          assert.ok(online);
          if (peer) {
            const prior = await controls.lockCell(nr);
            for (const sec of [1, 61, 121]) {
              clock = Date.parse(prior.updatedAtIso) + sec * 1000;
              await heal.ingestTelemetry({ ...online, capturedAtMs: clock });
            }
            assert.equal(scheduler.stateStore.getState().selfHealLockWatch?.settled, true);
          }
          await controls.lockBands({ lteBands: [1] });
          const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
          cpe.setConnectionStatus("902");
          const offline = await monitor.refreshTelemetry();
          assert.ok(offline);
          await new Promise<void>(resolve => setImmediate(resolve));
          rejecting = true;
          for (const sec of [90, 120, 150, 180]) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...offline, capturedAtMs: clock });
          }
          assert.ok(released);
          assert.equal(freq.lte.mode, 0);
          assert.equal(freq.nr?.mode, peer ? 2 : 0);
          assert.equal(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), false);
          rejecting = false;
          if (fault !== "new mask") {
            assert.deepEqual(controls.getPersistedLockState().lteBands, [1]);
            assert.deepEqual(controls.getPersistedLockState().cellLock?.rat, peer ? "NR" : undefined);
          }
          if (fault === "restart") {
            await heal.stop();
            clock = Date.parse(lock.updatedAtIso) + 218_000;
            heal = create();
            heal.start();
          }
          if (fault === "new NR") freq.nr = { mode: 3, entries: [{ band: 41 }] };
          if (fault === "new LTE") freq.lte = { mode: 3, entries: [{ band: 3 }] };
          if (fault === "masked later") cpe.settings.netMode.LTEBand = "4";
          const expected = structuredClone(freq);
          const sent = cpe.stats.writes.length;
          for (const sec of [240, 270, 300, 330, 360]) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...offline, capturedAtMs: clock });
          }
          const edited = fault.startsWith("new") || fault === "masked later";
          assert.deepEqual(cpe.stats.writes.slice(sent).map(w => w.path), edited ? [] : ["/api/net/net-mode"]);
          assert.equal(cpe.settings.netMode.LTEBand, !edited ? "7fffffffffffffff" : fault === "new mask" || fault === "masked later" ? "4" : "1");
          assert.deepEqual(freq, expected);
          assert.equal(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"), !edited);
          if (fault === "new mask") assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLBACK_FAILED"));
          assert.equal(heal.lockDeadlineMs, null);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const first of ["NR", "LTE"] as const) {
      for (const scenario of ["original", "restart", "repeat", "manual channel", "manual band", "mixed", "again", "again after restart", "again then edited",
        "band first", "band first restart", "band first edited", "both band first", "both band first restart", "both band first edited",
        "both widen first", "both widen first restart", "both widen first edited"] as const) {
        const before = scenario.includes(" first");
        if (before && first === "LTE" && model === "H165-383") continue;
        it(`preserves a settled ${first} cell when recovering a later cell lock (${model}, ${scenario})`, async () => {
          const direct = model === "H155-381";
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          const fx = fixture({ fetchImpl: cpe.fetchImpl, password: cpe.password });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const create = () => new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
            now: () => clock, log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
          let heal = create();
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          if (before) heal.start();
          const lte = { rat: "LTE", band: 1, arfcn: 300, pci: 211 } as const;
          const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          const freq = cpe.settings.lockFreq;
          try {
            cpe.settings.netMode.LTEBand = "5";
            await monitor.identifyDevice();
            cpe.setConnectionStatus("901");
            const online = await monitor.refreshTelemetry();
            assert.ok(online);
            const prior = await controls.lockCell(first === "NR" ? nr : lte);
            for (const sec of [1, 61, 121]) {
              clock = Date.parse(prior.updatedAtIso) + sec * 1000;
              await heal.ingestTelemetry({ ...online, capturedAtMs: clock });
            }
            assert.equal(scheduler.stateStore.getState().selfHealLockWatch?.settled, true);
            const next = first === "LTE" ? nr : lte;
            let lock = before && !scenario.startsWith("both") ? prior : await controls.lockCell(next);
            if (scenario.startsWith("again") || scenario.startsWith("both")) {
              for (const sec of [1, 61, 121]) {
                clock = Date.parse(lock.updatedAtIso) + sec * 1000;
                await heal.ingestTelemetry({ ...online, capturedAtMs: clock });
              }
              assert.equal(scheduler.stateStore.getState().selfHealLockWatch?.settled, true);
            }
            if (scenario === "repeat" || scenario.startsWith("again")) lock = await controls.lockCell({ ...next, pci: 77 });
            const widen = scenario.includes("widen");
            if (before) {
              await controls.lockBands(first === "NR" ? { lteBands: widen ? "all" : [1] } : { nrBands: widen ? "all" : [78] });
              lock = await controls.lockCell({ ...next, pci: 222 });
            }
            const mixed = (scenario === "mixed" || (before && !widen)) && (direct || first === "NR");
            if (scenario === "mixed" && mixed) lock = await controls.lockBands(first === "NR" ? { lteBands: [3] } : { nrBands: [41] });
            const held = first === "NR" ? freq.nr : freq.lte;
            assert.ok(held);
            const released = first === "LTE" && !direct;
            assert.equal(held.mode, released ? 0 : 2);
            if (scenario === "manual channel" || scenario.endsWith("edited")) Object.assign(held, { mode: 1, entries: [{ band: next === nr ? 1 : 78, freq: next === nr ? 300 : 650000 }] });
            if (scenario === "manual band") Object.assign(held, { mode: 3, entries: [{ band: next === nr ? 1 : 78 }] });
            const expected = structuredClone(held);
            cpe.setConnectionStatus("902");
            const offline = await monitor.refreshTelemetry();
            assert.ok(offline);
            if (scenario.endsWith("restart")) {
              await heal.stop();
              clock = Date.parse(lock.updatedAtIso) + 60_000;
              heal = create();
              heal.start();
            }
            const count = posts(cpe).length;
            for (const sec of [120, 150, 180]) {
              clock = Date.parse(lock.updatedAtIso) + sec * 1000;
              await heal.ingestTelemetry({ ...offline, capturedAtMs: clock });
            }
            const edited = scenario.endsWith("edited") || scenario === "manual channel" || (scenario === "manual band" && !released);
            assert.equal(posts(cpe).length - count, edited ? 0 : mixed && !direct ? 2 : 1);
            assert.deepEqual(first === "NR" ? freq.nr : freq.lte, expected);
            assert.equal((first === "LTE" ? freq.nr : freq.lte)?.mode, edited ? 2 : 0);
            if (!edited) {
              assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
              assert.deepEqual(controls.getPersistedLockState().cellLock, released ? null : prior.cellLock);
              if (!mixed || direct) assert.equal(cpe.settings.netMode.LTEBand, !direct && widen ? "7fffffffffffffff" : "5");
              assert.equal(scheduler.stateStore.getState().selfHealLockWatch?.settled, true);
            }
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const model of ["H155-381", "H165-383"]) {
    for (const change of ["own", "before", "after", "reselected", "new cell", "own band"] as const) {
      for (const restart of [false, true]) {
        it(`tracks only cells still owned after consecutive locks (${model}, ${change}, restart ${restart})`, async () => {
          const direct = model === "H155-381";
          const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, endpoints: ENDPOINTS, writes: { shared: {} } });
          const fx = fixture({ fetchImpl: cpe.fetchImpl, password: cpe.password });
          const { scheduler, controls, monitor } = fx.core;
          let clock = Date.now();
          const create = () => new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
            now: () => clock, log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
          let heal = create();
          controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const lte = { rat: "LTE", band: 1, arfcn: 300, pci: 211 } as const;
          const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          const manual = { mode: 3, entries: [{ band: 78 }] };
          const freq = cpe.settings.lockFreq;
          try {
            cpe.settings.netMode.LTEBand = "5";
            await monitor.identifyDevice();
            await monitor.refreshTelemetry();
            if (change === "reselected") {
              await controls.lockCell(lte);
              await controls.lockCell(nr);
              if (!direct) {
                assert.equal(freq.lte.mode, 0);
                assert.equal(scheduler.stateStore.getState().selfHealLockWatch?.guardedCells?.LTE, undefined);
                freq.lte = { mode: 2, entries: [{ band: 1, freq: 300, pci: 211 }] };
              }
            } else {
              await controls.lockCell(nr);
              await controls.lockCell(lte);
              if (change === "before") freq.nr = structuredClone(manual);
              if (change === "own" || change === "new cell") {
                if (change === "new cell") freq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] };
                await controls.lockCell({ ...lte, pci: 142 });
              } else {
                await controls.lockBands({ lteBands: [3] });
                if (change === "after") freq.nr = structuredClone(manual);
              }
            }
            const lock = controls.getPersistedLockState();
            cpe.setConnectionStatus("902");
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            if (restart) {
              await heal.stop();
              clock = Date.parse(lock.updatedAtIso) + 60_000;
              heal = create();
              heal.start();
            }
            const count = posts(cpe).length;
            for (const sec of [120, 150, 180]) {
              clock = Date.parse(lock.updatedAtIso) + sec * 1000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            }
            if (change === "new cell" || (change === "reselected" && !direct)) {
              assert.equal(posts(cpe).length, count);
              assert.equal((change === "new cell" ? freq.nr : freq.lte)?.entries[0]?.pci, 211);
            } else if (change === "before" || change === "after") {
              assert.deepEqual(freq.nr, manual);
              if (change === "before") {
                assert.equal(direct ? freq.lte.mode : cpe.settings.netMode.LTEBand, direct ? 0 : "5");
                assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
              } else assert.equal(posts(cpe).length, count);
            } else {
              assert.deepEqual([freq.lte.mode, freq.nr?.mode], [0, 0]);
              assert.ok(fx.alerts.some(a => a.code === "LOCK_ROLLED_BACK"));
            }
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  it("honors a new LTE mask between locks on h155", async () => {
    const { cpe, fx } = await h155();
    const { scheduler, controls, monitor } = fx.core;
    let clock = Date.now();
    const heal = new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
    controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
    try {
      await controls.lockBands({ lteBands: [3] });
      cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 1 }] };
      const lock = await controls.lockBands({ nrBands: [78] });
      cpe.setConnectionStatus("902");
      const snap = await monitor.refreshTelemetry();
      assert.ok(snap);
      clock = Date.parse(lock.updatedAtIso) + 180_000;
      await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
      assert.deepEqual(cpe.settings.lockFreq.lte.entries.map(e => e.band), [1]);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  it("sends a 4G unlock asked for in 5G only: the page leaves lte_info out there only when nobody asked about it", async () => {
    const { cpe, fx } = await h155(MODE_08);
    try {
      cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 1 }] };
      const unlocked = await fx.core.controls.lockBands({ lteBands: "all" });
      assert.deepEqual([unlocked.mode, cpe.settings.lockFreq.lte.mode], ["unlocked", 0]);
      assert.match(cpe.stats.writes.at(-1)?.body ?? "", /<lte_info><lock_mode>0<\/lock_mode>.*<nr_info>/);
    } finally {
      await fx.cleanup();
    }
  });

  it("reads back a cell lock's rollback that keeps a 4G lock with secondary-only bands as written", async () => {
    const { cpe, fx } = await h155();
    try {
      cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 7 }], allBands: "3,7" };
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso);
      assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 7 }], allBands: "3,7" });
      assert.deepEqual(record(fx).at(-1)?.slice(2), ["applied", "match"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a 5G band lock through a 4G cell lock's rollback: only the cell lock comes off", async () => {
    const { cpe, fx } = await h155();
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(cell.updatedAtIso);
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr], [0, { mode: 3, entries: [{ band: 78 }] }]);
      const state = fx.core.controls.getPersistedLockState();
      assert.deepEqual([state.mode, state.lteBands, state.nrBands], ["band_lock", "all", [78]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("rolls a band lock with no setting to write back off whole, whatever the lock state's mode says", async () => {
    const { cpe, fx } = await h155();
    const watched: Array<{ cell?: boolean }> = [];
    fx.core.controls.onExperimentalLock = (change) => watched.push(change);
    try {
      // A 4G cell lock, then a 5G band lock beside it: no setting to write back (the 4G side is a cell lock), and the state reads as a cell lock
      await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([lock.mode, watched.map((w) => w.cell === true)], ["cell_lock", [true, false]]);
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "band");
      assert.equal(cpe.settings.lockFreq.nr?.mode, 0, "the 5G band lock the watch was for comes off");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
    } finally {
      await fx.cleanup();
    }
  });

  it("reads the network mode in its own session: before any poll, a 4G lock in 5G only is refused", async () => {
    const { cpe, fx } = await h155(MODE_08, { poll: false });
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1] }), (err: unknown) => err instanceof CpeControlValidationError && /5G-only/.test(err.message));
      assert.equal(cpe.stats.writes.length, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("takes every lock off in 4G only too: the unlock writes both sides, so nothing stays locked for when the mode changes back", async () => {
    const { cpe, fx } = await h155(MODE_03);
    try {
      await fx.core.controls.lockBands({ lteBands: [1] });
      cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }] };
      const unlocked = await fx.core.controls.unlockAllLocks();
      const body = cpe.stats.writes.at(-1)?.body ?? "";
      assert.ok(body.includes("<lte_info><lock_mode>0</lock_mode>") && body.includes("<nr_info><lock_mode>0</lock_mode>"), body);
      assert.deepEqual([unlocked.mode, cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], ["unlocked", 0, 0]);
    } finally {
      await fx.cleanup();
    }
  });

  for (const full of [true, false]) for (const read of ["7", "7,3", "44", "", "3,7,8"]) {
    it(`checks the copied secondary LTE bands on an NR-only restore (full entries ${full}, reported "${read}")`, async () => {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H155-381", endpoints: ENDPOINTS, writes: { shared: {} } });
      let restoring = false;
      const fx = fixture({ password: cpe.password, fetchImpl: async (input, init) => {
        const response = await cpe.fetchImpl(input, init);
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (restoring && init?.method === "POST" && url.endsWith("/api/net/lock-freq")) cpe.settings.lockFreq.lte.allBands = read;
        return response;
      } });
      const { monitor, controls } = fx.core;
      try {
        assert.ok(await monitor.identifyDevice());
        await monitor.refreshTelemetry();
        cpe.settings.lockFreq.lte = { mode: 3, entries: full ? [{ band: 3 }, { band: 7 }] : [{ band: 7 }], allBands: "3,7" };
        const lock = await controls.lockBands({ nrBands: [78] });
        cpe.setConnectionStatus("902");
        restoring = true;
        const attempt = controls.rollBackLocks(lock.updatedAtIso, { lteMask: null, nrMask: "all" }, "band", () => true, true);
        const matches = read === "7,3" || read === "44" || (full && !read);
        if (matches) assert.equal((await attempt).applied, true);
        else await assert.rejects(attempt, (e: unknown) => e instanceof Error && e.name === "PartialRollbackConflict");
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, matches ? "match" : "mismatch");
        assert.equal(fx.alerts.some(a => a.code === "WRITE_READBACK_MISMATCH"), !matches);
        assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
        assert.equal(cpe.stats.writes.length, 2);
      } finally { await fx.cleanup(); }
    });
  }

  it("saves only NR when the 4G lock names bands beyond its entries (secondary-only bands)", async () => {
    const { cpe, fx } = await h155();
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = ({ saved }) => watched.push(saved);
    try {
      // Locked elsewhere: B7 as the anchor, B3 as a secondary carrier only
      cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 7 }], allBands: "3,7" };
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(watched, [{ lteMask: null, nrMask: "all" }], "a rollback that wrote B7 alone would drop B3");
      assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 7 }], allBands: "3,7" }, "the 4G side is written back whole");
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses to write back a side it cannot read plainly, and records a write the router ignored as a mismatch", async () => {
    const odd = await h155();
    try {
      odd.cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }], allBands: "n78" };
      await assert.rejects(odd.fx.core.controls.lockBands({ lteBands: [1] }), /lock FengSui would not write back; nothing was written/);
      assert.equal(odd.cpe.stats.writes.length, 0);
    } finally {
      await odd.fx.cleanup();
    }
    const deaf = await h155(undefined, { ignore: true });
    try {
      await deaf.fx.core.controls.lockBands({ lteBands: [1] });
      assert.deepEqual(record(deaf.fx).at(-1), ["lock_band", "/api/net/lock-freq", "applied", "mismatch"]);
      assert.equal(deaf.cpe.stats.writes.length, 1, "sent once");
    } finally {
      await deaf.fx.cleanup();
    }
  });
  const allBandsOf = (body: string | undefined, tag: "lte_info" | "nr_info"): string | null =>
    new RegExp(`<${tag}>.*?<all_bands>([^<]*)</all_bands></${tag}>`).exec(body ?? "")?.[1] ?? null;
  const record = (fx: Fixture) => fx.core.scheduler.genericWrites.map((r) => [r.action, r.endpoints.join(" "), r.outcome, r.readback]);

  it("locks, unlocks and rolls back 4G bands in one lock-freq request each, all_bands a decimal list; net-mode is never written", async () => {
    const { cpe, fx } = await h155();
    const watched: unknown[] = [];
    fx.core.controls.onExperimentalLock = ({ saved }) => watched.push(saved);
    try {
      assert.deepEqual(fx.core.scheduler.getStatus().device.lockRats, ["LTE", "NR"]);
      const lock = await fx.core.controls.lockBands({ lteBands: [3, 1] });
      assert.deepEqual([lock.mode, lock.lteBands, lock.nrBands], ["band_lock", [1, 3], []]);
      assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 1 }, { band: 3 }] });
      const first = cpe.stats.writes.at(-1)?.body;
      assert.equal(allBandsOf(first, "lte_info"), "1,3");
      // The 5G side nobody asked about is written back as read
      assert.match(first ?? "", /<nr_info><lock_mode>0<\/lock_mode><freq_infos><\/freq_infos><all_bands><\/all_bands><\/nr_info>/);

      // 5G bands: the 4G lock stays as it was, and the setting from before it is a mask of those bands
      const both = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([both.lteBands, both.nrBands], [[1, 3], [78]]);
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr], [3, { mode: 3, entries: [{ band: 78 }] }]);
      assert.equal(allBandsOf(cpe.stats.writes.at(-1)?.body, "nr_info"), "78");
      assert.deepEqual(watched, [{ lteMask: "7fffffffffffffff" }, { lteMask: "5", nrMask: "all" }]);

      // A cell lock names its band in decimal too
      await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      assert.equal(allBandsOf(cpe.stats.writes.at(-1)?.body, "lte_info"), "3");

      // Still no connection three minutes on: the rollback writes the saved setting back on lock-freq
      await fx.core.controls.lockBands({ lteBands: [1], nrBands: "all" });
      cpe.setConnectionStatus("902");
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "5", nrMask: "20000000000000000000" });
      assert.deepEqual([cpe.settings.lockFreq.lte, cpe.settings.lockFreq.nr], [{ mode: 3, entries: [{ band: 1 }, { band: 3 }] }, { mode: 3, entries: [{ band: 78 }] }]);
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso, { lteMask: "7fffffffffffffff", nrMask: "all" });
      assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], [0, 0]);

      // An LTE-only lock rolled back with no saved setting, and an unlock of every lock: lock-freq alone
      await fx.core.controls.lockBands({ lteBands: [1] });
      await fx.core.controls.rollBackLocks(fx.core.controls.getPersistedLockState().updatedAtIso);
      assert.equal(cpe.settings.lockFreq.lte.mode, 0);
      await fx.core.controls.lockBands({ lteBands: [3] });
      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([unlocked.mode, cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode], ["unlocked", 0, 0]);

      assert.ok(cpe.stats.writes.every((w) => w.path === "/api/net/lock-freq"), JSON.stringify(cpe.stats.writes.map((w) => w.path)));
      assert.ok(record(fx).every(([, endpoints, outcome, readback]) => endpoints === "/api/net/lock-freq" && outcome === "applied" && readback === "match"), JSON.stringify(record(fx)));
    } finally {
      await fx.cleanup();
    }
  });

  it("leaves nr_info out in 4G only, as the router's own page does, and refuses a 5G lock there", async () => {
    const { cpe, fx } = await h155(`<response><NetworkMode>03</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>200000000800800c5</LTEBand></response>`);
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] }), (err: unknown) => err instanceof CpeControlValidationError && /4G-only/.test(err.message));
      await fx.core.controls.lockBands({ lteBands: [1] });
      const body = cpe.stats.writes.at(-1)?.body ?? "";
      assert.ok(body.includes("<lte_info>") && !body.includes("<nr_info>"), body);
      assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 1 }] });
    } finally {
      await fx.cleanup();
    }
  });

  it("leaves lte_info out in 5G only, and refuses a 4G lock there", async () => {
    const { cpe, fx } = await h155(`<response><NetworkMode>08</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>200000000800800c5</LTEBand></response>`);
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1] }), (err: unknown) => err instanceof CpeControlValidationError && /5G-only/.test(err.message));
      await fx.core.controls.lockBands({ nrBands: [78] });
      const body = cpe.stats.writes.at(-1)?.body ?? "";
      assert.ok(body.includes("<nr_info>") && !body.includes("<lte_info>"), body);
      assert.deepEqual(cpe.stats.writes.length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  for (const [model, form, allBands] of [
    ["H165-383", "the decimal list a report confirmed (#71)", "78"],
    [UNCONFIRMED, "the decimal list first, as every model but the H168 series", "78"],
    [MASK_FIRST, "a hexadecimal mask first, as its sibling's one record is the mask", "20000000000000000000"],
  ] as const) it(`writes all_bands on the ${model} as ${form}`, async () => {
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, firmware: "4.4.0.1(H1600SP1C983)", endpoints: ENDPOINTS, writes: { shared: {} } });
    const fx = fixture({ fetchImpl: cpe.fetchImpl, password: cpe.password });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(cpe.stats.writes.map((w) => allBandsOf(w.body, "nr_info")), [allBands], "sent once");
    } finally {
      await fx.cleanup();
    }
  });
});
