import assert from "node:assert/strict";
import path from "node:path";
import { describe, it, mock } from "node:test";
import type { AccessControlSnapshot } from "../src/access-control.ts";
import { type FengSuiCore, createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { type GlobalTelemetrySnapshot, type RouterSettingsSnapshot, verifyLockState } from "../src/cpe-domain.ts";
import { redactAccessControl } from "../src/redact.ts";
import { EphemeralCpeSession } from "../src/protocols/hilink/client.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import {
  type LinkSample, type RedialStatus, REDIAL_SHOWN_MS, REDIAL_WINDOW_MS, SETTING_WRITE_SHOWN_MS,
  acceptedRedial, acceptedWrite, disturbRedial, observeRedial, observeSetting, settingWriteOver, settleRedial, storedRedial, storedWrites,
} from "../src/write-effect.ts";
import { Store } from "../web/src/core/store.ts";
import { mockConnection } from "./helpers/connection.ts";
import { type StrictCpe, type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

type Fault = (p: string, method: string, headers: Headers) => StrictFault | undefined;

function coreOn(cpe: StrictCpe, dir: string): FengSuiCore {
  const core = createFengSuiCore({
    connection: mockConnection(cpe, { requestTimeoutMs: 3000 }),
    stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "write_effect_key" }),
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
    pollIntervalMs: 600_000,
    neighborScanIntervalMs: 600_000,
  });
  core.monitor.init();
  return core;
}

function setup(fault?: Fault) {
  const cpe = createStrictCpe({ fault });
  const dir = tempDir("fengsui-write-effect-");
  const core = coreOn(cpe, dir);
  const pushed: RouterSettingsSnapshot[] = [];
  core.monitor.on("settings", (snap: RouterSettingsSnapshot) => pushed.push(snap));
  return {
    cpe, core, dir, pushed,
    close: async () => {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    },
  };
}

const OK = { body: "<response>OK</response>" };
const WLANDBHO = "/api/wlan/wlandbho";
/** The mock router says OK to this one and changes nothing; FengSui does not read it back on the H168-383. */
const ANTENNA = "/api/device/antenna_set_type";
const recordOf = (snap: RouterSettingsSnapshot | null, setting = "antennaMode") => snap?.writes?.find((w) => w.setting === setting);

describe("what is known of a settings write (rules)", () => {
  const T = 1_000_000;

  it("tells accepted, confirmed, unchanged, different and changed later apart", () => {
    const write = acceptedWrite("mloEnable", false, true, T);
    assert.deepEqual([write.state, write.observed], ["unread", null]);
    const same = observeSetting(write, true, T + 24_000);
    assert.deepEqual([same.state, same.observed, same.observedAtMs], ["unchanged", true, T + 24_000]);
    const late = observeSetting(same, false, T + 60_000);
    assert.equal(late.state, "confirmed", "a setting that took its time");
    const back = observeSetting(late, true, T + 90_000);
    assert.equal(back.state, "changed_later");
    assert.equal(observeSetting(back, true, T + 95_000).state, "changed_later");
    assert.equal(observeSetting(acceptedWrite("mloEnable", false, null, T), true, T + 1).state, "differs", "nothing read before: not called unchanged");
    assert.equal(observeSetting(acceptedWrite("antennaMode", "external", "auto", T), "internal", T + 1).state, "differs");
  });

  it("forgets a failed read once a reading arrives, and drops only judged records in the end", () => {
    const write = acceptedWrite("mloEnable", false, true, T);
    assert.equal("missedRead" in observeSetting({ ...write, missedRead: "failed" }, true, T + 1), false);
    const end = T + SETTING_WRITE_SHOWN_MS + 1;
    assert.equal(settingWriteOver(write, end), false);
    assert.equal(settingWriteOver(observeSetting(write, true, T + 1), end), true);
    assert.equal(settingWriteOver(observeSetting(write, true, T + 1), T + 2), false);
  });
});

describe("what the polls say of a redial (rules)", () => {
  const T = 10_000_000;
  const up = (atMs: number, sessionStartMs: number | null): LinkSample => ({ atMs, wan: "up", sessionStartMs });
  const down = (atMs: number): LinkSample => ({ atMs, wan: "down", sessionStartMs: null });
  const run = (before: LinkSample | null, ...samples: LinkSample[]): RedialStatus => samples.reduce(observeRedial, acceptedRedial("request", T, before));
  const verdict = (s: RedialStatus): unknown[] => [s.effect, s.reason ?? null, s.interruption, s.newSession];

  it("leaves a connection that stayed up unconfirmed: watching at first, then with the reason", () => {
    const before = up(T - 3_000, T - 600_000);
    const polls = [5_000, 25_000, 46_000].map((ms) => up(T + ms, T - 600_000));
    assert.deepEqual(verdict(run(before, ...polls)), ["watching", null, "not_seen", "not_seen"]);
    assert.deepEqual(verdict(run(before, ...polls, up(T + REDIAL_WINDOW_MS, T - 600_500))), ["unconfirmed", "still_connected", "not_seen", "not_seen"]);
  });

  it("does not take a session from shortly before the request for a new one", () => {
    // Begun by a network search 8 s earlier, and seen by the poll before the request
    assert.equal(run(up(T - 2_000, T - 8_000), up(T + 5_000, T - 8_500)).newSession, "not_seen");
    assert.equal(run(null, up(T + 5_000, T - 60_000)).newSession, "not_seen");
  });

  it("confirms an interruption, a new session, or both, and says when the connection was back", () => {
    const before = up(T - 3_000, T - 600_000);
    const cut = run(before, down(T + 4_000));
    assert.deepEqual([...verdict(cut), cut.wan, cut.recoveredAtMs], ["observed", null, "seen", "unknown", "down", null]);
    const back = observeRedial(cut, up(T + 9_000, T + 7_000));
    assert.deepEqual([...verdict(back), back.wan, back.recoveredAtMs], ["observed", null, "seen", "seen", "up", T + 9_000]);
    // The outage fell between two polls: the timer alone tells
    assert.deepEqual(verdict(run(before, up(T + 5_000, T + 3_000))), ["observed", null, "not_seen", "seen"]);
  });

  it("tells a long gap in the polls from a connection that stayed up, and still judges by the first poll after it", () => {
    const none = settleRedial(acceptedRedial("request", T, up(T - 3_000, T - 600_000)), T + REDIAL_WINDOW_MS);
    assert.deepEqual(verdict(none), ["unconfirmed", "no_sample", "unknown", "unknown"]);
    assert.equal(observeRedial(none, up(T + 600_000, T + 8_000)).effect, "observed", "began right after the request");
    assert.deepEqual(verdict(observeRedial(none, up(T + 600_000, T + 500_000))), ["unconfirmed", "no_evidence", "not_seen", "unknown"], "began long after it");
    assert.deepEqual(verdict(observeRedial(none, down(T + 600_000))), ["unconfirmed", "no_evidence", "unknown", "unknown"], "down long after it");
  });

  it("does not count an outage from before the request, nor one another change may have caused", () => {
    const offline = run(down(T - 3_000), down(T + 5_000));
    assert.deepEqual([offline.effect, offline.interruption], ["watching", "already_down"]);
    assert.deepEqual(verdict(observeRedial(offline, up(T + 9_000, T + 6_000))), ["observed", null, "already_down", "seen"]);
    const unknown = run(null, down(T + 5_000));
    assert.equal(unknown.interruption, "unknown");
    const disturbed = disturbRedial(run(up(T - 3_000, T - 600_000), up(T + 5_000, T - 600_000)));
    assert.deepEqual(verdict(observeRedial(disturbed, down(T + 10_000))).slice(0, 2), ["unconfirmed", "other_change"]);
    const seen = run(up(T - 3_000, T - 600_000), down(T + 5_000));
    assert.equal(disturbRedial(seen), seen, "already decided");
  });

  it("does not say it never went down when a poll found it down, and says when it was back", () => {
    const back = run(null, down(T + 5_000), up(T + 10_000, null));
    assert.deepEqual([...verdict(back), back.recoveredAtMs], ["watching", null, "unknown", "unknown", T + 10_000]);
    assert.deepEqual(verdict(settleRedial(back, T + REDIAL_WINDOW_MS)), ["unconfirmed", "no_evidence", "unknown", "unknown"]);
    assert.equal(run(null, up(T + 5_000, null), down(T + 10_000)).interruption, "seen", "up after the request, then down");
    assert.equal(run(null, up(T + 5_000, null), up(T + 10_000, null)).interruption, "not_seen");
  });

  it("reads stored records only in the shape it knows", () => {
    const write = acceptedWrite("mloEnable", false, true, T), redial = acceptedRedial("request", T, up(T - 1_000, null));
    assert.deepEqual(storedWrites([write, null, "x", { ...write, state: "done" }, { ...write, setting: "other" }, { ...write, acceptedAtMs: "1" }]), [write]);
    for (const bad of [undefined, null, {}, "x", 3]) assert.deepEqual(storedWrites(bad), []);
    assert.equal(storedRedial(redial), redial);
    for (const bad of [undefined, null, "x", [], { ...redial, effect: "done" }, { ...redial, before: {} }, { ...redial, requestedAtMs: null }]) assert.equal(storedRedial(bad), null);
  });

  it("ignores polls from before the request and repeated ones, and calls a router without a timer no evidence", () => {
    const start = acceptedRedial("request", T, up(T - 120_000, T - 600_000));
    assert.equal(start.before, null, "too old to go by");
    assert.equal(observeRedial(start, down(T - 1)), start);
    const one = observeRedial(start, up(T + 1_000, null));
    assert.equal(observeRedial(one, up(T + 1_000, null)), one);
    assert.equal(observeRedial(one, up(T + REDIAL_WINDOW_MS, null)).reason, "no_evidence");
  });
});

describe("the H168-383's settings after a write it only said OK to", () => {
  it("keeps the last reading until a new one, calls the old value unchanged, and sends nothing of its own", async () => {
    let code = "0";
    const fx = setup((p, method) => (p === ANTENNA && method === "GET" ? { body: `<response><antennasettype>${code}</antennasettype></response>` } : undefined));
    try {
      // The model is known, so the write does not have to ask for it first
      await fx.core.monitor.refreshTelemetry();
      const first = await fx.core.monitor.refreshSettings();
      assert.deepEqual([first?.antenna.mode, first?.writes], ["auto", undefined]);
      const from = fx.cpe.stats.requests.length;
      const done = await fx.core.controls.setAntennaMode("internal");
      const sent = fx.cpe.stats.requests.slice(from).map((r) => `${r.method} ${r.path}`);
      assert.deepEqual(sent.slice(sent.indexOf("POST /api/user/authentication_login") + 1), [`POST ${ANTENNA}`, "POST /api/user/logout"], "the same requests as ever, no read-back");
      assert.equal(done.mode, "internal", "what was asked for");
      assert.deepEqual(done.writes.map((w) => [w.setting, w.requested, w.before, w.state]), [["antennaMode", "internal", "auto", "unread"]]);
      const cached = fx.core.monitor.getCachedSettings();
      assert.deepEqual([cached?.antenna.mode, cached?.capturedAtMs, recordOf(cached)?.state], ["auto", first?.capturedAtMs, "unread"]);
      assert.equal(fx.pushed.at(-1), cached);

      assert.equal(recordOf(await fx.core.monitor.refreshSettings())?.state, "unchanged");
      assert.equal(recordOf(await fx.core.monitor.refreshSettings())?.state, "unchanged", "however often it is read");
      assert.equal(fx.cpe.count(ANTENNA, "POST"), 1, "never sent again");

      await fx.core.controls.setAntennaMode("internal");
      code = "1";
      const taken = await fx.core.monitor.refreshSettings();
      assert.deepEqual([taken?.antenna.mode, recordOf(taken)?.state], ["internal", "confirmed"]);
      // Changed back on the router's own page
      code = "0";
      assert.equal(recordOf(await fx.core.monitor.refreshSettings())?.state, "changed_later");
    } finally {
      await fx.close();
    }
  });

  it("reads Wi-Fi 7 back in the write's own session, and says so at once", async () => {
    const fx = setup();
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.core.monitor.refreshSettings();
      const from = fx.cpe.stats.requests.length;
      const done = await fx.core.controls.setWifi7Settings({ mloEnable: false });
      const sent = fx.cpe.stats.requests.slice(from).map((r) => `${r.method} ${r.path}`);
      assert.deepEqual(sent.slice(sent.indexOf("POST /api/user/authentication_login") + 1), [`GET ${WLANDBHO}`, `POST ${WLANDBHO}`, `GET ${WLANDBHO}`, "POST /api/user/logout"]);
      assert.equal(fx.cpe.stats.writes.find((w) => w.path === WLANDBHO)?.body, '{"data":{"MloEnable":false}}');
      assert.deepEqual([done.mloEnable, done.dbhoEnable], [false, true]);
      assert.deepEqual(done.writes.map((w) => [w.setting, w.requested, w.before, w.state]), [["mloEnable", false, true, "confirmed"]]);
      assert.deepEqual(fx.core.monitor.getCachedSettings()?.wifi7, { mloEnable: false, dbhoEnable: true });
      assert.deepEqual(fx.core.scheduler.genericWrites.map((w) => [w.action, w.readback]), [["set_wifi7_mlo", "match"]]);
      // Changed back on the router's own page
      fx.cpe.router.wifi = { MloEnable: true, DbhoEnable: true };
      assert.equal(recordOf(await fx.core.monitor.refreshSettings(), "mloEnable")?.state, "changed_later");
    } finally {
      await fx.close();
    }
  });

  it("alerts when the router says yes to Wi-Fi 7 and nothing changes, and leaves the second switch out", async (t) => {
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async () => undefined);
    const fx = setup((p, method) => (p === WLANDBHO && method === "POST" ? { body: '{"errcode":0}' } : undefined));
    try {
      await fx.core.monitor.refreshSettings();
      const done = await fx.core.controls.setWifi7Settings({ mloEnable: false, dbhoEnable: false });
      assert.deepEqual(done.writes.map((w) => [w.setting, w.requested, w.state]), [["mloEnable", false, "unchanged"]]);
      assert.equal(done.dbhoEnable, true, "not sent: the router's own value");
      assert.equal(fx.cpe.count(WLANDBHO, "POST"), 1);
      assert.deepEqual(fx.core.scheduler.stateStore.getState().recentAlerts.map((a) => a.code), ["WRITE_READBACK_MISMATCH"]);
    } finally {
      await fx.close();
    }
  });

  it("follows the antenna and mobile data the same way", async () => {
    const fx = setup();
    try {
      await fx.core.monitor.refreshSettings();
      const antenna = await fx.core.controls.setAntennaMode("internal");
      const data = await fx.core.controls.setMobileData(false);
      assert.deepEqual([antenna.mode, antenna.writes[0]?.state, data.mobileDataEnabled, data.writes[0]?.state], ["internal", "unread", false, "unread"]);
      const cached = fx.core.monitor.getCachedSettings();
      assert.deepEqual([cached?.antenna.mode, cached?.mobileDataEnabled], ["auto", true]);
      const read = await fx.core.monitor.refreshSettings();
      assert.deepEqual([recordOf(read, "antennaMode")?.state, recordOf(read, "mobileDataEnabled")?.state], ["unchanged", "unchanged"]);
    } finally {
      await fx.close();
    }
  });

  it("tells no reading, a failed one and a skipped one apart, and marks someone else's session", async () => {
    let broken = false;
    const fx = setup((p) => (broken && p === "/api/security/upnp" ? "transport" : undefined));
    try {
      await fx.core.monitor.refreshSettings();
      await fx.core.controls.setAntennaMode("internal");
      broken = true;
      await assert.rejects(fx.core.monitor.refreshSettings());
      let record = recordOf(fx.core.monitor.getCachedSettings());
      assert.deepEqual([record?.state, record?.missedRead, record?.otherSession], ["unread", "failed", undefined]);
      broken = false;
      fx.cpe.human.loginSameIp();
      assert.equal(await fx.core.monitor.refreshSettings(), null);
      record = recordOf(fx.core.monitor.getCachedSettings());
      assert.deepEqual([record?.state, record?.missedRead, record?.otherSession], ["unread", "skipped", true]);
      fx.cpe.human.logout();
      record = recordOf(await fx.core.monitor.refreshSettings({ ignoreCooldown: true }));
      assert.deepEqual([record?.state, record?.missedRead, record?.otherSession], ["unchanged", undefined, true]);
    } finally {
      await fx.close();
    }
  });

  it("does not let a read that began before the write judge it", async () => {
    let reading: () => void = () => undefined;
    const began = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const fx = setup((p) => {
      if (p === "/api/security/upnp") reading();
      return undefined;
    });
    try {
      const read = fx.core.monitor.refreshSettings();
      await began;
      await Promise.all([read, fx.core.controls.setAntennaMode("internal")]);
      assert.equal(recordOf(fx.core.monitor.getCachedSettings())?.state, "unread");
      assert.equal(recordOf(await fx.core.monitor.refreshSettings())?.state, "unchanged");
    } finally {
      await fx.close();
    }
  });

  it("keeps the record of a write made before any settings were read for the first read, and only the newest write per setting", async () => {
    const fx = setup();
    try {
      await fx.core.controls.setAntennaMode("internal");
      assert.equal(fx.core.monitor.getCachedSettings(), null);
      assert.equal(fx.pushed.length, 0);
      await fx.core.controls.setAntennaMode("auto");
      const read = await fx.core.monitor.refreshSettings();
      assert.deepEqual(read?.writes?.map((w) => [w.setting, w.requested, w.before, w.state]), [["antennaMode", "auto", null, "confirmed"]]);
    } finally {
      await fx.close();
    }
  });

  it("still withdraws the settings when a security write cannot be read back", async () => {
    let broken = false;
    const fx = setup((p) => (broken && p === "/api/security/nat" ? "transport" : undefined));
    try {
      await fx.core.monitor.refreshSettings();
      await fx.core.controls.setAntennaMode("internal");
      broken = true;
      assert.equal(await fx.core.controls.setSecuritySwitches({ upnpEnabled: true }), null);
      assert.equal(fx.core.monitor.getCachedSettings(), null, "though the failed read had noted itself on the antenna record");
      broken = false;
      assert.equal(recordOf(await fx.core.monitor.refreshSettings())?.state, "unchanged");
    } finally {
      await fx.close();
    }
  });

  it("goes on after a restart, and forgets everything on another router", async () => {
    const fx = setup();
    let again: FengSuiCore | null = null;
    try {
      await fx.core.monitor.refreshSettings();
      await fx.core.controls.setAntennaMode("internal");
      await stopFengSuiCore(fx.core);
      again = coreOn(fx.cpe, fx.dir);
      assert.equal(recordOf(again.monitor.getCachedSettings())?.state, "unread");
      assert.equal(recordOf(await again.monitor.refreshSettings())?.state, "unchanged");
      again.scheduler.emit("device:changed", again.scheduler.device.snapshot());
      assert.equal((await again.monitor.refreshSettings())?.writes, undefined);
    } finally {
      if (again) await stopFengSuiCore(again);
      await fx.close();
    }
  });
});

describe("settings and records stored by an earlier run", () => {
  /** The state as `write` leaves it, opened by a new run. */
  const reopened = async (write: (core: FengSuiCore) => Promise<void>, check: (core: FengSuiCore, cpe: StrictCpe) => Promise<void>): Promise<void> => {
    const fx = setup();
    let again: FengSuiCore | null = null;
    try {
      await write(fx.core);
      await stopFengSuiCore(fx.core);
      again = coreOn(fx.cpe, fx.dir);
      await check(again, fx.cpe);
    } finally {
      if (again) await stopFengSuiCore(again);
      await fx.close();
    }
  };

  // Both stored the values asked for; v1.11.7 named no router revision yet
  for (const [version, revision] of [["v1.11.7", undefined], ["the e2df73aa development build", "a".repeat(64)]] as const) {
    it(`does not show the values ${version} stored without reading them, and asks the router nothing for it`, () => reopened(async (core) => {
      const read = await core.monitor.refreshSettings();
      assert.ok(read);
      const { fromRead: _mark, routerRevision: _revision, writes: _writes, ...plain } = read;
      core.stateStore.update({ latestSettings: { ...plain, ...(revision ? { routerRevision: revision } : {}), wifi7: { mloEnable: false, dbhoEnable: true }, mobileDataEnabled: false } });
    }, async (core, cpe) => {
      const before = cpe.count(WLANDBHO, "GET");
      assert.equal(core.monitor.getCachedSettings(), null);
      assert.equal(cpe.count(WLANDBHO, "GET"), before);
      const { writes } = await core.controls.setMobileData(false);
      assert.equal(writes[0]?.before, null, "nothing read yet: no value to compare with");
      const read = await core.monitor.refreshSettings();
      assert.deepEqual([read?.fromRead, read?.wifi7.mloEnable], [true, true]);
    }));
  }

  it("keeps a snapshot it read itself", () => reopened(async (core) => {
    await core.monitor.refreshSettings();
  }, async (core) => {
    assert.equal(core.monitor.getCachedSettings()?.wifi7.mloEnable, true);
  }));

  it("starts with records in no shape it knows, and counts them as none", () => reopened(async (core) => {
    const settings = await core.monitor.refreshSettings();
    const telemetry = await core.monitor.refreshTelemetry();
    assert.ok(settings && telemetry);
    core.stateStore.update({
      latestSettings: { ...settings, writes: { mloEnable: true } as unknown as RouterSettingsSnapshot["writes"] & object },
      latestTelemetry: { ...telemetry, redial: "sent" as unknown as RedialStatus },
    });
  }, async (core) => {
    assert.equal(core.monitor.getCachedSettings()?.writes, undefined);
    const telemetry = core.monitor.getCachedTelemetry();
    assert.ok(telemetry && !("redial" in telemetry));
  }));

  it("still judges a write after a full start, whose first reads retire the stored settings", () => reopened(async (core) => {
    await core.monitor.refreshSettings();
    await core.controls.setAntennaMode("internal");
    const cached = core.monitor.getCachedSettings();
    assert.ok(cached);
    // Every process names the router by a key of its own
    core.stateStore.update({ latestSettings: { ...cached, routerRevision: "b".repeat(64) } });
  }, async (core) => {
    assert.equal(recordOf(core.monitor.getCachedSettings())?.state, "unread");
    core.monitor.start();
    await core.monitor.refreshTopology();
    assert.equal(core.monitor.getCachedSettings(), null, "retired with the earlier run's revision");
    assert.equal(recordOf(await core.monitor.refreshSettings())?.state, "unchanged");
  }));
});

describe("a redial on the H168-383, by the polls it has anyway", () => {
  const START = Date.parse("2026-11-05T12:00:00Z");
  function redialFixture() {
    const link = { status: "901", seconds: 3_600 };
    const fx = setup((p, _method, headers) => {
      if (p === "/api/monitoring/status" && !headers.get("update-cookie")) return { body: `<response><ConnectionStatus>${link.status}</ConnectionStatus><SignalIcon>4</SignalIcon><SimStatus>1</SimStatus></response>` };
      if (p === "/api/monitoring/traffic-statistics") return { body: `<response><CurrentConnectTime>${link.seconds}</CurrentConnectTime><CurrentDownloadRate>100</CurrentDownloadRate><CurrentUploadRate>100</CurrentUploadRate><TotalUpload>1000</TotalUpload><TotalDownload>9000</TotalDownload></response>` };
      return undefined;
    });
    const pass = (seconds: number): void => {
      mock.timers.tick(seconds * 1000);
      link.seconds += seconds;
    };
    return { ...fx, link, pass };
  }
  const withClock = async (run: () => Promise<void>): Promise<void> => {
    mock.timers.enable({ apis: ["Date"], now: START });
    try {
      await run();
    } finally {
      mock.timers.reset();
    }
  };

  it("answers accepted with nothing seen, sends one command, and ends unconfirmed while the connection stays up", () => withClock(async () => {
    const fx = redialFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      fx.pass(3);
      const done = await fx.core.controls.reconnectCellular();
      assert.deepEqual([done.reconnecting, done.redial.effect, done.redial.samples, done.redial.requestedAtMs], [true, "watching", 0, START + 3_000]);
      assert.equal(fx.core.monitor.getCachedTelemetry()?.redial?.effect, "watching");
      fx.pass(46);
      const poll = await fx.core.monitor.refreshTelemetry();
      assert.deepEqual([poll?.redial?.effect, poll?.redial?.interruption, poll?.redial?.newSession, poll?.redial?.wan], ["watching", "not_seen", "not_seen", "up"]);
      fx.pass(80);
      const last = await fx.core.monitor.refreshTelemetry();
      assert.deepEqual([last?.redial?.effect, last?.redial?.reason], ["unconfirmed", "still_connected"]);
      assert.equal(fx.cpe.count("/api/net/reconnect", "POST"), 1);
      fx.pass(REDIAL_SHOWN_MS / 1000);
      assert.equal((await fx.core.monitor.refreshTelemetry())?.redial, undefined, "not shown for ever");
    } finally {
      await fx.close();
    }
  }));

  it("sees the interruption, then the new session", () => withClock(async () => {
    const fx = redialFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      fx.pass(3);
      await fx.core.controls.reconnectCellular();
      fx.link.status = "902";
      fx.pass(5);
      const cut = (await fx.core.monitor.refreshTelemetry())?.redial;
      assert.deepEqual([cut?.effect, cut?.interruption, cut?.wan, cut?.recoveredAtMs], ["observed", "seen", "down", null]);
      Object.assign(fx.link, { status: "901", seconds: 0 });
      fx.pass(5);
      const back = (await fx.core.monitor.refreshTelemetry())?.redial;
      assert.deepEqual([back?.newSession, back?.wan, back?.recoveredAtMs], ["seen", "up", START + 13_000]);
    } finally {
      await fx.close();
    }
  }));

  it("ends as no sample when no poll gets through, and does not credit it with another change's outage", () => withClock(async () => {
    const fx = redialFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      fx.pass(3);
      await fx.core.controls.reconnectCellular();
      fx.pass(REDIAL_WINDOW_MS / 1000);
      const none = fx.core.monitor.getCachedTelemetry();
      assert.deepEqual([none?.redial?.effect, none?.redial?.reason], ["unconfirmed", "no_sample"]);
      assert.equal(fx.core.monitor.getCachedTelemetry(), none);

      await fx.core.monitor.refreshTelemetry();
      fx.pass(3);
      await fx.core.controls.reconnectCellular();
      await fx.core.controls.setMobileData(false);
      fx.link.status = "902";
      fx.pass(5);
      const redial = (await fx.core.monitor.refreshTelemetry())?.redial;
      assert.deepEqual([redial?.effect, redial?.reason], ["unconfirmed", "other_change"]);
    } finally {
      await fx.close();
    }
  }));

  it("does not take a timer started over by clearing the counters for a new connection", () => withClock(async () => {
    const fx = redialFixture();
    const cleared = (): void => {
      fx.link.seconds = 0;
      fx.core.scheduler.emit("control:audit", { action: "reset_traffic", outcome: "applied", actor: { channel: "web" } });
    };
    try {
      // Cleared after the redial
      await fx.core.monitor.refreshTelemetry();
      fx.pass(3);
      await fx.core.controls.reconnectCellular();
      fx.pass(20);
      cleared();
      fx.pass(5);
      const after = (await fx.core.monitor.refreshTelemetry())?.redial;
      assert.deepEqual([after?.effect, after?.reason], ["unconfirmed", "other_change"]);
      // Cleared before it, with no poll in between
      fx.pass(300);
      fx.link.seconds = 4_000;
      await fx.core.monitor.refreshTelemetry();
      fx.pass(2);
      cleared();
      fx.pass(3);
      await fx.core.controls.reconnectCellular();
      fx.pass(5);
      const before = (await fx.core.monitor.refreshTelemetry())?.redial;
      assert.deepEqual([before?.effect, before?.newSession], ["watching", "not_seen"]);
    } finally {
      await fx.close();
    }
  }));

  it("follows self-healing's redial too, where the connection was down already", () => withClock(async () => {
    const fx = redialFixture();
    try {
      fx.link.status = "902";
      await fx.core.monitor.refreshTelemetry();
      fx.pass(3);
      assert.deepEqual(await fx.core.controls.reconnectWan(), { applied: true });
      Object.assign(fx.link, { status: "901", seconds: 0 });
      fx.pass(5);
      const redial = (await fx.core.monitor.refreshTelemetry())?.redial;
      assert.deepEqual([redial?.source, redial?.interruption, redial?.newSession, redial?.effect], ["self_heal", "already_down", "seen", "observed"]);
    } finally {
      await fx.close();
    }
  }));
});

describe("the H168-383's cellular writes, by their own read-back", () => {
  const CONNECTION = "/api/dialup/connection", MODE = "/api/net/net-mode", REGISTER = "/api/net/register";
  function cellularFixture(fault?: Fault) {
    const cpe = createStrictCpe({ cellular: true, fault });
    const dir = tempDir("fengsui-write-effect-");
    const core = coreOn(cpe, dir);
    const applied: string[] = [];
    const checks: unknown[] = [];
    const alerts: string[] = [];
    const messages: string[] = [];
    const watched: unknown[] = [];
    core.scheduler.on("control:applied", (event: { summaryEn: string; check?: { readback: string } }) => {
      applied.push(event.summaryEn);
      checks.push(event.check?.readback);
    });
    core.scheduler.on("alert", (alert: { code: string; messageZh: string; messageEn: string }) => {
      alerts.push(alert.code);
      messages.push(alert.messageZh, alert.messageEn);
    });
    core.controls.onLinkChange = (notice) => watched.push(notice.change);
    return {
      cpe, core, applied, checks, alerts, messages, watched,
      close: async () => {
        await stopFengSuiCore(core);
        removeTempDir(dir);
      },
    };
  }
  const confirm = { confirm: true } as const;

  it("answers with the roaming switch read back, not the one asked for, and says so", async () => {
    const fx = cellularFixture((p, method) => (p === CONNECTION && method === "POST" ? OK : undefined));
    try {
      await fx.core.monitor.refreshTelemetry();
      const before = (await fx.core.monitor.refreshCellular({ ignoreCooldown: true }))?.dataRoaming;
      assert.equal(before, false);
      const done = await fx.core.controls.setRoaming(true, confirm);
      assert.deepEqual([done.dataRoaming, done.write.requested, done.write.state], [false, true, "unchanged"]);
      assert.equal(fx.core.monitor.getCachedCellular()?.dataRoaming, false);
      assert.match(fx.applied.at(-1) ?? "", /reads? back/i);
      assert.equal(fx.checks.at(-1), "mismatch", "the console shows it as a warning");
      assert.deepEqual(fx.alerts, ["WRITE_READBACK_MISMATCH"]);
      // The alert points to the recent writes under FengSui settings → Device: a verified write that reads itself back is there too
      assert.deepEqual(fx.core.scheduler.genericWrites.map((w) => [w.action, w.model, w.outcome, w.readback]), [["set_roaming", "H168-383", "applied", "mismatch"]]);
      assert.equal(fx.cpe.count(CONNECTION, "POST"), 1);
    } finally {
      await fx.close();
    }
  });

  it("moves only the roaming switch's reading time, not that of the settings it did not read again", async () => {
    const fx = cellularFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      const read = await fx.core.monitor.refreshCellular({ ignoreCooldown: true });
      assert.ok(read);
      assert.equal("readAtMs" in read, false, "one read: one time");
      const start = Date.now();
      await fx.core.controls.setRoaming(true, confirm);
      const after = fx.core.monitor.getCachedCellular();
      assert.deepEqual([after?.dataRoaming, after?.capturedAtMs, after?.capturedAtIso], [true, read.capturedAtMs, read.capturedAtIso]);
      assert.ok((after?.readAtMs?.dataRoaming ?? 0) >= start);
      const again = await fx.core.monitor.refreshCellular({ ignoreCooldown: true });
      assert.equal(again?.readAtMs, undefined, "a whole read settles them all again");
    } finally {
      await fx.close();
    }
  });

  it("calls a roaming switch it could not read back unread, and leaves the last reading", async () => {
    let written = false;
    const fx = cellularFixture((p, method) => {
      if (p !== CONNECTION) return undefined;
      if (method === "POST") written = true;
      return written && method === "GET" ? "transport" : undefined;
    });
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.core.monitor.refreshCellular({ ignoreCooldown: true });
      const done = await fx.core.controls.setRoaming(true, confirm);
      assert.deepEqual([done.write.state, done.write.missedRead, done.write.observed], ["unread", "failed", null]);
      assert.equal(fx.core.monitor.getCachedCellular()?.dataRoaming, false);
      assert.equal(fx.checks.at(-1), "unknown", "not a plain success in the console");
      assert.deepEqual(fx.alerts, [], "not known is no mismatch");
    } finally {
      await fx.close();
    }
  });

  it("says so when the read-back matches", async () => {
    const fx = cellularFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      const done = await fx.core.controls.setNetworkMode("lte", confirm);
      assert.equal(done.readback, "match");
      assert.deepEqual(fx.watched, [{ kind: "network_mode", previous: "auto" }]);
      assert.match(fx.applied.at(-1) ?? "", / \(read back: matches\)$/);
      assert.equal(fx.checks.at(-1), undefined);
      assert.deepEqual(fx.alerts, []);
      // The same mode again: the way back to "auto" stays the one watched
      await fx.core.controls.setNetworkMode("lte", confirm);
      assert.equal(fx.watched.length, 1);
      assert.equal(fx.cpe.count(MODE, "POST"), 2);
    } finally {
      await fx.close();
    }
  });

  it("does not call a setting put back that still reads otherwise", async () => {
    let offline = false;
    const fx = cellularFixture((p, method, headers) => {
      if (offline && p === "/api/monitoring/status" && !headers.get("update-cookie")) return { body: "<response><ConnectionStatus>902</ConnectionStatus><SimStatus>1</SimStatus></response>" };
      return p === REGISTER && method === "POST" ? OK : undefined;
    });
    try {
      await fx.core.monitor.refreshTelemetry();
      offline = true;
      assert.deepEqual(await fx.core.controls.revertLinkChange({ kind: "operator", previous: { mode: "manual", plmn: "27202", rat: null } }), { applied: true, readback: "mismatch" });
      assert.deepEqual(fx.alerts, ["WRITE_READBACK_MISMATCH"]);
      // Alerts also leave the house: which write and why, never the value
      assert.equal(fx.messages.length, 2);
      for (const message of fx.messages) {
        assert.match(message, /auto_restore_operator/);
        assert.doesNotMatch(message, /27202/);
      }
    } finally {
      await fx.close();
    }
  });
});

describe("the H168-383's 5G lock after a 4G cell lock that does not name it", () => {
  const CELL = { rat: "LTE", band: 3, arfcn: 1850, pci: 142 } as const;

  it("keeps the 5G bands on record as not known, until a request names them", async () => {
    const fx = setup();
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      const state = await fx.core.controls.lockCell(CELL);
      assert.deepEqual([state.mode, state.lteBands, state.nrBands, state.cellLock?.rat], ["cell_lock", [3], [78], "LTE"]);
      const body = fx.cpe.stats.writes.at(-1)?.body ?? "";
      assert.ok(body.includes("<lte_info>") && !body.includes("<nr_info>"), "the request is the one it always was");
      const poll = { rf: { ratCode: "LTE", pccBand: "B3", earfcnRaw: "DL:1850", pci: 142, caCarriers: [], lteScc: [], nrScc: [] }, bandConfig: { lteBandHex: "", activeLteBands: [] }, capturedAtMs: Date.now() + 600_000, capturedAtIso: "2026-11-05T12:00:00.000Z" } as unknown as GlobalTelemetrySnapshot;
      assert.equal(verifyLockState(state, poll).status, "unknown");
      assert.equal(verifyLockState({ ...state, nrBands: [] }, poll).status, "consistent", "nothing else is open");
      assert.deepEqual((await fx.core.controls.lockCell(CELL)).nrBands, [78], "a second 4G cell lock settles nothing");
      assert.deepEqual((await fx.core.controls.lockBands({ nrBands: "all" })).nrBands, []);
    } finally {
      await fx.close();
    }
  });

  it("records no 5G lock where there was none, or once everything was unlocked", async () => {
    const fx = setup();
    try {
      assert.deepEqual((await fx.core.controls.lockCell(CELL)).nrBands, []);
      await fx.core.controls.lockBands({ nrBands: [78] });
      await fx.core.controls.unlockAllLocks();
      assert.deepEqual((await fx.core.controls.lockCell(CELL)).nrBands, []);
    } finally {
      await fx.close();
    }
  });
});

describe("when each part of the access control settings was read", () => {
  const T = Date.parse("2026-11-05T12:00:00Z");
  const snapshot = (): AccessControlSnapshot => ({
    capturedAtMs: T, capturedAtIso: new Date(T).toISOString(),
    wifiMacFilter: { mode: "off", allowList: [], denyList: [] }, timeRules: { supported: true, maxRules: 16, rules: [] },
    firewallMacFilter: { policy: "deny", mainSwitch: true, macFilterSwitch: true, entries: [] },
  }) as unknown as AccessControlSnapshot;

  it("moves only the part a write read back, keeps the others, and drops one that cannot be read", async () => {
    mock.timers.enable({ apis: ["Date"], now: T });
    const fx = setup();
    try {
      const { monitor, stateStore } = fx.core;
      const base = snapshot();
      stateStore.update({ latestAccessControl: base });
      const read = () => monitor.getCachedAccessControl()?.readAtMs;
      mock.timers.tick(60_000);
      monitor.patchCachedAccessControl({ wifiMacFilter: base.wifiMacFilter });
      assert.deepEqual(read(), { wifi: T + 60_000, timeRules: T, firewall: T });
      assert.equal(monitor.getCachedAccessControl()?.capturedAtMs, T + 60_000, "as before");
      mock.timers.tick(60_000);
      monitor.patchCachedAccessControl({ firewallHistory: [], firewallNotes: [] });
      assert.deepEqual(read(), { wifi: T + 60_000, timeRules: T, firewall: T }, "FengSui's own notes are no reading");
      monitor.patchCachedAccessControl({ timeRules: base.timeRules }, true);
      assert.equal(read()?.timeRules, T, "not read back");
      monitor.patchCachedAccessControl({ timeRules: base.timeRules });
      assert.deepEqual(read(), { wifi: T + 60_000, timeRules: T + 120_000, firewall: T });
      monitor.patchCachedAccessControl({ firewallMacFilter: null });
      monitor.patchCachedAccessControl({ wifiMacFilter: base.wifiMacFilter, wifiUnavailable: true });
      assert.deepEqual(read(), { timeRules: T + 120_000 });
      assert.deepEqual(redactAccessControl(monitor.getCachedAccessControl()!).readAtMs, read(), "times pass the redaction as they are");
    } finally {
      await fx.close();
      mock.timers.reset();
    }
  });
});

describe("a settings write's reply in the console", () => {
  const settings = (capturedAtMs: number): RouterSettingsSnapshot => ({
    capturedAtMs, wifi7: { mloEnable: true, dbhoEnable: true }, antenna: { mode: "auto", rawCode: "0", antenna1Inserted: false, antenna2Inserted: false }, mobileDataEnabled: true,
  }) as RouterSettingsSnapshot;
  const write = acceptedWrite("mloEnable", false, true, 100);

  it("adds the record and leaves the switch at the value read", () => {
    const store = new Store();
    store.update({ settings: settings(50) }, ["settings"]);
    store.noteSettingWrites(store.state, [write]);
    assert.equal(store.state.settings?.wifi7.mloEnable, true);
    assert.deepEqual(store.state.settings?.writes, [write]);
    store.noteSettingWrites(store.state, [observeSetting(acceptedWrite("antennaMode", "external", "auto", 110), "external", 110), observeSetting(acceptedWrite("mobileDataEnabled", false, true, 120), false, 120)]);
    assert.deepEqual([store.state.settings?.antenna.mode, store.state.settings?.mobileDataEnabled, store.state.settings?.writes?.length], ["external", false, 3], "values the write's own session read back");
  });

  it("changes nothing when it comes after a newer record or reading, or for another router", () => {
    const store = new Store();
    const known = { ...settings(50), writes: [observeSetting(write, false, 105)] };
    store.update({ settings: known }, ["settings"]);
    store.noteSettingWrites(store.state, [write]);
    assert.equal(store.state.settings, known);
    const newer = settings(200);
    store.update({ settings: newer }, ["settings"]);
    store.noteSettingWrites(store.state, [write]);
    assert.equal(store.state.settings, newer);
    const before = store.state;
    const other = settings(60);
    store.update({ settings: other, routerEpoch: before.routerEpoch + 1 }, ["settings"]);
    store.noteSettingWrites(before, [write]);
    assert.equal(store.state.settings, other);
  });
});
