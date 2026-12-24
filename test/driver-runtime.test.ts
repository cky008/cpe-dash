import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { runAsActor } from "../src/audit-log.ts";
import { CpeControlValidationError } from "../src/control-error.ts";
import type { SavedBandSetting } from "../src/cpe-controls.ts";
import type { PersistedLockState } from "../src/cpe-domain.ts";
import { readDriverBandLockTarget, readDriverCellLockTarget } from "../src/control-input.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { DeviceAccess, type DeviceAccessSnapshot, newWriteCheck } from "../src/device-access.ts";
import { bandsToHex } from "../src/drivers/bands.ts";
import { FengSuiMcpServer, type JsonRpcSuccessResponse } from "../src/mcp-server.ts";
import { ROUTER_FAMILY_FACTS, type RouterFamily } from "../src/router-family.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { CircuitBreakerOpenError, ConnectionChangedError, type ControlAppliedEvent, type ControlAuditEvent, DeviceReadOnlyError, DeviceWriteDisabledError } from "../src/scheduler.ts";
import { SELF_HEAL_RETRY_MS, WanSelfHeal } from "../src/self-heal.ts";
import { type AlertEventRecord, EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { LanRouterMock } from "./helpers/lan-router.ts";
import { FIBERHOME_PASSWORD, FIBERHOME_URL, fiberhomeRouter } from "./helpers/fiberhome-router.ts";
import { PINSU_PASSWORD, PINSU_URL, pinsuRouter } from "./helpers/pinsu-router.ts";
import { NRADIO_PASSWORD, NRADIO_URL, nradioRouter as nradioModule } from "./helpers/nradio-router.ts";
import { OPENWRT_PASSWORD, type OpenwrtRouterOptions, openwrtRouter } from "./helpers/openwrt-router.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";
import { TPLINK_PASSWORD, TPLINK_URL, tplinkRouter } from "./helpers/tplink-router.ts";
import { TOZED_PASSWORD, TOZED_URL, tozedRouter } from "./helpers/tozed-router.ts";
import { ZTE_PASSWORD, zteRouter } from "./helpers/zte-goform-router.ts";
import { passLanWaits } from "./helpers/lan-waits.ts";
import { ZWRT_PASSWORD, zwrtRouter } from "./helpers/zte-zwrt-router.ts";

// Nothing in this file waits for a setting to show
passLanWaits();

/**
 * A router of a driver family in the running daemon: the scheduler's queue, gate, breaker and
 * bookkeeping drive the family's driver, the monitor and the controls go through it, and the HiLink
 * client never opens a session on it (the mock refuses anything but ubus). Mocks only, no network.
 */

interface RuntimeOptions extends OpenwrtRouterOptions {
  family?: RouterFamily;
  url?: string;
  username?: string;
  password?: string;
  /** Another router than the OpenWrt one (the NRadio mock with counters). */
  fetchImpl?: typeof fetch;
  dir?: string;
}

function runtimeFixture(opts: RuntimeOptions = {}) {
  const router = openwrtRouter(opts);
  const dir = opts.dir ?? tempDir("fengsui-driver-rt-");
  const stateStore = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "driver_key" });
  const core = createFengSuiCore({
    // The scheduler builds the family's own client from this: no HiLink client exists on a driver family
    connection: mockConnection({ password: opts.password ?? OPENWRT_PASSWORD, fetchImpl: opts.fetchImpl ?? router.mock.fetchImpl }, { cpeUrl: opts.url ?? "http://192.168.1.1", cpeUsername: opts.username ?? "root", requestTimeoutMs: 2000 }),
    stateStore,
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
    family: opts.family ?? "openwrt",
    pollIntervalMs: 600_000,
    neighborScanIntervalMs: 600_000,
  });
  core.monitor.init();
  const audits: ControlAuditEvent[] = [];
  const applied: ControlAppliedEvent[] = [];
  core.scheduler.on("control:audit", (event: ControlAuditEvent) => audits.push(event));
  core.scheduler.on("control:applied", (event: ControlAppliedEvent) => applied.push(event));
  const logins = (): number => router.calls.filter((c) => c.object === "session" && c.method === "login").length;
  const destroys = (): number => router.calls.filter((c) => c.object === "session" && c.method === "destroy").length;
  return {
    ...router,
    core,
    stateStore,
    audits,
    applied,
    logins,
    destroys,
    /** Every request the router saw was a ubus call (no HiLink request leaked). */
    onlyUbus: (): boolean => router.mock.requests.every((r) => r.method === "POST" && r.path === "/ubus"),
    cleanup: async (keepDir = false) => {
      await stopFengSuiCore(core);
      if (!keepDir) removeTempDir(dir);
    },
  };
}

/** Every call a zWRT router's 5G band lock goes out with: a router that refuses it refuses them all. */
const NR_BAND_WRITES = "zte_nwinfo_api.nwinfo_set_nrbandlock,zte_nwinfo_api.nwinfo_set_sa_bandlock";

/** The gate's part of the status. */
const gateOf = ({ model, verification, confirmed, writes }: DeviceAccessSnapshot) => ({ model, verification, confirmed, writes });

const OPENWRT = { url: "http://192.168.1.1", username: "root", password: OPENWRT_PASSWORD };

describe("driver runtime: reads", () => {
  it("polls telemetry and neighbours through the driver, in the HiLink snapshot shapes, and skips what the family does not read", async () => {
    const fx = runtimeFixture();
    try {
      assert.equal(fx.core.scheduler.driver.family, "openwrt");
      assert.equal(fx.core.scheduler.driver.hasVerifiedModel, false);
      assert.equal(fx.core.scheduler.getFamily(), "openwrt");
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.ok(snap);
      assert.equal(snap.device.deviceName, "RM520N-GL");
      assert.equal(snap.device.softwareVersion, "RM520NGLAAR01A07M4G");
      assert.equal(snap.rf.ratCode, "SA");
      assert.equal(snap.rf.pccBand, "N78");
      assert.equal(snap.rf.nrRsrpDbm, -82);
      assert.equal(snap.rf.nrArfcnRaw, "627264");
      assert.equal(snap.rf.caComponentCount, 2);
      assert.equal(snap.thermal.temperatureCelsius, 46);
      assert.ok(snap.unavailable?.includes("traffic"), "no counters on this module: no made-up zero");
      assert.equal(fx.core.monitor.getCachedTelemetry()?.capturedAtMs, snap.capturedAtMs);

      const status = fx.core.scheduler.getStatus();
      assert.deepEqual(gateOf(status.device), { model: "RM520N-GL", verification: "unverified-model", confirmed: true, writes: "experimental" });
      assert.equal(status.mode, "idle");
      assert.equal(status.totalSessionsCompleted, 1, "the driver's sessions are the live connection's");
      assert.equal(status.device.reads.telemetry.state, "available");
      assert.equal(status.device.reads.neighbors.state, "unknown");
      // Connected devices are on record for this family (LuCI's lease list), router settings and access control are not
      assert.deepEqual(status.device.reads.topology, { state: "unknown", code: null });
      for (const section of ["settings", "accessControl"] as const) {
        assert.deepEqual(status.device.reads[section], { state: "unavailable", code: null }, section);
      }
      // SMS is on record for this family; this fixture's poll does not carry its counts
      assert.deepEqual(status.device.reads.sms, { state: "unknown", code: null });

      const neighbours = await fx.core.monitor.refreshNeighbors();
      assert.ok(neighbours);
      assert.equal(neighbours.totalCount, 2);
      assert.equal(neighbours.nrNeighbors[0]?.pci, 145);
      assert.equal(neighbours.lteNeighbors[0]?.pci, 211);
      assert.equal(neighbours.lteNeighbors[0]?.sinrDb, 0);
      assert.equal(fx.core.monitor.getCachedNeighbors()?.totalCount, 2);
      assert.equal(fx.core.scheduler.getStatus().device.reads.neighbors.state, "available");

      // Sections the family does not document read nothing and open no session
      const before = fx.logins();
      assert.equal(await fx.core.monitor.refreshSettings(), null);
      assert.equal(await fx.core.monitor.refreshAccessControl(), null);
      assert.equal(fx.logins(), before);
      // The device list is on record (LuCI's leases); a router without LuCI says so once, and the sweep then leaves it out
      assert.equal(await fx.core.monitor.refreshTopology(), null);
      assert.equal(fx.logins(), before + 1);
      assert.equal(fx.core.scheduler.getStatus().device.reads.topology.state, "unavailable");
      assert.equal(fx.logins(), fx.destroys(), "every session logged out");
      await assert.rejects(fx.core.scheduler.probeLoginState(), CpeControlValidationError);
      await assert.rejects(fx.core.scheduler.probePublic("/api/monitoring/check-notifications"), CpeControlValidationError);
      assert.ok(fx.onlyUbus(), "no HiLink request reached the router");
    } finally {
      await fx.cleanup();
    }
  });

  it("identifies the router through the driver, at start and in the console's connection test", async () => {
    const fx = runtimeFixture();
    try {
      const probe = await fx.core.monitor.identifyDevice();
      assert.ok(probe);
      assert.equal(probe.identity.model, "RM520N-GL");
      assert.equal(probe.identity.softwareVersion, "RM520NGLAAR01A07M4G");
      assert.equal(probe.identity.loginScheme, "unknown");
      assert.equal(probe.origin, "startup");
      assert.deepEqual(probe.endpoints, []);
      assert.equal(fx.core.monitor.getDeviceProbe()?.identity.model, "RM520N-GL");
      assert.deepEqual(gateOf(fx.core.scheduler.getStatus().device), { model: "RM520N-GL", verification: "unverified-model", confirmed: true, writes: "experimental" });

      const test = await fx.core.scheduler.testConnectionDetailed({ ...OPENWRT, family: "openwrt" });
      assert.equal(test.result.ok, true);
      assert.equal(test.result.ok && test.result.model, "RM520N-GL");
      assert.equal(test.probe?.identity.model, "RM520N-GL");
      assert.equal(test.probe?.origin, "connection-test");
      assert.equal(fx.logins(), fx.destroys());
      assert.ok(fx.onlyUbus());
    } finally {
      await fx.cleanup();
    }
  });

  it("latches the breaker on a wrong password like HiLink's, persists it, and clears it with the right password only", async () => {
    const dir = tempDir("fengsui-driver-rt-");
    const fx = runtimeFixture({ password: "the_wrong_password", dir });
    try {
      await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CircuitBreakerOpenError && err.code === "108006");
      const status = fx.core.scheduler.getStatus();
      assert.equal(status.mode, "circuit_tripped");
      assert.equal(status.circuitBreaker.code, "108006");
      assert.ok(fx.core.scheduler.getRecentAlerts().some((a) => a.code === "CIRCUIT_108006"));
      const logins = fx.logins();
      assert.equal(await fx.core.monitor.refreshTelemetry(), null, "latched: no further attempt");
      await assert.rejects(fx.core.controls.unlockAllLocks(), CircuitBreakerOpenError);
      assert.equal(fx.logins(), logins, "no password went out while latched");
      assert.deepEqual(fx.audits.map((a) => [a.action, a.outcome]), [["unlock_rf_locks", "refused"]]);
      await assert.rejects(fx.core.scheduler.reloadCredentialsAndResetBreaker("the_wrong_password", "root"), CpeControlValidationError);
    } finally {
      await fx.cleanup(true);
    }
    // The latch survives a restart on the same password
    const again = runtimeFixture({ password: "the_wrong_password", dir });
    try {
      assert.equal(again.core.scheduler.getStatus().mode, "circuit_tripped");
      assert.equal(await again.core.monitor.refreshTelemetry(), null);
      assert.equal(again.logins(), 0);
      const cleared = await again.core.scheduler.reloadCredentialsAndResetBreaker(OPENWRT_PASSWORD, "root");
      assert.equal(cleared.tripped, false);
      assert.ok(await again.core.monitor.refreshTelemetry(), "the right password gets in");
      assert.ok(again.onlyUbus());
    } finally {
      await again.cleanup();
    }
  });
});

describe("driver runtime: the connection in use", () => {
  it("keeps its connection for the same brand: new credentials clear the breaker, its counters carry on", async () => {
    const fx = runtimeFixture();
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry());
      assert.equal(fx.core.scheduler.getStatus().totalSessionsCompleted, 1);
      // A password the router will refuse, then the right one again: the same connection throughout
      await fx.core.scheduler.reloadCredentialsAndResetBreaker("the_wrong_password", "root");
      await assert.rejects(fx.core.monitor.refreshTelemetry(), CircuitBreakerOpenError);
      const cleared = await fx.core.scheduler.reloadCredentialsAndResetBreaker(OPENWRT_PASSWORD, "root");
      assert.equal(cleared.tripped, false, "new credentials clear the latch of the old ones");
      assert.ok(await fx.core.monitor.refreshTelemetry());
      assert.equal(fx.core.scheduler.getStatus().totalSessionsCompleted, 2, "the sessions before the reload still count");
      // A connection saved for the same brand points the same connection at it
      await fx.core.scheduler.applyConnection({ ...OPENWRT, family: "openwrt" });
      assert.equal(fx.core.scheduler.getStatus().totalSessionsCompleted, 2);
      assert.equal(fx.core.scheduler.getStatus().device.confirmed, false, "possibly another router: its model is confirmed again");
      assert.deepEqual(fx.core.scheduler.knownLogin, { loginScheme: null, eccSigned: false }, "a brand that logs in one way only learns nothing");
      assert.ok(fx.onlyUbus());
    } finally {
      await fx.cleanup();
    }
  });

  it("switches to another brand's connection only between two sessions", async () => {
    const fx = runtimeFixture();
    try {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const reading = fx.core.scheduler.read(async () => {
        await held;
        return "read";
      });
      for (let i = 0; i < 200 && fx.logins() === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(fx.logins(), 1, "a session of the OpenWrt connection is running");
      const switching = fx.core.scheduler.reloadCredentialsAndResetBreaker(OPENWRT_PASSWORD, "root", "huawei");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(fx.core.scheduler.driver.family, "openwrt", "the brand of the session that is running, until it ends");
      assert.equal(fx.destroys(), 0);
      release();
      assert.equal(await reading, "read");
      await switching;
      assert.equal(fx.destroys(), 1, "logged out before the other brand took over");
      assert.equal(fx.core.scheduler.driver.family, "huawei");
      assert.equal(fx.core.scheduler.getStatus().totalSessionsCompleted, 0, "another connection, with counters of its own");
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses a write that waited while another brand's connection took over, and sends nothing to either router", async () => {
    const fx = runtimeFixture();
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry(), "the model is seen: a write needs no session of its own to learn it");
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const reading = fx.core.scheduler.read(async () => {
        await held;
        return "read";
      });
      for (let i = 0; i < 200 && fx.logins() === 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(fx.logins(), 2, "a session of the OpenWrt connection is running");
      // Behind that session: the switch to another brand, then a band lock that was checked against OpenWrt's bounds
      const switching = fx.core.scheduler.reloadCredentialsAndResetBreaker(OPENWRT_PASSWORD, "root", "huawei");
      const writing = runAsActor({ channel: "web" }, () => fx.core.controls.lockBands({ lteBands: [1, 3] }));
      const refused = assert.rejects(writing, (err: unknown) => {
        assert.ok(err instanceof ConnectionChangedError, String(err));
        assert.equal(err.statusCode, 409);
        assert.match(err.messageEn, /connection changed while this change was waiting.*Nothing was sent/);
        assert.match(err.messageZh, /什么都没有发送/);
        return true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      assert.equal(await reading, "read");
      await switching;
      await refused;
      assert.equal(fx.core.scheduler.driver.family, "huawei");
      assert.equal(fx.logins(), 2, "no session was opened on the router the write was meant for");
      assert.ok(fx.onlyUbus(), "and no request of the other brand went out for it");
      assert.equal(fx.applied.length, 0);
      const audit = fx.audits.at(-1);
      assert.deepEqual([audit?.action, audit?.outcome], ["lock_band", "refused"], "audited as refused, not as a failure of the router");
      assert.equal(fx.core.scheduler.getStatus().mode, "idle", "a refusal says nothing about whether the router is reachable");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
    } finally {
      await fx.cleanup();
    }
  });

  it("still runs a write that waited while the same brand's connection was saved again", async () => {
    const fx = runtimeFixture();
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry());
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const reading = fx.core.scheduler.read(async () => {
        await held;
        return "read";
      });
      for (let i = 0; i < 200 && fx.logins() === 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const saving = fx.core.scheduler.applyConnection({ ...OPENWRT, family: "openwrt" });
      const writing = fx.core.controls.lockBands({ lteBands: [1, 3] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      assert.equal(await reading, "read");
      await saving;
      // The same connection, pointed at the saved router: the write confirms the model in its own session, then writes
      assert.equal((await writing).mode, "band_lock");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "band_lock");
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses a write that waited while the same brand's connection was pointed at another address: it was meant for the earlier router", async () => {
    const fx = runtimeFixture();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry());
      const reading = fx.core.scheduler.read(async () => {
        await held;
        return "read";
      });
      for (let i = 0; i < 200 && fx.logins() === 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      // Behind that session: another address is saved (the mock answers there too, as that router would), then a band lock asked of the earlier one
      const saving = fx.core.scheduler.applyConnection({ ...OPENWRT, url: "http://192.168.2.1", family: "openwrt" });
      const writing = runAsActor({ channel: "web" }, () => fx.core.controls.lockBands({ lteBands: [1, 3] }));
      const refused = assert.rejects(writing, ConnectionChangedError);
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      assert.equal(await reading, "read");
      await saving;
      await refused;
      assert.equal(fx.logins(), 2, "no session was opened for it on the router now connected");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
      assert.equal(fx.applied.length, 0);
      const audit = fx.audits.at(-1);
      assert.deepEqual([audit?.action, audit?.outcome], ["lock_band", "refused"]);
      // Asked now, of the router now connected, it runs
      assert.equal((await fx.core.controls.lockBands({ lteBands: [1, 3] })).mode, "band_lock");
    } finally {
      release();
      await fx.cleanup();
    }
  });

  it("switches the brand at the address the connection has when the switch runs, not the one it had when it was asked for", async () => {
    // Every request's host, on a router that answers at whatever address it is asked
    const hosts: string[] = [];
    const answering = openwrtRouter();
    const fx = runtimeFixture({
      fetchImpl: async (input, init) => {
        hosts.push(new URL(String(input)).host);
        return await answering.mock.fetchImpl(input, init);
      },
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry());
      assert.deepEqual([...new Set(hosts)], ["192.168.1.1"]);
      const reading = fx.core.scheduler.read(async () => {
        await held;
        return "read";
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      // Behind that session: another address is saved, then the brand is switched (a breaker reset that carries the saved brand)
      const saving = fx.core.scheduler.applyConnection({ ...OPENWRT, url: "http://192.168.2.1", family: "openwrt" });
      const switching = fx.core.scheduler.reloadCredentialsAndResetBreaker(OPENWRT_PASSWORD, "root", "huawei");
      release();
      assert.equal(await reading, "read");
      await saving;
      await switching;
      assert.equal(fx.core.scheduler.driver.family, "huawei");
      hosts.length = 0;
      await fx.core.scheduler.read(async () => "read").catch(() => null);
      assert.deepEqual([...new Set(hosts)], ["192.168.2.1"], "the other brand's requests go to the address that was saved meanwhile");
    } finally {
      release();
      await fx.cleanup();
    }
  });
});

describe("driver runtime: writes", () => {
  it("opens the driver's writes by default, refuses the rest and what its owner turned off, and records every write with its read-back", async () => {
    const fx = runtimeFixture();
    try {
      // The owner turned the band lock off for this model. Before any read the write's own session
      // identifies the router, then the gate refuses it as turned off
      fx.core.scheduler.device.setDisabledWrites([{ model: "RM520N-GL", feature: "bandLock" }]);
      await assert.rejects(
        fx.core.controls.lockBands({ lteBands: [1, 3] }),
        (err: unknown) => err instanceof DeviceWriteDisabledError && err.errorCode === "DEVICE_WRITE_DISABLED" && err.feature === "bandLock" && err.model === "RM520N-GL"
      );
      assert.equal(fx.logins(), 1, "identified in the write's own session");
      assert.ok(!fx.state.executedCommands.some((c) => c.startsWith('AT+QNWPREFCFG="lte_band",')), "nothing was written");
      assert.deepEqual(fx.audits.map((a) => [a.action, a.outcome]), [["lock_band", "refused"]]);

      // Writes no driver implements are refused before any session, HiLink ones included, and not as turned off
      const logins = fx.logins();
      await assert.rejects(
        fx.core.controls.setAntennaMode("auto"),
        (err: unknown) => err instanceof DeviceReadOnlyError && !(err instanceof DeviceWriteDisabledError) && err.errorCode === "DEVICE_UNVERIFIED_READ_ONLY" && err.feature === "antenna"
      );
      await assert.rejects(fx.core.controls.setWifiAccess({ kind: "unblock", macAddress: "02:00:5E:10:00:01" }, { requesterIp: null, confirm: true }), DeviceReadOnlyError);
      await assert.rejects(fx.core.scheduler.control("set_antenna_mode", async () => 1), DeviceReadOnlyError);
      assert.equal(fx.logins(), logins);
      // A redial is on record (QModem's dial calls); this router has no QModem, so its session refuses it with nothing sent
      await assert.rejects(fx.core.controls.reconnectCellular(), /no QModem/);
      assert.ok(!fx.calls.some((c) => c.object === "qmodem"));
      const features = fx.core.scheduler.getStatus().device.features;
      assert.deepEqual(
        [features.bandLock, features.cellLock, features.reboot, features.reconnect, features.mobileData, features.smsWrite, features.accessControl],
        ["disabled", "enabled", "enabled", "enabled", "enabled", "enabled", "not_implemented"]
      );

      // Turned back on (as the console keeps it): what the driver implements is open again, with no consent to give
      fx.core.scheduler.device.setDisabledWrites([]);
      assert.equal(fx.core.scheduler.getStatus().device.features.bandLock, "enabled");

      const locked = await runAsActor({ channel: "web" }, () => fx.core.controls.lockBands({ lteBands: ["B1", 3], nrBands: [78], networkMode: "08" }));
      assert.deepEqual({ mode: locked.mode, lteBands: locked.lteBands, nrBands: locked.nrBands, cellLock: locked.cellLock }, { mode: "band_lock", lteBands: [1, 3], nrBands: [78], cellLock: null });
      assert.equal(fx.state.lteBand, "1:3");
      assert.equal(fx.state.nrBand, "78");
      assert.equal(fx.state.modePref, "NR5G");
      assert.equal(fx.state.nrDisableMode, "2");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "band_lock");
      const event = fx.applied.at(-1);
      assert.equal(event?.action, "lock_band");
      assert.ok(event?.check?.endpoints.includes("openwrt:AT+QNWPREFCFG/lte_band"), "the commands sent, never a value");
      assert.equal(event?.check?.readback, "match");
      assert.match(event?.summaryEn ?? "", /LTE=\[1,3\], NR=\[78\]/);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.action, record?.feature, record?.model, record?.outcome, record?.readback], ["lock_band", "bandLock", "RM520N-GL", "applied", "match"]);
      assert.ok(record?.endpoints.includes("openwrt:AT+QNWPREFCFG/nr5g_band"));

      // A RAT the command leaves out keeps what the router reports
      const lteOnly = await fx.core.controls.lockBands({ lteBands: [3] });
      assert.deepEqual([lteOnly.lteBands, lteOnly.nrBands], [[3], [78]]);
      assert.equal(fx.state.nrBand, "78");

      const cell = await fx.core.controls.lockCell({ rat: "NR", band: "n78", arfcn: 627264, pci: 142 });
      assert.equal(cell.mode, "cell_lock");
      assert.deepEqual(cell.cellLock, { rat: "NR", band: 78, arfcn: 627264, pci: 142, scsKhz: 30 });
      assert.equal(fx.state.lock5g, "142,627264,30,78");
      const sessions = fx.logins();
      await assert.rejects(fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1650 }), (err: unknown) => err instanceof CpeControlValidationError && /pci is required/.test(err.message));
      assert.equal(fx.logins(), sessions, "bad input opens no session");

      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([unlocked.mode, unlocked.lteBands, unlocked.nrBands, unlocked.cellLock], ["unlocked", "all", [], null]);
      assert.equal(fx.state.lock5g, "0");
      assert.equal(fx.state.modePref, "AUTO");
      assert.equal(fx.logins(), fx.destroys(), "every session logged out");

      const reboot = await fx.core.controls.rebootRouter({ confirm: true });
      assert.equal(reboot.rebooting, true);
      assert.ok(fx.state.executedCommands.includes("AT+CFUN=1,1"));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending");
      assert.deepEqual(
        fx.audits.filter((a) => a.outcome === "applied").map((a) => [a.action, a.actor.channel]),
        [
          ["lock_band", "web"],
          ["lock_band", "system"],
          ["lock_cell", "system"],
          ["unlock_rf_locks", "system"],
          ["reboot_cpe", "system"],
        ],
        "every write is audited with its caller"
      );
      assert.ok(fx.onlyUbus(), "no HiLink request reached the router");
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses a two-radio lock before writing when the initial LTE reading is missing", async () => {
    let first = true;
    const commands: string[] = [];
    const fx = runtimeFixture({ refuseCommand: cmd => {
      if (first && cmd === 'AT+QNWPREFCFG="lte_band"') { first = false; return true; }
      if (/^AT\+QNWPREFCFG="[^"]+",/.test(cmd)) commands.push(cmd);
      return cmd === 'AT+QNWPREFCFG="nr5g_band",78';
    } });
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] }));
      assert.equal(first, false);
      assert.deepEqual(commands, []);
      assert.equal(fx.state.lteBand, "1:3:7");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
    } finally { await fx.cleanup(); }
  });

  it("refuses a lock of NR bands alone when the router's LTE bands cannot be read", async () => {
    // The LTE bands a command leaves out are kept as the router reports them; unread, they would be overwritten
    const fx = runtimeFixture({ atErrors: ['AT+QNWPREFCFG="lte_band"'] });
    try {
      await fx.core.monitor.refreshTelemetry();
      await assert.rejects(fx.core.controls.lockBands({ nrBands: [78] }), (err: unknown) => err instanceof CpeControlValidationError && /could not be read/.test(err.message));
      assert.deepEqual([fx.state.lteBand, fx.state.nrBand], ["1:3:7", "41:78"], "nothing was written");
      assert.equal(fx.destroys(), fx.logins(), "the session was closed all the same");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
      assert.equal(fx.onlyUbus(), true);
    } finally {
      await fx.cleanup();
    }
  });

  for (const [field, query, replacement] of [
    ["lteBand", 'AT+QNWPREFCFG="lte_band"', "7"],
    ["nrBand", 'AT+QNWPREFCFG="nr5g_band"', "41"],
    ["nsaBand", 'AT+QNWPREFCFG="nsa_nr5g_band"', "28"],
    ["modePref", 'AT+QNWPREFCFG="mode_pref"', "LTE"],
    ["lock4g", 'AT+QNWLOCK="common/4g"', "1,300,142"],
    ["lock5g", 'AT+QNWLOCK="common/5g"', "211,650000,30,78"],
  ] as const) {
    it(`waits through a missing ${field} read and checks a manual change on the next rollback attempt`, async () => {
      let missing = false;
      const writes: string[] = [];
      const fx = runtimeFixture({ refuseCommand: cmd => {
        if (/^AT\+(?:QNWPREFCFG|QNWLOCK)="[^"]+",/.test(cmd)) writes.push(cmd);
        return missing && cmd === query;
      } });
      try {
        const { controls } = fx.core;
        const isCell = field === "lock4g" || field === "lock5g";
        const lock = field === "lock4g" ? await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 })
          : field === "lock5g" ? await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })
          : await controls.lockBands({ lteBands: [3], nrBands: [78] });
        writes.length = 0;
        fx.state.serving = "none";
        fx.state[field] = replacement;
        const attempt = () => controls.rollBackLocks(lock.updatedAtIso, undefined, isCell ? "cell" : "band", () => true);
        missing = true;
        assert.deepEqual(await attempt(), { applied: false, skipped: "check_expired" });
        assert.deepEqual(writes, []);
        missing = false;
        assert.deepEqual(await attempt(), { applied: false, skipped: "lock_changed" });
        assert.deepEqual(writes, []);
        assert.equal(fx.state[field], replacement);
      } finally { await fx.cleanup(); }
    });
  }

  it("rechecks deliberate disconnection and fresh evidence before an internet-based rollback writes", async () => {
    const fx = runtimeFixture({ qmodem: true });
    try {
      const locked = await fx.core.controls.lockBands({ lteBands: [1, 3] });
      fx.state.serving = "none";
      fx.state.dial.up = false;
      const attempt = (valid = true) => fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "band", () => valid);
      assert.deepEqual(await attempt(false), { applied: false, skipped: "check_expired" });
      fx.state.dial.running = false;
      assert.deepEqual(await attempt(), { applied: false, skipped: "mobile_data_off" });
      fx.state.dial.running = true;
      fx.state.cfun = 4;
      assert.deepEqual(await attempt(), { applied: false, skipped: "airplane_mode" });
      assert.equal(fx.state.lteBand, "1:3");
      assert.deepEqual(fx.applied.map(e => e.action), ["lock_band"]);
    } finally { await fx.cleanup(); }
  });

  it("keeps a different lock reported by the modem while a rollback was queued", async () => {
    const fx = runtimeFixture();
    try {
      const locked = await fx.core.controls.lockBands({ lteBands: [1, 3] });
      fx.state.serving = "none";
      fx.state.lteBand = "7";
      const outcome = await fx.core.controls.rollBackLocks(locked.updatedAtIso, { lteMask: "4" }, "band", () => true, true);
      assert.deepEqual(outcome, { applied: false, skipped: "lock_changed" });
      assert.equal(fx.state.lteBand, "7");
      assert.deepEqual(fx.applied.map(e => e.action), ["lock_band"]);
    } finally { await fx.cleanup(); }
  });

  it("records NRadio band settings independently of a channel or cell the bridge cannot read", async () => {
    for (const pci of [211, undefined]) {
      const radio = nradioModule();
      const fx = runtimeFixture({ family: "nradio", url: NRADIO_URL, password: NRADIO_PASSWORD, fetchImpl: radio.mock.fetchImpl });
      try {
        await fx.core.controls.lockBands({ lteBands: [3] });
        const locked = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, ...(pci === undefined ? {} : { pci }) });
        assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
        radio.state.offline = true;
        const attempt = () => fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "band", () => true, true);
        const initial = radio.state.netMode;
        const sent = radio.state.posts.length;
        radio.state.netMode = initial.replace("<LTEBand>4<", "<LTEBand>40<");
        assert.notEqual(initial, radio.state.netMode);
        assert.deepEqual(await attempt(), { applied: false, skipped: "lock_changed" });
        assert.equal(radio.state.posts.length, sent);
        radio.state.netMode = initial;
        assert.ok((await attempt()).applied);
        assert.equal(radio.state.posts.length, sent + 3);
      } finally { await fx.cleanup(); }
    }
  });

  it("matches complete LTE or NR capability lists and restores the original bands on Quectel", async () => {
    for (const bands of [{ lteBands: [1, 3, 5, 7, 8, 20, 28, 38, 40, 41], nrBands: [78] }, { lteBands: [3], nrBands: [1, 3, 28, 41, 77, 78, 79] }]) {
      const fx = runtimeFixture();
      try {
        let saved: SavedBandSetting | undefined;
        fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
        const locked = await fx.core.controls.lockBands(bands);
        assert.equal(fx.applied.at(-1)?.check?.readback, "match");
        assert.ok(saved);
        fx.state.serving = "none";
        const attempt = () => fx.core.controls.rollBackLocks(locked.updatedAtIso, saved, "band", () => true, true);
        const actual = fx.state.lteBand;
        fx.state.lteBand = "7";
        assert.deepEqual(await attempt(), { applied: false, skipped: "lock_changed" });
        fx.state.lteBand = actual;
        assert.ok((await attempt()).applied);
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand], ["1:3:7", "41:78"]);
      } finally { await fx.cleanup(); }
    }
  });

  it("compares the real zWRT all-band selection before undoing a mixed LTE and NR command", async () => {
    const zwrt = zwrtRouter({ bandDefaults: { lte: "1,3,7", nr: "41,78" } });
    zwrt.netinfo["lte_band"] = "1,3,7";
    zwrt.netinfo["nr5g_sa_band_lock"] = "78";
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    try {
      let saved: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
      const locked = await fx.core.controls.lockBands({ lteBands: [3], nrBands: "all" });
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
      assert.ok(saved);
      zwrt.state.wwan["connect_status"] = "disconnected";
      const attempt = () => fx.core.controls.rollBackLocks(locked.updatedAtIso, saved, "band", () => true, true);
      assert.equal(zwrt.netinfo["nr5g_sa_band_lock"], "41,78");
      zwrt.netinfo["nr5g_sa_band_lock"] = "41";
      assert.deepEqual(await attempt(), { applied: false, skipped: "lock_changed" });
      zwrt.netinfo["nr5g_sa_band_lock"] = "41,78";
      assert.ok((await attempt()).applied);
      assert.deepEqual([zwrt.netinfo["lte_band"], zwrt.netinfo["nr5g_sa_band_lock"]], ["1,3,7", "78"]);
    } finally { await fx.cleanup(); }
  });

  it("preserves an edited candidate set but lets an unchanged set in a different order roll back", async () => {
    const fx = runtimeFixture();
    try {
      const locked = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211, more: [{ band: 1, arfcn: 300, pci: 142 }] });
      fx.state.serving = "none";
      const attempt = () => fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "cell", () => true, true);
      for (const edited of ["1,1850,211", "1,300,142", "2,1850,211,1850,211", "2,300,142,1850,202"]) {
        fx.state.lock4g = edited;
        assert.deepEqual(await attempt(), { applied: false, skipped: "lock_changed" }, edited);
        assert.equal(fx.state.lock4g, edited);
        assert.deepEqual(fx.applied.map(e => e.action), ["lock_cell"]);
      }
      fx.state.lock4g = "2,300,142,1850,211";
      assert.equal((await attempt()).applied, true);
      assert.equal(fx.state.lock4g, "0");
    } finally { await fx.cleanup(); }
  });

  it("checks expiry at the driver's first command and never abandons a partly sent rollback", async () => {
    const fx = runtimeFixture();
    try {
      const locked = await fx.core.controls.lockBands({ lteBands: [1, 3] });
      fx.state.serving = "none";
      const sent = fx.core.scheduler.genericWrites;
      for (const saved of [undefined, { lteMask: "45" }]) {
        let checks = 0;
        const outcome = await fx.core.controls.rollBackLocks(locked.updatedAtIso, saved, "band", () => ++checks === 1);
        assert.deepEqual(outcome, { applied: false, skipped: "check_expired" });
        assert.equal(fx.state.lteBand, "1:3");
        assert.deepEqual(fx.core.scheduler.genericWrites, sent);
      }
      let checks = 0;
      const outcome = await fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "band", () => ++checks <= 2);
      assert.equal(outcome.applied, true);
      assert.equal(checks, 2);
      assert.equal(fx.logins(), fx.destroys());
    } finally { await fx.cleanup(); }
  });

  it("rolls a lock back through the driver: skipped when replaced or the WAN is up, else the saved bands or every lock cleared", async () => {
    const fx = runtimeFixture();
    try {
      const locked = await fx.core.controls.lockBands({ lteBands: [1, 3] });
      assert.deepEqual(await fx.core.controls.rollBackLocks("2020-01-01T00:00:00.000Z"), { applied: false, skipped: "lock_changed" });
      assert.deepEqual(await fx.core.controls.rollBackLocks(locked.updatedAtIso), { applied: false, skipped: "wan_up" });
      assert.equal(fx.state.lteBand, "1:3");

      // No service: an AI agent's lock is put back to the bands read before it
      fx.state.serving = "none";
      const restored = await runAsActor({ channel: "self-heal" }, () => fx.core.controls.rollBackLocks(locked.updatedAtIso, { lteMask: bandsToHex([1, 3, 7]) }));
      assert.equal(restored.applied, true);
      assert.deepEqual(restored.applied ? restored.lockState?.lteBands : null, [1, 3, 7]);
      assert.equal(fx.state.lteBand, "1:3:7");
      // The lock left the 5G bands alone, and so did the way back: they are on record as the router keeps them (41 and 78), not as every band
      assert.deepEqual(restored.applied ? restored.lockState?.nrBands : null, [41, 78]);
      assert.deepEqual(fx.core.controls.getPersistedLockState().nrBands, [41, 78]);
      assert.equal(fx.applied.at(-1)?.action, "auto_unlock_rf_locks");
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");

      // Nothing saved: every lock is cleared
      const current = fx.core.controls.getPersistedLockState();
      const cleared = await runAsActor({ channel: "self-heal" }, () => fx.core.controls.rollBackLocks(current.updatedAtIso));
      assert.equal(cleared.applied && cleared.lockState?.mode, "unlocked");
      assert.equal(fx.state.modePref, "AUTO");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
      // A rollback that decided not to write is not broadcast or audited as applied (as on the H168-383)
      assert.deepEqual(
        fx.audits.map((a) => [a.action, a.outcome, a.actor.channel]),
        [
          ["lock_band", "applied", "system"],
          ["auto_unlock_rf_locks", "applied", "self-heal"],
          ["auto_unlock_rf_locks", "applied", "self-heal"],
        ]
      );
      assert.equal(fx.applied.filter((e) => e.action === "auto_unlock_rf_locks").length, 2);
      assert.ok(fx.onlyUbus());
    } finally {
      await fx.cleanup();
    }
  });

  it("hands every band and cell lock to the safety net, whoever asked: a band lock with the LTE bands read before it, a cell lock with nothing to write back", async () => {
    const fx = runtimeFixture();
    try {
      const seen: Array<{ mode: string; lteBands: number[] | "all"; saved: SavedBandSetting | null }> = [];
      fx.core.controls.onExperimentalLock = (change) => seen.push({ mode: change.lock.mode, lteBands: change.lock.lteBands, saved: change.saved });
      await runAsActor({ channel: "mcp" }, () => fx.core.controls.lockBands({ lteBands: [3] }));
      assert.deepEqual(seen, [{ mode: "band_lock", lteBands: [3], saved: { lteMask: bandsToHex([1, 3, 7]) } }]);
      await runAsActor({ channel: "web" }, () => fx.core.controls.lockBands({ lteBands: [1] }));
      assert.deepEqual(seen[1], { mode: "band_lock", lteBands: [1], saved: { lteMask: bandsToHex([3]) } }, "a lock from the console is watched like an agent's");
      await runAsActor({ channel: "telegram" }, () => fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 627264, pci: 142 }));
      assert.deepEqual(seen[2], { mode: "cell_lock", lteBands: [1], saved: null }, "the separate LTE mask still restricts the previous selection");
      await fx.core.controls.unlockAllLocks();
      assert.equal(seen.length, 3, "an unlock is nothing to watch");
    } finally {
      await fx.cleanup();
    }
  });

  it("checks a cell lock against the router's own brand on every entry: an agent's tool takes a cell the H168-383 has no band for", async () => {
    // A made-up cell on LTE band 2, which the H168-383 does not have and a ZTE router does
    const B2 = { rat: "LTE", band: "B2", arfcn: 700, pci: 211 } as const;
    const lockCell = async (server: FengSuiMcpServer, args: Record<string, unknown>) =>
      ((await server.handleRawJsonMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lock_cell", arguments: { ...args, confirm: true } } }))) as JsonRpcSuccessResponse).result as {
        isError: boolean;
        structuredContent: { errorCode?: string; message?: string; lockState?: { cellLock: unknown } };
      };
    const zte = zteRouter();
    Object.assign(zte.state.values, { network_type: "LTE", wan_active_band: "LTE BAND 2", wan_active_channel: "700" });
    const daemon = daemonOn("zte-goform", zte.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    try {
      await daemon.core.monitor.refreshTelemetry();
      const server = new FengSuiMcpServer({ allowMutations: true, core: daemon.core });
      const locked = await lockCell(server, B2);
      assert.equal(locked.isError, false, locked.structuredContent.message ?? "lock_cell was refused");
      assert.deepEqual(locked.structuredContent.lockState?.cellLock, { rat: "LTE", band: 2, arfcn: 700, pci: 211 });
      assert.deepEqual([zte.state.values["lte_pci_lock"], zte.state.values["lte_earfcn_lock"]], ["211", "700"]);
      // The brand's own bounds still come first, before the question whether the cell was seen: ZTE's page locks one 4G cell
      const sent = zte.mock.requests.length;
      const several = await lockCell(server, { ...B2, more: [{ band: "B1", arfcn: 300, pci: 142 }] });
      assert.deepEqual([several.structuredContent.errorCode, /one 4G cell at a time/.test(several.structuredContent.message ?? "")], ["VALIDATION_ERROR", true]);
      // ... and a cell nobody reported is still not an agent's to lock
      assert.equal((await lockCell(server, { ...B2, pci: 142 })).structuredContent.errorCode, "CELL_NOT_OBSERVED");
      assert.equal(zte.mock.requests.length, sent, "neither opened a session");
    } finally {
      await daemon.cleanup();
    }
    // The verified router keeps its own bounds: the same cell is refused there, by its band list, with nothing sent
    const cpe = createStrictCpe();
    const huawei = daemonOn("huawei", cpe.fetchImpl, "http://192.168.8.1", cpe.password);
    try {
      assert.ok(await huawei.core.monitor.identifyDevice());
      const sent = cpe.stats.requests.length;
      const refused = await lockCell(new FengSuiMcpServer({ allowMutations: true, core: huawei.core }), B2);
      assert.deepEqual([refused.structuredContent.errorCode, /B2 is not supported by the H168-383/.test(refused.structuredContent.message ?? "")], ["VALIDATION_ERROR", true]);
      await assert.rejects(huawei.core.controls.lockCell(B2), (err: unknown) => err instanceof CpeControlValidationError && /B2 is not supported by the H168-383/.test(err.message));
      assert.equal(cpe.stats.requests.length, sent, "nothing sent to the verified router");
    } finally {
      await huawei.cleanup();
    }
  });
});

/** An NRadio router (counters, no rate) whose byte counters the test advances between polls. */
function nradioRouter() {
  let download = 15_849_203_712n;
  let upload = 2_194_810_368n;
  const mock = new LanRouterMock((req) => {
    if (req.method === "POST" && req.path === "/cgi-bin/luci") {
      const form = LanRouterMock.form(req);
      if (form.get("luci_username") !== "root" || form.get("luci_password") !== "test-password") return { status: 200, text: "<p>密码错误</p>" };
      return { status: 302, headers: { location: "/cgi-bin/luci" }, setCookie: ["sysauth=0123456789abcdef0123456789abcdef; path=/cgi-bin/luci"] };
    }
    if (!req.headers["cookie"]?.includes("sysauth=")) return { status: 403, text: "" };
    if (req.path === "/cgi-bin/luci/nradio/system/overview") {
      return { text: `<html><body><div>设备型号: C2000 MAX</div><div>系统版本:1.9.2.n6</div><script>var a={};a['token']='a8f5f167f44f4964e6c998dee827110c';</script></body></html>` };
    }
    if (req.path === "/cgi-bin/luci/nradio/status/runtime/wan,cpe_4") {
      return {
        json: {
          wan: { up: false, download: "0", upload: "0" },
          cpe_4: { up: true, uptime: 86425, isp: "Three", mode: "NR", ipaddr: "198.51.100.42", rsrp: "-79 dBm", rsrq: "-10 dB", sinr: "26 dB", pci: "0x8e", tac: "0x2711", cell: "134217758", earfcn: "650000", band: "78", download: download.toString(10), upload: upload.toString(10) },
        },
      };
    }
    if (req.path === "/cgi-bin/luci/nradio/logout") return { status: 302, headers: { location: "/" } };
    return { status: 404, text: "" };
  });
  return {
    mock,
    advance: (bytes: bigint): void => {
      download += bytes;
      upload += bytes / 4n;
    },
  };
}

/** Every band the OpenWrt mock's module names in its capability list: what "every NR band" reads as there. */
const MODULE_NR_BANDS = "1:3:28:41:77:78:79";

/**
 * The 3-minute safety net on a router nobody verified, wired as the daemon wires it (`services.ts`), with
 * a clock the test moves: the lock's own session saves what it changes, a poll with the WAN down after
 * the window writes it back.
 */
function safetyNet(fx: ReturnType<typeof runtimeFixture>, goDown: () => void = () => {
  fx.state.serving = "none";
}) {
  let clock = Date.now();
  const alerts: AlertEventRecord[] = [];
  fx.core.scheduler.on("alert", (alert: AlertEventRecord) => alerts.push(alert));
  const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
  fx.core.controls.onExperimentalLock = (change) => heal.guardExperimentalLock(change);
  return {
    alerts,
    start: () => heal.start(),
    stop: () => heal.stop(),
    upAfter: async (lock: PersistedLockState, seconds: number): Promise<void> => {
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.equal(snap?.device.connectionStatus, "901");
      for (let second = 1; second <= seconds; second += 10) {
        clock = Date.parse(lock.updatedAtIso) + second * 1000;
        if (snap) await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      }
    },
    /** The router loses service, and a poll sees the WAN down `minutes` after the lock. */
    downAfter: async (lock: PersistedLockState, minutes: number): Promise<void> => {
      goDown();
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.equal(snap?.device.connectionStatus, "902");
      clock = Date.parse(lock.updatedAtIso) + minutes * 60_000;
      if (snap) await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
    },
    rolledBack: (): string => alerts.find((alert) => alert.code === "LOCK_ROLLED_BACK")?.messageEn ?? "",
  };
}

describe("driver runtime: what an agent is told on another brand's router", () => {
  interface Listed {
    name: string;
    description: string;
    inputSchema: { properties: Record<string, { description?: string }> };
  }
  /** An agent's server on a ZTE router that was read once: its calls, and the tools it lists. */
  async function agentOnZte() {
    const zte = zteRouter();
    const daemon = daemonOn("zte-goform", zte.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    await daemon.core.monitor.refreshTelemetry();
    const server = new FengSuiMcpServer({ allowMutations: true, core: daemon.core });
    const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
      ((await server.handleRawJsonMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))) as JsonRpcSuccessResponse).result as Record<string, unknown>;
    const tool = async (name: string): Promise<Listed> => {
      const found = ((await rpc("tools/list"))["tools"] as Listed[]).find((listed) => listed.name === name);
      assert.ok(found, `${name} is listed`);
      return found;
    };
    return { zte, daemon, rpc, tool };
  }

  it("names no Huawei model, address or error code: the instructions and the session status tool are written for any brand", async () => {
    const { daemon, rpc, tool } = await agentOnZte();
    try {
      const instructions = String((await rpc("initialize", { protocolVersion: "2025-06-18" }))["instructions"]);
      assert.doesNotMatch(instructions, /Huawei|H168|192\.168\.8\.1/, "written for the router that is connected");
      assert.match(instructions, /Never sign in to the router yourself/);
      assert.match(instructions, /This router \(model "MC888" as the router reports it\) is a model FengSui was not verified on/);
      const status = await tool("get_cpe_session_status");
      assert.doesNotMatch(status.description, /192\.168\.8\.1|108006/, "no other router's address or error codes");
      assert.match(status.inputSchema.properties["probeLive"]?.description ?? "", /Huawei routers only/);
    } finally {
      await daemon.cleanup();
    }
  });

  it("offers the band lock with the 5G bands the brand's driver takes, not the 4G-only form of an unverified Huawei model", async () => {
    const { zte, daemon, rpc, tool } = await agentOnZte();
    try {
      const lockBand = await tool("lock_band");
      assert.deepEqual(Object.keys(lockBand.inputSchema.properties), ["lteBands", "nrBands", "confirm"]);
      assert.match(lockBand.description, /^EXPERIMENTAL on this router \(model "MC888" as the router reports it, a model FengSui was not verified on/);
      assert.doesNotMatch(lockBand.description, /H168-383|no NR band on this model|none advertised/);
      assert.doesNotMatch(lockBand.inputSchema.properties["lteBands"]?.description ?? "", /B1, B3, B5|none advertised/, "no other router's band list");
      const locked = (await rpc("tools/call", { name: "lock_band", arguments: { nrBands: ["N78"], confirm: true } })) as unknown as {
        isError: boolean;
        structuredContent: { errorCode?: string; message?: string; lockState?: { mode: string; nrBands: unknown } };
      };
      assert.equal(locked.isError, false, locked.structuredContent.message ?? "lock_band was refused");
      assert.deepEqual([locked.structuredContent.lockState?.mode, locked.structuredContent.lockState?.nrBands], ["band_lock", [78]]);
      // A band the brand does not have is still refused by its own driver, before anything is sent
      const sent = zte.mock.requests.length;
      const refused = (await rpc("tools/call", { name: "lock_band", arguments: { lteBands: ["B999"], confirm: true } })) as unknown as { isError: boolean; structuredContent: { errorCode?: string } };
      assert.deepEqual([refused.isError, refused.structuredContent.errorCode], [true, "VALIDATION_ERROR"]);
      assert.equal(zte.mock.requests.length, sent);
    } finally {
      await daemon.cleanup();
    }
  });
});

describe("driver runtime: the 3-minute rollback of a band lock", () => {
  for (const sequence of ["cell first", "bands first", "mode", "partial", "none", "repeat"] as const) {
    it(`does not claim the owner's existing bands in the fallback watch (${sequence})`, async () => {
      const fx = runtimeFixture();
      try {
        const net = safetyNet(fx);
        Object.assign(fx.state, { lteBand: "3", modePref: "LTE", nrBand: "41:78", nsaBand: "28:78" });
        const cell = () => fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        if (sequence !== "none" && sequence !== "repeat" && sequence !== "bands first") await cell();
        if (sequence === "repeat") await fx.core.controls.lockBands({ lteBands: [1] });
        let lock = await fx.core.controls.lockBands(sequence === "mode" ? { networkMode: "03", lteBands: [3] }
          : sequence === "partial" ? { lteBands: [3], nrBands: [78] }
            : { lteBands: [sequence === "repeat" ? 1 : 3] });
        if (sequence === "bands first") lock = await cell();
        if (sequence === "partial") lock = await fx.core.controls.lockBands({ nrBands: "all" });
        const { nrBand, nsaBand } = fx.state;
        await net.downAfter(lock, 3);
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref], ["3", nrBand, nsaBand, "LTE"]);
        assert.equal(!!net.rolledBack(), sequence !== "none");
        assert.ok(!fx.state.lock4g.includes("1850"));
      } finally { await fx.cleanup(); }
    });
  }

  for (const all of [false, true]) for (const rejected of ["nr5g_band", "nsa_nr5g_band"]) {
    it(`keeps the remaining mask after a refused partial release (${rejected}, unlock ${all})`, async () => {
      const errors: string[] = [];
      const fx = runtimeFixture({ atErrors: errors });
      try {
        const net = safetyNet(fx);
        const initial = [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand];
        await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        errors.push(`AT+QNWPREFCFG="${rejected}",`);
        if (all) {
          await fx.core.controls.unlockAllLocks();
          assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
        } else await assert.rejects(fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" }));
        errors.length = 0;
        const last = fx.core.controls.getPersistedLockState();
        assert.equal(last.mode, "band_lock");
        await net.downAfter(last, 3);
        assert.ok(net.rolledBack());
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand], initial);
      } finally { await fx.cleanup(); }
    });
  }

  for (const action of ["one", "both", "switch", "switch-nr", "repeat-lte", "unlock", "refused"] as const) for (const edit of [false, true]) {
    it(`keeps a watch after an unconfirmed goform release (${action}, later manual change ${edit})`, async (t) => {
      // The pauses between two readings of a lock
      t.mock.method(LanHttp.prototype, "sleep", async () => undefined);
      const refuse: string[] = [];
      const zte = zteRouter({ refuse });
      const values = zte.state.values;
      values["ppp_status"] = "ppp_disconnected";
      values["nr5g_band_mask"] = "41,78";
      let commands = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const sent = zte.state.posts.length;
        const result = await zte.mock.fetchImpl(input, init);
        if (zte.state.posts[sent]?.goformId === "WAN_PERFORM_NR5G_BAND_LOCK_MERGE" && ++commands === 2) values["nr5g_band_mask"] = "78";
        return result;
      };
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl });
      try {
        const net = safetyNet(fx, () => undefined);
        await fx.core.controls.lockBands(action === "one" || action === "switch-nr" ? { nrBands: [78] } : { lteBands: [3], nrBands: [78] });
        if (action === "refused") {
          refuse.push("WAN_PERFORM_NR5G_BAND_LOCK_MERGE");
          await assert.rejects(fx.core.controls.unlockAllLocks(), /failure/);
          refuse.length = 0;
        } else {
          if (action === "unlock") await fx.core.controls.unlockAllLocks();
          else await fx.core.controls.lockBands(action === "switch" ? { lteBands: [1], nrBands: [41] }
            : action === "switch-nr" ? { nrBands: [41] }
            : action === "repeat-lte" ? { lteBands: [3], nrBands: [41] }
            : action === "one" ? { nrBands: "all" } : { lteBands: "all", nrBands: "all" });
          assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
        }
        const last = fx.core.controls.getPersistedLockState();
        assert.equal(commands, 2);
        assert.equal(last.mode, "band_lock");
        assert.deepEqual(last.nrBands, [78]);
        if (edit) values["nr5g_band_mask"] = "41";
        await net.downAfter(last, 3);
        assert.equal(values["nr5g_band_mask"], edit ? "41" : "41,78");
        assert.equal(commands, edit ? 2 : 3);
      } finally { await fx.cleanup(); }
    });
  }

  for (const type of ["nradio", "pinsu", "tozed", "fibocom", "mr", "nx", "zwrt", "zwrt mode", "quectel mask", "manual release", "zwrt later mask", "quectel later mask"] as const) {
    it(`preserves a proven cell across a later band recovery or alerts if unsafe (${type})`, async () => {
      const radio = nradioModule();
      const tozed = tozedRouter();
      const errors: string[] = [];
      const zwrt = type === "zwrt mode" || type === "zwrt later mask" ? zwrtRouter() : zwrtRouter({ bandDefaults: { lte: "1,3", nr: "41,78" } });
      const create = (): RuntimeOptions => {
        switch (type) {
          case "nradio": return { family: type, url: NRADIO_URL, password: NRADIO_PASSWORD, fetchImpl: radio.mock.fetchImpl };
          case "pinsu": return { family: type, username: "admin", url: PINSU_URL, password: PINSU_PASSWORD, fetchImpl: pinsuRouter().mock.fetchImpl };
          case "tozed": return { family: type, username: "admin", url: TOZED_URL, password: TOZED_PASSWORD, fetchImpl: tozed.mock.fetchImpl };
          case "fibocom": return { brand: type, qmodem: true, ati: "Fibocom Wireless Inc.\nFM160-EAU\n\nOK\n" };
          case "manual release": return { atErrors: errors };
          case "quectel later mask":
          case "quectel mask": return {};
          case "zwrt later mask":
          case "zwrt mode":
          case "zwrt": return { family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD };
          default: return { family: "tplink", username: type === "mr" ? "admin" : "user", url: TPLINK_URL, password: TPLINK_PASSWORD,
            fetchImpl: tplinkRouter({ form: type === "mr" ? "mr" : "ex", omitWanStatus: true, networkType: "3" }).mock.fetchImpl };
        }
      };
      const fx = runtimeFixture(create());
      let clock = Date.now(), online = true;
      const alerts: string[] = [];
      fx.core.scheduler.on("alert", (a: AlertEventRecord) => alerts.push(a.code));
      const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, controls: fx.core.controls, monitor: fx.core.monitor,
        lockRollbackAfterMs: 180_000, reconnectAfterMs: 0, log: () => undefined, now: () => clock,
        lockProbeFetch: async () => {
          if (!online) throw new Error("offline");
          return new Response(null, { status: 204 });
        } });
      try {
        radio.state.offline = true;
        tozed.state[113]!["network_status"] = "0";
        zwrt.state.wwan["connect_status"] = "disconnected";
        fx.state.serving = "none";
        fx.state.dial.up = false;
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const lte = await fx.core.controls.lockCell(type === "zwrt mode" || type === "zwrt later mask" ? { rat: "NR", band: 78, arfcn: 650000, pci: 142 }
          : { rat: "LTE", band: 1, arfcn: 300, pci: 211 });
        for (const sec of [1, 61, 121]) {
          clock = Date.parse(lte.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
        online = false;
        if (type === "zwrt mode") await fx.core.controls.setNetworkMode("nr_nsa", { confirm: true });
        if (type === "quectel mask") fx.state.lteBand = "1:3";
        if (type.endsWith("later mask")) {
          await fx.core.controls.lockBands({ lteBands: [3] });
          if (type === "zwrt later mask") zwrt.netinfo["lte_band"] = "";
          else fx.state.lteBand = "1:3";
        }
        const unsafe = type === "nradio" || type.startsWith("zwrt");
        const nr = await fx.core.controls.lockBands(type === "zwrt mode" ? { lteBands: [3], nrBands: [78] }
          : type.endsWith("later mask") ? { lteBands: [1], nrBands: [78] }
          : unsafe || type === "quectel mask" || type === "manual release" ? { nrBands: [78] } : { lteBands: [1] });
        if (type === "manual release") {
          errors.push('AT+QNWPREFCFG="nr5g_band",');
          await fx.core.controls.unlockAllLocks();
          assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
          errors.length = 0;
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.guardedCells?.retained, undefined);
        }
        const sent = radio.state.posts.length;
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(nr.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(radio.state.posts.length, sent);
        assert.ok(alerts.includes(unsafe ? "LOCK_ROLLBACK_FAILED" : "LOCK_ROLLED_BACK"), alerts.join(","));
        if (type.startsWith("zwrt")) assert.ok(!zwrt.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        assert.deepEqual(fx.core.controls.getPersistedLockState().cellLock, type === "manual release" ? null : lte.cellLock);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const [order, restart, manual] of [
    ["cell", false, false], ["cell", true, false], ["band", false, false], ["band", true, false],
    ["lte-only", true, false], ["separate", true, false], ["nr-only", false, false], ["separate-reverse", false, false],
    ["legacy", true, false], ["auto", false, false], ["cell", false, true], ["band", true, true],
  ] as const) {
    it(`watches only the remaining cell after a full band release (${order} first, restart ${restart}, manual ${manual})`, async () => {
      const dir = tempDir("fengsui-release-");
      let fx = runtimeFixture({ dir });
      let clock = Date.now(), probes = 0;
      const create = () => new WanSelfHeal({ scheduler: fx.core.scheduler, controls: fx.core.controls, monitor: fx.core.monitor,
        lockRollbackAfterMs: 180_000, reconnectAfterMs: 0, log: () => undefined, now: () => clock,
        lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
      let heal = create();
      try {
        fx.state.modePref = "LTE";
        fx.state.serving = "none";
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const cell = () => fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        if (order !== "band") await cell();
        const split = order === "separate" || order === "separate-reverse";
        const mixed = await fx.core.controls.lockBands(order === "nr-only" ? { nrBands: [78] }
          : split ? { lteBands: [3], nrBands: [78] } : { lteBands: [3] });
        if (order === "legacy") fx.stateStore.update({ lockState: { ...mixed, mode: "band_lock", cellLock: null } });
        if (order === "band") await cell();
        if (manual) fx.state.lock4g = "1,300,142";
        if (split) {
          await fx.core.controls.lockBands(order === "separate" ? { nrBands: "all" } : { lteBands: "all" });
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.kind, "band");
        }
        const last = await fx.core.controls.lockBands(order === "lte-only" || order === "separate" ? { lteBands: "all" }
          : order === "nr-only" || order === "separate-reverse" ? { nrBands: "all" }
            : { lteBands: "all", nrBands: "all", ...(order === "auto" ? { networkMode: "00" } : {}) });
        const { lteBand, nrBand, nsaBand, modePref, lock4g } = fx.state;
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = runtimeFixture({ dir });
          Object.assign(fx.state, { lteBand, nrBand, nsaBand, modePref, lock4g });
          heal = create();
          heal.start();
        }
        fx.state.serving = "none";
        fx.state.executedCommands.length = 0;
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(last.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(probes, manual ? 0 : 9);
        assert.equal(last.cellLock?.pci ?? null, manual ? null : 211);
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref], [lteBand, nrBand, nsaBand, order === "auto" ? "AUTO" : "LTE"]);
        assert.equal(fx.state.lock4g, manual ? "1,300,142" : "0");
        assert.deepEqual(fx.state.executedCommands.filter(c => /^AT\+(?:QNWLOCK|QNWPREFCFG)="[^"]+",/.test(c)), manual ? [] : ['AT+QNWLOCK="common/4g",0']);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const how of ["ordinary", "restart", "manual", "released", "both", "partial"] as const) {
    it(`restores independent bands beside a proven cell (${how})`, async () => {
      const dir = tempDir("fengsui-independent-");
      const errors: string[] = [];
      let fx = runtimeFixture({ dir, atErrors: errors });
      let clock = Date.now(), online = true;
      const create = () => new WanSelfHeal({ scheduler: fx.core.scheduler, controls: fx.core.controls, monitor: fx.core.monitor,
        lockRollbackAfterMs: 0, reconnectAfterMs: 0, log: () => undefined, now: () => clock,
        lockProbeFetch: async () => {
          if (!online) throw new Error("offline");
          return new Response(null, { status: 204 });
        } });
      let heal = create();
      try {
        fx.state.serving = "none";
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const lte = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        const prior = how === "both" ? await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 }) : lte;
        for (const sec of [1, 61, 121]) {
          clock = Date.parse(prior.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
        online = false;
        const apply = () => fx.core.controls.lockBands({ nrBands: [78] });
        if (how === "partial") {
          errors.push('AT+QNWPREFCFG="nsa_nr5g_band",');
          await assert.rejects(apply());
          errors.length = 0;
        } else await apply();
        const lock = fx.core.controls.getPersistedLockState();
        const { lteBand, nrBand, nsaBand, lock4g, lock5g } = fx.state;
        assert.deepEqual([nrBand, nsaBand], ["78", how === "partial" ? "28:78" : "78"]);
        if (how === "restart") {
          await heal.stop();
          await fx.cleanup(true);
          fx = runtimeFixture({ dir });
          Object.assign(fx.state, { lteBand, nrBand, nsaBand, lock4g, lock5g });
          heal = create();
          heal.start();
        }
        const edited = how === "manual" || how === "released";
        if (edited) fx.state.lock4g = how === "manual" ? "1,300,142" : "0";
        const expected = fx.state.lock4g;
        fx.state.serving = "none";
        fx.state.executedCommands.length = 0;
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.deepEqual([fx.state.lock4g, fx.state.lock5g, fx.state.lteBand], [expected, lock5g, lteBand]);
        assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], edited ? ["78", "78"] : ["41:78", "28:78"]);
        assert.ok(!fx.state.executedCommands.some(c => /^AT\+QNWLOCK="[^"]+",/.test(c)));
        if (!edited) assert.deepEqual(fx.core.controls.getPersistedLockState().cellLock, prior.cellLock);
        if (how === "both") assert.deepEqual(fx.stateStore.getState().selfHealLockWatch?.settledPeer, lte.cellLock);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const prior of ["41,78", "all"] as const) {
    it(`restores independent bands on a goform router retaining a proven LTE cell (previous NR ${prior})`, async () => {
      const zte = zteRouter();
      const values = zte.state.values;
      if (prior !== "all") values["nr5g_band_mask"] = prior;
      const original = values["nr5g_band_mask"];
      values["ppp_status"] = "ppp_disconnected";
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
      let clock = Date.now(), online = true;
      const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, controls: fx.core.controls, monitor: fx.core.monitor,
        lockRollbackAfterMs: 0, reconnectAfterMs: 0, log: () => undefined, now: () => clock,
        lockProbeFetch: async () => {
          if (!online) throw new Error("offline");
          return new Response(null, { status: 204 });
        } });
      try {
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const lte = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
        for (const sec of [1, 61, 121]) {
          clock = Date.parse(lte.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
        online = false;
        const nr = await fx.core.controls.lockBands({ nrBands: [78] });
        assert.equal(values["nr5g_band_mask"], "78");
        const start = zte.state.posts.length;
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(nr.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(values["nr5g_band_mask"], original);
        assert.deepEqual(zte.state.posts.slice(start).map(p => p.goformId).filter(id => id !== "LOGOUT" && id !== "DEVELOPER_OPTION_LOGIN"), ["WAN_PERFORM_NR5G_BAND_LOCK_MERGE"]);
        assert.deepEqual(fx.core.controls.getPersistedLockState().cellLock, lte.cellLock);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const keepMode of [true, false]) {
    it(`tracks only unproven restrictions when a mode and two bands are released in stages (keep mode ${keepMode})`, async () => {
      const fx = runtimeFixture();
      try {
        const net = safetyNet(fx);
        await fx.core.controls.lockBands({ lteBands: [1], nrBands: [41], networkMode: "08" });
        await fx.core.controls.lockBands({ nrBands: "all" });
        assert.deepEqual(fx.stateStore.getState().selfHealLockWatch?.guardedBands, { lte: true, networkMode: true });
        const lock = await fx.core.controls.lockBands({ lteBands: "all", ...(keepMode ? {} : { networkMode: "00" }) });
        assert.equal(lock.mode, keepMode ? "band_lock" : "unlocked");
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, !keepMode);
        await net.downAfter(lock, 3);
        assert.equal(fx.state.modePref, "AUTO");
        assert.equal(!!net.rolledBack(), keepMode);
      } finally { await fx.cleanup(); }
    });
  }

  for (const step of ["unrelated", "release", "preexisting"] as const) {
    it(`protects a restrictive network mode across a later command (${step})`, async () => {
      const fx = runtimeFixture();
      try {
        const net = safetyNet(fx);
        if (step === "preexisting") fx.state.modePref = "LTE";
        else await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all", networkMode: "08" });
        const lock = await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all", ...(step === "release" ? { networkMode: "00" } : {}) });
        await net.downAfter(lock, 3);
        assert.equal(fx.state.modePref, step === "preexisting" ? "LTE" : "AUTO");
        assert.equal(!!net.rolledBack(), step === "unrelated");
      } finally { await fx.cleanup(); }
    });
  }

  for (const order of ["cell", "bands"] as const) {
    it(`reports band drift beside an independent cell and reflects a later release (${order} first)`, async () => {
      const fx = runtimeFixture();
      try {
        fx.state.serving = "sa";
        const { controls, monitor } = fx.core;
        const cell = () => controls.lockCell({ rat: "NR", band: 78, arfcn: 627264, pci: 142 });
        if (order === "cell") await cell();
        const bands = await controls.lockBands({ nrBands: [41] });
        const lock = order === "cell" ? bands : await cell();
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        const verification = controls.lockVerificationOf({ ...snap, capturedAtMs: Date.parse(lock.updatedAtIso) + 90_000 });
        assert.equal(verification.status, "drift");
        assert.match(verification.issues.join(" "), /outside the locked NR bands/);
        const wide = await controls.lockBands({ lteBands: "all", nrBands: "all" });
        assert.equal(wide.cellLock?.pci, 142);
        assert.deepEqual([wide.lteBands, wide.nrBands], ["all", []]);
        assert.deepEqual(controls.lockVerificationOf({ ...snap, capturedAtMs: Date.parse(wide.updatedAtIso) + 90_000 }).issues, []);
      } finally { await fx.cleanup(); }
    });
  }

  it("protects a restrictive network mode even when both band lists are open", async () => {
    const fx = runtimeFixture();
    try {
      const net = safetyNet(fx);
      const before = [fx.state.modePref, fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand];
      const lock = await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all", networkMode: "08" });
      assert.equal(fx.state.modePref, "NR5G");
      await net.downAfter(lock, 3);
      assert.deepEqual([fx.state.modePref, fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand], before);
      assert.ok(net.rolledBack());
    } finally { await fx.cleanup(); }
  });

  for (const [manual, widen] of [[true, false], [true, true], [false, false], [false, true]] as const) {
    it(`honors the LTE owner between locks when NR is ${widen ? "released" : "restricted"} and LTE is ${manual ? "changed" : "untouched"}`, async () => {
      const fx = runtimeFixture();
      const net = safetyNet(fx);
      try {
        fx.state.lteBand = "1:3";
        await fx.core.controls.lockBands({ lteBands: [3] });
        if (manual) fx.state.lteBand = "7";
        const lock = await fx.core.controls.lockBands({ nrBands: widen ? "all" : [78] });
        const { nrBand, nsaBand } = fx.state;
        fx.state.executedCommands.length = 0;
        await net.downAfter(lock, 3);
        assert.equal(fx.state.lteBand, manual ? "7" : "1:3");
        assert.equal(!!net.rolledBack(), !(manual && widen));
        if (manual && widen) assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], [nrBand, nsaBand]);
        if (!widen) assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], ["41:78", "28:78"]);
        if (manual) assert.ok(!fx.state.executedCommands.some(c => c.startsWith('AT+QNWPREFCFG="lte_band",')));
      } finally { await fx.cleanup(); }
    });
  }

  for (const edit of ["lte", "nsa", "mode", "multiple", "none"] as const) {
    it(`honors manual ${edit} changes between a band and a cell request on Quectel`, async () => {
      const fx = runtimeFixture();
      const net = safetyNet(fx);
      try {
        await fx.core.controls.lockBands({ lteBands: [1] });
        if (edit === "lte" || edit === "multiple") fx.state.lteBand = "7";
        if (edit === "nsa") fx.state.nsaBand = "28";
        if (edit === "mode") fx.state.modePref = "LTE";
        const { lteBand, nrBand, nsaBand, modePref } = fx.state;
        const lock = await fx.core.controls.lockCell(edit === "multiple"
          ? { rat: "LTE", band: 3, arfcn: 1850, pci: 211, more: [{ band: 1, arfcn: 300, pci: 142 }] }
          : { rat: "NR", band: 78, arfcn: 650000, pci: 142 });
        const key = edit === "multiple" ? "lock4g" : "lock5g";
        assert.notEqual(fx.state[key], "0");
        await net.downAfter(lock, 3);
        assert.equal(fx.state[key], "0");
        if (edit === "none") assert.notEqual(fx.state.lteBand, "1");
        else assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref], [lteBand, nrBand, nsaBand, modePref]);
      } finally { await fx.cleanup(); }
    });
  }

  it("keeps a replacement NR mask between locks across a restart", async () => {
    const dir = tempDir("fengsui-band-edit-");
    let fx = runtimeFixture({ dir });
    try {
      safetyNet(fx);
      fx.state.lteBand = "1:3";
      await fx.core.controls.lockBands({ nrBands: [78] });
      fx.state.nrBand = "41";
      fx.state.nsaBand = "28";
      const lock = await fx.core.controls.lockBands({ lteBands: [3] });
      const { lteBand, nrBand, nsaBand } = fx.state;
      await fx.cleanup(true);
      fx = runtimeFixture({ dir });
      Object.assign(fx.state, { lteBand, nrBand, nsaBand, serving: "none" });
      const clock = Date.parse(lock.updatedAtIso) + 180_000;
      const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
        lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
      heal.start();
      try {
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand], ["1:3", "41", "28"]);
      } finally { await heal.stop(); }
    } finally { await fx.cleanup(); }
  });

  it("an NR band lock is rolled back to the NR bands read before it", async () => {
    const fx = runtimeFixture();
    const net = safetyNet(fx);
    try {
      // Before the lock: LTE on two bands, NR on every band the module has
      fx.state.lteBand = "1:3";
      fx.state.nrBand = MODULE_NR_BANDS;
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([fx.state.lteBand, fx.state.nrBand], ["1:3", "78"]);
      await net.downAfter(lock, 3);
      assert.deepEqual([fx.state.lteBand, fx.state.nrBand], ["1:3", MODULE_NR_BANDS], "NR back on every band, LTE as it was");
      assert.equal(fx.applied.at(-1)?.action, "auto_unlock_rf_locks");
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
      assert.match(net.rolledBack(), /the band setting from before the lock was written back/);
    } finally {
      await fx.cleanup();
    }
  });

  for (const firstNr of [true, false]) {
    for (const change of ["ordinary", "restart", "again", "edit", "spacing"] as const) {
      it(`keeps a confirmed Quectel cell while recovering the other radio (${firstNr ? "NR" : "LTE"} first, ${change})`, async () => {
        const fx = runtimeFixture();
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now(), online = true;
        const create = () => new WanSelfHeal({ scheduler, controls, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeFetch: async () => {
            if (!online) throw new Error("offline");
            return new Response(null, { status: 204 });
          } });
        let heal = create();
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211, more: [{ band: 1, arfcn: 300, pci: 142 }] } as const;
          const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          const settle = async (lock: PersistedLockState) => {
            const snap = await monitor.refreshTelemetry();
            assert.ok(snap);
            for (const sec of [1, 61, 121]) {
              clock = Date.parse(lock.updatedAtIso) + sec * 1000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            }
            assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
          };
          const prior = await controls.lockCell(firstNr ? nr : lte);
          await settle(prior);
          const next = firstNr ? lte : nr;
          let lock = await controls.lockCell(next);
          if (change === "again") {
            await settle(lock);
            lock = await controls.lockCell({ ...next, pci: 45 });
          }
          if (change === "edit" && firstNr) fx.state.lock5g = "211,650000,30,78";
          if (change === "edit" && !firstNr) fx.state.lock4g = "2,1850,211,300,211";
          if (change === "spacing" && firstNr) fx.state.lock5g = "142,650000,15,78";
          const { lock4g, lock5g } = fx.state;
          fx.state.serving = "none";
          online = false;
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          if (change === "restart") {
            await heal.stop();
            clock = Date.parse(lock.updatedAtIso) + 60_000;
            heal = create();
            heal.start();
          }
          fx.state.executedCommands.length = 0;
          for (const sec of [120, 150, 180]) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          const edited = change === "edit" || (change === "spacing" && firstNr);
          assert.deepEqual([fx.state.lock4g, fx.state.lock5g], edited ? [lock4g, lock5g] : firstNr ? ["0", lock5g] : [lock4g, "0"]);
          assert.deepEqual(fx.state.executedCommands.filter(c => c.startsWith("AT+QNWLOCK=") && c.endsWith(",0")),
            edited ? [] : [firstNr ? 'AT+QNWLOCK="common/4g",0' : 'AT+QNWLOCK="common/5g",0']);
          if (!edited) assert.deepEqual(controls.getPersistedLockState().cellLock, prior.cellLock);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  it("rolls back both Quectel cell targets from one watch, in either order, unless another owner changed one", async () => {
    const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211, more: [{ band: 1, arfcn: 300, pci: 142 }] } as const;
    const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
    for (const firstNr of [true, false]) {
      for (const edit of [false, true]) {
        const fx = runtimeFixture();
        try {
          const net = safetyNet(fx);
          await fx.core.controls.lockCell(firstNr ? nr : lte);
          const lock = await fx.core.controls.lockCell(firstNr ? lte : nr);
          if (edit && firstNr) fx.state.lock5g = "211,650000,30,78";
          if (edit && !firstNr) fx.state.lock4g = "2,1850,211,300,211";
          const before = [fx.state.lock4g, fx.state.lock5g];
          await net.downAfter(lock, 3);
          assert.deepEqual([fx.state.lock4g, fx.state.lock5g], edit ? before : ["0", "0"]);
          assert.equal(!!net.rolledBack(), !edit);
        } finally { await fx.cleanup(); }
      }
    }
  });

  for (const first of ["LTE", "NR", "band"]) for (const edited of [true, false]) {
    it(`keeps the previous Quectel watch when a new radio remains free (${first}, edit ${edited})`, async () => {
      const fx = runtimeFixture();
      try {
        const net = safetyNet(fx);
        const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
        const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
        const { controls } = fx.core;
        const lock = first === "band" ? await controls.lockBands({ lteBands: [3] }) : await controls.lockCell(first === "NR" ? nr : lte);
        const field = first === "NR" ? "lock4g" : "lock5g";
        const original = fx.state[field];
        let ignored = "";
        Object.defineProperty(fx.state, field, {
          configurable: true, get: () => original, set: (s: string) => { ignored = s; },
        });
        const result = await controls.lockCell(first === "NR" ? lte : nr);
        assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
        assert.deepEqual(result, lock);
        assert.notEqual(ignored, original);
        Object.defineProperty(fx.state, field, { writable: true, value: edited ? ignored : original });
        await net.downAfter(lock, 3);
        assert.equal(fx.state[field], edited ? ignored : original);
        if (!edited) assert.ok(net.rolledBack());
      } finally { await fx.cleanup(); }
    });
  }

  for (const edited of [true, false]) {
    it(`keeps a watched Quectel cell after an ignored replacement (later manual change ${edited})`, async () => {
      const fx = runtimeFixture();
      try {
        const net = safetyNet(fx);
        const first = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
        const old = await fx.core.controls.lockCell(first);
        let lock = fx.state.lock4g;
        Object.defineProperty(fx.state, "lock4g", {
          get: () => lock,
          set: (s: string) => { if (!s.includes("212")) lock = s; },
        });
        const next = await fx.core.controls.lockCell({ ...first, pci: 212 });
        assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
        assert.deepEqual(next, old);
        if (edited) lock = lock.replace("211", "214");
        const expected = edited ? lock : "0";
        await net.downAfter(next, 3);
        assert.equal(fx.state.lock4g, expected);
        assert.equal(!!net.rolledBack(), !edited);
      } finally { await fx.cleanup(); }
    });
  }

  for (const manual of [true, false]) for (const firstNr of [false, true]) {
    for (const next of ["retry", "restart", "replaced"] as const) {
      it(`retires the confirmed LTE cell after a dual release failed (${manual ? "manual" : "auto"}, NR ${firstNr ? "first" : "last"}, ${next})`, async () => {
        const dir = tempDir("fengsui-cell-");
        const release4 = 'AT+QNWLOCK="common/4g",0';
        const release5 = 'AT+QNWLOCK="common/5g",0';
        const errors: string[] = [release5];
        let fx = runtimeFixture({ dir, atErrors: errors });
        let clock = Date.now();
        const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
          lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
        let heal = recovery();
        try {
          fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          await fx.core.controls.lockCell(firstNr ? nr : lte);
          const lock = await fx.core.controls.lockCell(firstNr ? lte : nr);
          const { lock4g, lock5g } = fx.state;
          fx.state.serving = "none";
          const snap = await fx.core.monitor.refreshTelemetry();
          assert.ok(snap);
          clock = Date.parse(lock.updatedAtIso) + (manual ? 179_000 : 180_000);
          if (manual) {
            await fx.core.controls.unlockAllLocks();
            assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
          }
          else await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.deepEqual([fx.state.lock4g, fx.state.lock5g], ["0", lock5g]);
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, false);
          assert.equal(fx.core.controls.getPersistedLockState().cellLock?.rat, "NR");
          assert.deepEqual(Object.keys(fx.stateStore.getState().selfHealLockWatch?.guardedCells ?? {}), ["NR"]);
          errors[0] = release4;
          if (next !== "retry") {
            // Restart FengSui, leaving the router and any successful mask releases intact.
            const { lteBand, nrBand, nsaBand, modePref, nrDisableMode } = fx.state;
            await heal.stop();
            await fx.cleanup(true);
            fx = runtimeFixture({ dir, atErrors: errors });
            Object.assign(fx.state, { lteBand, nrBand, nsaBand, modePref, nrDisableMode, serving: "none", lock4g: next === "replaced" ? lock4g : "0", lock5g });
            await fx.core.monitor.refreshTelemetry();
            heal = recovery();
            heal.start();
          }
          fx.state.executedCommands.length = 0;
          clock += SELF_HEAL_RETRY_MS;
          const fresh = await fx.core.monitor.refreshTelemetry();
          assert.ok(fresh);
          await heal.ingestTelemetry({ ...fresh, capturedAtMs: clock });
          assert.deepEqual(fx.state.executedCommands.filter(c => c === release4 || c === release5), next === "replaced" ? [] : [release5]);
          assert.deepEqual([fx.state.lock4g, fx.state.lock5g], next === "replaced" ? [lock4g, lock5g] : ["0", "0"]);
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
          if (next !== "replaced") assert.equal(fx.applied.at(-1)?.check?.readback, "match");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const restart of [false, true]) {
    it(`preserves a confirmed cell and its scoped fallback when bands are widened${restart ? " across a restart" : ""}`, async () => {
      const dir = tempDir("fengsui-cell-widen-");
      let fx = runtimeFixture({ dir });
      let clock = Date.now();
      const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
        lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
      let heal = recovery();
      try {
        fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        const lock = await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
        assert.equal(fx.state.lock4g, "1,1850,211");
        assert.equal(lock.mode, "cell_lock");
        assert.deepEqual(lock.cellLock, cell.cellLock);
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.kind, "cell");
        const { lteBand, nrBand, nsaBand, lock4g } = fx.state;
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = runtimeFixture({ dir });
          Object.assign(fx.state, { lteBand, nrBand, nsaBand, lock4g });
          heal = recovery();
          heal.start();
        }
        fx.state.serving = "none";
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        clock = Date.parse(lock.updatedAtIso) + 3 * 60_000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        assert.equal(fx.state.lock4g, "0");
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand], [lteBand, nrBand, nsaBand]);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const kind of ["band", "cell"] as const) {
    for (const restart of [false, true]) {
      it(`does not roll back a retained frequency a second time after ${kind} recovery and ${restart ? "restart" : "reconfiguration"}`, async () => {
        const dir = tempDir("fengsui-settled-");
        let fx = runtimeFixture({ dir });
        let clock = Date.now(), probes = 0;
        const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
          lockRollbackAfterMs: 180_000, reconnectAfterMs: 0, now: () => clock, log: () => undefined,
          lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
        let heal = recovery();
        try {
          fx.state.lteBand = "1";
          fx.state.serving = "none";
          const snap = await fx.core.monitor.refreshTelemetry();
          assert.ok(snap);
          fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          heal.start();
          const lock = kind === "cell"
            ? await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })
            : await fx.core.controls.lockBands({ lteBands: [3] });
          const down = async (ms: number) => {
            for (const sec of [120, 150, 180]) {
              clock = ms + sec * 1000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            }
          };
          await down(Date.parse(lock.updatedAtIso));
          const kept = fx.core.controls.getPersistedLockState();
          assert.equal(fx.applied.at(-1)?.action, "auto_unlock_rf_locks");
          assert.deepEqual([kept.mode, kept.lteBands], ["band_lock", [1]]);
          assert.equal(fx.state.lteBand, "1");
          assert.equal(heal.lockDeadlineMs, null);
          const attempts = probes;
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = runtimeFixture({ dir });
            Object.assign(fx.state, { lteBand: "1", serving: "none" });
            heal = recovery();
            heal.start();
          } else heal.reconfigure();
          assert.equal(heal.lockDeadlineMs, null);
          assert.deepEqual(fx.stateStore.getState().selfHealLockWatch, { lockUpdatedAtIso: kept.updatedAtIso, settled: true });
          const writes = fx.applied.length;
          await down(clock);
          assert.equal(fx.applied.length, writes);
          assert.equal(probes, attempts);
          assert.equal(fx.state.lteBand, "1");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const [change, both, restart] of [
    ["missing", false, false], ["missing", true, true], ["still missing", false, true],
    ["unlocked", false, false], ["replaced", false, true], ["unlocked", true, true],
  ] as const) {
    it(`keeps a cell-only watch scoped when widening ${both ? "both radios" : "NR"} with the LTE cell ${change}${restart ? " across restart" : ""}`, async () => {
      const dir = tempDir("fengsui-cell-proof-");
      const errors: string[] = [];
      const open = () => runtimeFixture({ dir, atErrors: errors });
      let fx = open();
      let clock = Date.now(), probes = 0;
      const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
        lockRollbackAfterMs: 180_000, reconnectAfterMs: 0, now: () => clock, log: () => undefined,
        lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
      let heal = recovery();
      try {
        fx.state.lteBand = "1:3";
        fx.state.modePref = "LTE";
        fx.state.serving = "none";
        const snap = await fx.core.monitor.refreshTelemetry();
        assert.ok(snap);
        fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        heal.start();
        const cell = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        const missing = change === "missing" || change === "still missing";
        if (missing) errors.push('AT+QNWLOCK="common/4g"');
        else fx.state.lock4g = change === "unlocked" ? "0" : "1,300,142";
        const lock = await fx.core.controls.lockBands(both ? { lteBands: "all", nrBands: "all" } : { nrBands: "all" });
        if (change !== "still missing") errors.length = 0;
        const { lteBand, nrBand, nsaBand, lock4g, modePref } = fx.state;
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = open();
          Object.assign(fx.state, { lteBand, nrBand, nsaBand, lock4g, modePref, serving: "none" });
          heal = recovery();
          heal.start();
        }
        fx.state.executedCommands.length = 0;
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref], [lteBand, nrBand, nsaBand, "LTE"]);
        assert.deepEqual(lock.cellLock, missing ? cell.cellLock : null);
        assert.equal(probes > 0, missing);
        const applied = change === "missing";
        assert.equal(fx.state.lock4g, applied ? "0" : lock4g);
        assert.deepEqual(fx.state.executedCommands.filter(c => /^AT\+(?:QNWLOCK|QNWPREFCFG)="[^"]+",/.test(c)),
          applied ? ['AT+QNWLOCK="common/4g",0'] : []);
        assert.equal(heal.lockDeadlineMs !== null, change === "still missing");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("does not adopt a cell the owner replaced outside FengSui while widening bands", async () => {
    const fx = runtimeFixture();
    try {
      const net = safetyNet(fx);
      await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      fx.state.lock4g = "1,300,142";
      const all = await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
      assert.equal(all.cellLock, null);
      await net.downAfter(all, 3);
      assert.equal(fx.state.lock4g, "1,300,142");
    } finally { await fx.cleanup(); }
  });

  it("never adopts an existing lock as a second target from this watch", async () => {
    const fx = runtimeFixture();
    try {
      const net = safetyNet(fx);
      fx.state.lock5g = "142,650000,30,78";
      const lock = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      await net.downAfter(lock, 3);
      assert.deepEqual([fx.state.lock4g, fx.state.lock5g], ["1,1850,211", "142,650000,30,78"]);
      assert.equal(net.rolledBack(), "");
    } finally { await fx.cleanup(); }
  });

  for (const restart of [false, true]) {
    for (const change of ["refused bands", "ignored bands", "partial band unlock", "partial cell unlock", "refused cell",
      "ignored cell", "ignored after owner unlock", "first LTE", "first NR", "first several", "ignored cell after bands"] as const) {
      it(`honors a Quectel manual selection after ${change} (restart ${restart})`, async () => {
        const dir = tempDir("fengsui-manual-");
        let refuse = "";
        const opts = { dir, noNsaReadback: change === "ignored bands", refuseCommand: (cmd: string) => !!refuse && cmd.startsWith(refuse) };
        let fx = runtimeFixture(opts);
        let clock = Date.now();
        const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
          lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
        let heal = recovery();
        try {
          const { controls } = fx.core;
          controls.onExperimentalLock = event => heal.guardExperimentalLock(event);
          const first = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          const band = change.includes("band");
          const field = change === "first NR" ? "lock5g" : band && change !== "ignored cell after bands" ? "lteBand" : "lock4g";
          if (band) {
            await controls.lockBands({ lteBands: [3] });
            fx.state.lteBand = "1:3";
          } else if (!change.startsWith("first")) await controls.lockCell(first);
          if (field === "lock4g" && !band) fx.state.lock4g = change === "ignored after owner unlock" ? "0" : "1,1850,209";
          if (field === "lock5g") fx.state.lock5g = "139,650000,30,78";
          const rejected = change.startsWith("refused") || change.startsWith("partial");
          const kept = fx.state[field];
          let requested = "";
          if (rejected) refuse = band ? 'AT+QNWPREFCFG="lte_band",' : 'AT+QNWLOCK="common/4g",';
          else Object.defineProperty(fx.state, field, {
            configurable: true, get: () => kept, set: (s: string) => { requested = s; },
          });
          const attempt = change.startsWith("partial") ? controls.unlockAllLocks()
            : field === "lteBand" ? controls.lockBands({ lteBands: [3, 7] })
            : field === "lock5g" ? controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })
            : change === "first several" ? controls.lockCell({ ...first, more: [{ band: 3, arfcn: 1850, pci: 212 }] })
            : controls.lockCell({ ...first, pci: 212 });
          if (change.startsWith("refused")) await assert.rejects(attempt);
          else {
            await attempt;
            assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
            if (!rejected) assert.ok(requested);
          }
          refuse = "";
          assert.equal(fx.state[field], kept);
          const manual = rejected ? band ? "3" : "1,1850,211" : requested;
          Object.defineProperty(fx.state, field, { writable: true, value: manual });
          if (restart) {
            const { lock4g, lock5g, lteBand, nrBand, nsaBand } = fx.state;
            await heal.stop();
            await fx.cleanup(true);
            fx = runtimeFixture(opts);
            Object.assign(fx.state, { lock4g, lock5g, lteBand, nrBand, nsaBand });
            heal = recovery();
          }
          fx.state.serving = "none";
          const snap = await fx.core.monitor.refreshTelemetry();
          assert.ok(snap);
          if (restart) heal.start();
          clock = Date.now() + 4 * 60_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.equal(fx.state[field], manual);
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.guard, undefined);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const prior of ["band", "cell"] as const) {
    for (const action of ["reject", "ignore", "partial unlock"] as const) {
      it(`keeps the original Quectel ${prior} watch after ${action} when the owner made no change`, async () => {
        let refuse = "";
        const fx = runtimeFixture({ refuseCommand: cmd => !!refuse && cmd.startsWith(refuse) });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          const cell = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          const field = prior === "band" ? "lteBand" : "lock4g";
          const start = fx.state[field];
          const first = prior === "band" ? await controls.lockBands({ lteBands: [3] }) : await controls.lockCell(cell);
          const original = fx.state[field];
          assert.notEqual(start, original);
          if (action === "ignore") Object.defineProperty(fx.state, field, {
            configurable: true, get: () => original, set: () => { /* The modem ignored this command. */ },
          });
          else refuse = prior === "band" ? 'AT+QNWPREFCFG="lte_band",' : 'AT+QNWLOCK="common/4g",';
          const attempt = action === "partial unlock" ? controls.unlockAllLocks() :
            prior === "band" ? controls.lockBands({ lteBands: [3, 7] }) : controls.lockCell({ ...cell, pci: 212 });
          if (action === "reject") await assert.rejects(attempt);
          else await attempt;
          assert.equal(fx.state[field], original);
          refuse = "";
          if (action === "ignore") Object.defineProperty(fx.state, field, { writable: true, value: original });
          await net.downAfter(first, 3);
          assert.equal(fx.state[field], start);
          assert.ok(net.rolledBack());
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const prior of ["LTE", "NR", "none"] as const) {
    for (const noNsaReadback of [true, false]) {
      it(`preserves separate Quectel choices after a manual band edit (${prior}, missing NSA ${noNsaReadback})`, async () => {
        const fx = runtimeFixture({ noNsaReadback });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          if (prior === "LTE") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          if (prior === "NR") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          const { lock4g, lock5g, nrBand, nsaBand } = fx.state;
          fx.state.lteBand = "1:3";
          if (!noNsaReadback) {
            const first = await controls.lockBands({ lteBands: [3] });
            await net.downAfter(first, 3);
            assert.equal(fx.state.lteBand, "1:3");
            assert.equal(controls.getPersistedLockState().cellLock?.rat ?? "none", prior);
          }
          const next = await controls.lockBands({ nrBands: [78] });
          const index = fx.state.executedCommands.length;
          await net.downAfter(next, 3);
          assert.deepEqual([fx.state.lteBand, fx.state.lock4g, fx.state.lock5g], ["1:3", lock4g, lock5g]);
          if (noNsaReadback) {
            assert.equal(net.rolledBack(), "");
            assert.equal(fx.state.executedCommands.slice(index).some(s => /^AT\+Q(?:NWLOCK|NWPREFCFG)="[^"]+",/.test(s)), false);
            assert.ok(net.alerts.length);
          } else {
            assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], [nrBand, nsaBand]);
            assert.equal(controls.getPersistedLockState().cellLock?.rat ?? "none", prior);
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const reversed of [true, false]) {
    it(`rejects an ignored single-cell request with extra Quectel candidates (reverse ${reversed})`, async () => {
      const fx = runtimeFixture();
      try {
        const net = safetyNet(fx);
        const original = reversed ? "2,300,142,1850,211" : "2,1850,211,300,142";
        let requested = "";
        Object.defineProperty(fx.state, "lock4g", {
          configurable: true, get: () => original, set: (s: string) => { requested = s; },
        });
        await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        assert.equal(fx.applied.at(-1)?.check?.readback, "mismatch");
        assert.equal(requested, "1,1850,211");
        Object.defineProperty(fx.state, "lock4g", { value: requested, writable: true });
        await net.downAfter({ ...fx.core.controls.getPersistedLockState(), updatedAtIso: new Date().toISOString() }, 3);
        assert.equal(fx.state.lock4g, requested);
      } finally { await fx.cleanup(); }
    });
  }

  for (const edit of ["band", "cell", "channel", "different candidate", "missing PCI only", "missing NR only"]) {
    it(`honors an explicit Quectel edit alongside a missing field (${edit})`, async () => {
      let partial = false;
      const fx = runtimeFixture({ refuseCommand: s => partial && s === 'AT+QNWPREFCFG="nr5g_band"' });
      try {
        const net = safetyNet(fx);
        const first = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
        const lock = edit === "band" ? await fx.core.controls.lockBands({ lteBands: [3] }) :
          await fx.core.controls.lockCell(edit === "different candidate" ? { ...first, more: [{ band: 1, arfcn: 300, pci: 142 }] } : first);
        const { lteBand, lock4g } = fx.state;
        if (edit === "cell") fx.state.lock4g = "1,1850,209";
        if (edit === "channel") fx.state.lock4g = "1,300,";
        if (edit === "band") fx.state.lteBand = "1:3";
        if (edit === "different candidate") fx.state.lock4g = "2,1850,211,301,";
        if (edit === "missing PCI only") fx.state.lock4g = "1,1850,";
        partial = edit !== "channel" && edit !== "missing PCI only" && edit !== "different candidate";
        await net.downAfter(lock, 3);
        assert.equal(net.rolledBack(), "");
        partial = false;
        Object.assign(fx.state, { lteBand, lock4g });
        await net.downAfter(lock, 10);
        if (edit.startsWith("missing")) {
          assert.equal(fx.state.lock4g, "0");
          assert.ok(net.rolledBack());
        } else {
          assert.equal(net.rolledBack(), "");
          assert.deepEqual([fx.state.lteBand, fx.state.lock4g], [lteBand, lock4g]);
        }
      } finally { await fx.cleanup(); }
    });
  }

  for (const step of ["recovery", "bands", "cell"] as const) {
    it(`defers an incomplete second Quectel candidate during ${step} without dropping the watch`, async () => {
      let refuse = "";
      const fx = runtimeFixture({ refuseCommand: s => !!refuse && s.startsWith(refuse) });
      try {
        const net = safetyNet(fx);
        const first = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
        const lock = await fx.core.controls.lockCell({ ...first, more: [{ band: 1, arfcn: 300, pci: 142 }] });
        const original = fx.state.lock4g;
        fx.state.lock4g = "2,1850,211,300";
        if (step === "recovery") {
          await net.downAfter(lock, 3);
          assert.equal(fx.state.lock4g, "2,1850,211,300");
        } else {
          refuse = step === "bands" ? 'AT+QNWPREFCFG="lte_band",' : 'AT+QNWLOCK="common/4g",';
          await assert.rejects(step === "bands" ? fx.core.controls.lockBands({ lteBands: [3] }) : fx.core.controls.lockCell(first));
          refuse = "";
        }
        fx.state.lock4g = original;
        await net.downAfter(lock, 10);
        assert.equal(fx.state.lock4g, "0");
        assert.ok(net.rolledBack());
      } finally { await fx.cleanup(); }
    });
  }

  for (const short of ["2,1850,,300,142", "2,1850,-1,300,142", "2,,211,300,142", "2,1850,211,300", "1,1850,"] as const) {
    for (const replaced of [true, false]) {
      it(`requires every candidate even when the initial Quectel answer was incomplete (${short}, edited ${replaced})`, async () => {
        const fx = runtimeFixture();
        try {
          const net = safetyNet(fx);
          let actual = "0", partial = true;
          Object.defineProperty(fx.state, "lock4g", {
            get: () => actual === "0" || !partial ? actual : short,
            set: (s: string) => { actual = s; },
          });
          const lock = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211, more: [{ band: 1, arfcn: 300, pci: 142 }] });
          assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
          const original = actual;
          if (replaced) actual = actual.replace("211", "209");
          const held = actual;
          assert.notEqual(held, "0");
          await net.downAfter(lock, 3);
          assert.equal(actual, held);
          assert.equal(net.rolledBack(), "");
          partial = false;
          await net.downAfter(lock, 10);
          assert.equal(actual, replaced ? held : "0");
          assert.equal(!!net.rolledBack(), !replaced);
          assert.equal(original, "2,1850,211,300,142");
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const rat of ["LTE", "NR"] as const) {
    for (const stage of ["paired", "single", "first partial", "renewed", "multi"] as const) {
      if (stage === "multi" && rat === "NR") continue;
      for (const manual of [true, false]) {
        it(`requires ${rat} evidence even after another partial cell reply (${stage}, manual ${manual})`, async () => {
          const field = rat === "LTE" ? "lock4g" : "lock5g";
          const read = `AT+QNWLOCK="common/${rat === "LTE" ? 4 : 5}g"`;
          const clear = `${read},0`;
          let blind = false, clearing = 0;
          const fx = runtimeFixture({ refuseCommand: s => {
            if (s === clear) clearing++;
            return blind && (s === read || s === clear);
          } });
          try {
            const net = safetyNet(fx);
            const { controls } = fx.core;
            const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
            const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
            blind = stage === "single" || stage === "multi" || stage === "first partial";
            let lock = await controls.lockCell(stage === "multi" ? { ...lte, more: [{ band: 3, arfcn: 1850, pci: 212 }] } : rat === "LTE" ? lte : nr);
            blind = true;
            if (stage === "paired" || stage === "first partial") lock = await controls.lockCell(rat === "LTE" ? nr : lte);
            if (stage === "renewed") lock = await controls.lockCell(rat === "LTE" ? lte : nr);
            const original = fx.state[field];
            assert.notEqual(original, "0");
            if (manual) {
              const result = await controls.unlockAllLocks();
              assert.notEqual(result.mode, "unlocked");
              assert.notEqual(fx.applied.at(-1)?.check?.readback, "match");
              assert.equal(clearing, 1);
            } else {
              const other = original.replace(rat === "LTE" ? "211" : "142", "209");
              fx.state[field] = other;
              await net.downAfter(lock, 3);
              assert.equal(clearing, 0);
              assert.equal(fx.state[field], other);
              assert.equal(net.rolledBack(), "");
              fx.state[field] = original;
            }
            blind = false;
            await net.downAfter(lock, 10);
            assert.equal(fx.state[field], "0");
            assert.ok(net.rolledBack());
          } finally { await fx.cleanup(); }
        });
      }
    }
  }

  for (const [command, key] of [
    ["lte_band", "lteBand"], ["nr5g_band", "nrBand"], ["nsa_nr5g_band", "nsaBand"], ["mode_pref", "modePref"],
  ] as const) {
    for (const stage of ["other", "cell", "both", "edit", "same"] as const) {
      it(`carries forward an unanswered ${command} query after a ${stage} lock`, async () => {
        let skip = 0;
        const fx = runtimeFixture({ refuseCommand: s => s === `AT+QNWPREFCFG="${command}"` && skip > 0 && --skip === 0 });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          fx.state.modePref = "LTE";
          const snapshot = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref];
          const original = snapshot();
          const isNr = key === "nrBand" || key === "nsaBand";
          const fields = key === "modePref" ? { lteBands: [3], networkMode: "08" as const } :
            { lteBands: [3], nrBands: [78] };
          const other = key === "lteBand" ? { nrBands: [78] } : { lteBands: [3] };
          if (stage === "cell") await controls.lockCell(firstLte);
          skip = stage === "cell" ? 1 : 2;
          const lock = stage === "cell" ? await controls.lockCell(firstNr) :
            await controls.lockBands(stage === "other" ? other : fields);
          assert.equal(skip, 0);
          if (stage === "edit" || stage === "same") {
            fx.state[key] = stage === "edit" ? (isNr ? "41" : key === "lteBand" ? "7" : "AUTO") :
              (key === "nrBand" ? "41:78" : key === "nsaBand" ? "28:78" : key === "lteBand" ? "1:3:7" : "LTE");
          }
          const current = snapshot();
          await net.downAfter(lock, 3);
          if (stage === "edit") {
            assert.equal(net.rolledBack(), "");
            assert.deepEqual(snapshot(), current);
          } else {
            assert.ok(net.rolledBack());
            assert.deepEqual(snapshot(), original);
            assert.deepEqual([fx.state.lock4g, fx.state.lock5g], ["0", "0"]);
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const nsa of [true, false]) {
    it(`observes a late owner edit to the independent ${nsa ? "NSA" : "SA"} choice after a successful LTE write`, async () => {
      let blind = false;
      const read = `AT+QNWPREFCFG="${nsa ? "nsa_nr5g_band" : "nr5g_band"}"`;
      const fx = runtimeFixture({ refuseCommand: s => {
        if (!blind || s !== read) return false;
        blind = false;
        return true;
      } });
      try {
        const net = safetyNet(fx);
        await fx.core.controls.lockBands({ nrBands: [78] });
        if (nsa) fx.state.nsaBand = "28";
        else fx.state.nrBand = "41";
        const prior = [fx.state.nrBand, fx.state.nsaBand];
        blind = true;
        const lock = await fx.core.controls.lockBands({ lteBands: [3] });
        assert.equal(blind, false);
        assert.equal(fx.applied.at(-1)?.check?.readback, "match");
        await net.downAfter(lock, 3);
        assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], prior);
        assert.equal(fx.state.lteBand, "1:3:7");
        assert.ok(net.rolledBack());
      } finally { await fx.cleanup(); }
    });
  }

  const firstLte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
  const firstNr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
  const fibocomFixture = { brand: "fibocom", qmodem: true, ati: "Fibocom Wireless Inc.\nFM160-EAU\n\nOK\n" } as const;
  for (const rat of ["LTE", "NR"] as const) {
    for (const fibocom of [false, true]) {
      it(`merges only the remaining cell after a ${rat} lock on ${fibocom ? "Fibocom" : "Quectel"}`, async () => {
        const fx = runtimeFixture(fibocom ? fibocomFixture : {});
        try {
          fx.state.dial.up = false;
          const net = safetyNet(fx);
          await fx.core.controls.lockCell(rat === "LTE" ? firstLte : firstNr);
          const lock = await fx.core.controls.lockCell(rat === "LTE" ? firstNr : firstLte);
          const watch = fx.stateStore.getState().selfHealLockWatch;
          assert.equal(!!watch?.guardedCells?.[rat], !fibocom);
          await net.downAfter(lock, 3);
          assert.ok(net.rolledBack());
          if (fibocom) assert.equal(fx.state.fibocomCellLock, "0");
          else assert.deepEqual([fx.state.lock4g, fx.state.lock5g], ["0", "0"]);
        } finally { await fx.cleanup(); }
      });

      for (const manual of [true, false]) {
        it(`keeps new ${rat} proof requirements after a manual band edit (Fibocom ${fibocom}, manual release ${manual})`, async () => {
          const read = fibocom ? "AT+GTCELLLOCK?" : `AT+QNWLOCK="common/${rat === "LTE" ? 4 : 5}g"`;
          const clear = fibocom ? "AT+GTCELLLOCK=0" : `${read},0`;
          let blind = false, clearing = 0;
          const fx = runtimeFixture({ ...(fibocom ? fibocomFixture : {}), refuseCommand: s => {
            if (s === clear) clearing++;
            return blind && (s === read || (manual && s === clear));
          } });
          try {
            fx.state.dial.up = false;
            const net = safetyNet(fx);
            const { controls } = fx.core;
            await controls.lockBands({ lteBands: [3] });
            if (fibocom) fx.state.fibocomAct = "17,6,2,101,541,578";
            else fx.state.lteBand = "7";
            blind = true;
            const lock = await controls.lockCell(rat === "LTE" ? firstLte : firstNr);
            assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
            const key = fibocom ? "fibocomCellLock" : rat === "LTE" ? "lock4g" : "lock5g";
            fx.state[key] = fx.state[key].replace("211", "209").replace("142", "139");
            const current = fx.state[key];
            if (manual) {
              const result = await controls.unlockAllLocks().catch(() => null);
              assert.notEqual(result?.mode, "unlocked");
              assert.notEqual(fx.applied.at(-1)?.check?.readback, "match");
            } else {
              await net.downAfter(lock, 3);
              assert.equal(clearing, 0);
              assert.equal(net.rolledBack(), "");
            }
            assert.equal(fx.state[key], current);
          } finally { await fx.cleanup(); }
        });
      }
    }

    for (const changed of ["edit", "clear"] as const) {
      for (const action of ["another cell", "bands"] as const) {
        it(`retires the observed ${rat} ${changed} across a successful lock of ${action}`, async () => {
          const field = rat === "LTE" ? "lock4g" : "lock5g";
          const read = `AT+QNWLOCK="common/${rat === "LTE" ? 4 : 5}g"`;
          let blind = false;
          const fx = runtimeFixture({ refuseCommand: s => {
            if (!blind || s !== read) return false;
            blind = false;
            return true;
          } });
          try {
            const net = safetyNet(fx);
            const { controls } = fx.core;
            await controls.lockCell(rat === "LTE" ? firstLte : firstNr);
            const original = fx.state[field];
            fx.state[field] = changed === "clear" ? "0" : original.replace("211", "209").replace("142", "139");
            blind = action === "bands";
            const lock = action === "bands" ? await controls.lockBands({ lteBands: [3] }) :
              await controls.lockCell(rat === "LTE" ? firstNr : firstLte);
            assert.equal(blind, false);
            assert.equal(fx.applied.at(-1)?.check?.readback, "match");
            fx.state[field] = original;
            await net.downAfter(lock, 3);
            assert.equal(fx.state[field], original);
            assert.equal(net.rolledBack(), "");
          } finally { await fx.cleanup(); }
        });
      }
    }
  }

  for (const family of ["fiberhome", "pinsu"] as const) {
    for (const rat of ["LTE", "NR"] as const) {
      it(`merges only the remaining cell on ${family} after switching from ${rat}`, async () => {
        const fixture = family === "fiberhome"
          ? { router: fiberhomeRouter({ header: null }), url: FIBERHOME_URL, password: FIBERHOME_PASSWORD }
          : { router: pinsuRouter(), url: PINSU_URL, password: PINSU_PASSWORD };
        const fx = runtimeFixture({ family, fetchImpl: fixture.router.mock.fetchImpl, url: fixture.url, username: "admin", password: fixture.password });
        try {
          safetyNet(fx);
          const { controls } = fx.core;
          await controls.lockCell(rat === "LTE" ? firstLte : firstNr);
          const lock = await controls.lockCell(rat === "LTE" ? firstNr : firstLte);
          assert.equal(fx.applied.at(-1)?.check?.readback, "match");
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.guardedCells?.[rat], undefined);
          const rollback = await controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true);
          assert.equal(rollback.applied, true);
          assert.equal(fx.applied.at(-1)?.check?.readback, "match");
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const field of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref"] as const) {
    for (const recovery of ["confirmed", "edited", "missing"] as const) {
      it(`accounts for a submitted ${field} choice after restart (${recovery})`, async () => {
        const dir = tempDir("fengsui-reading-");
        const query = `AT+QNWPREFCFG="${field}"`;
        let remaining = 2;
        let fx = runtimeFixture({ dir, refuseCommand: s => s === query && --remaining === 0 });
        let clock = Date.now();
        const recoveryService = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
          lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
        let heal = recoveryService();
        try {
          fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
          fx.state.modePref = "LTE";
          const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78], networkMode: "08" });
          const { lteBand, nrBand, nsaBand, modePref, nrDisableMode } = fx.state;
          assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
          await heal.stop();
          await fx.cleanup(true);
          fx = runtimeFixture({ dir, refuseCommand: s => recovery === "missing" && s === query });
          Object.assign(fx.state, { lteBand, nrBand, nsaBand, modePref, nrDisableMode, serving: "none" });
          if (recovery === "edited") {
            if (field === "lte_band") fx.state.lteBand = "7";
            if (field === "nr5g_band") fx.state.nrBand = "41";
            if (field === "nsa_nr5g_band") fx.state.nsaBand = "28";
            if (field === "mode_pref") fx.state.modePref = "AUTO";
          }
          const snapshot = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref];
          const before = snapshot();
          const snap = await fx.core.monitor.refreshTelemetry();
          assert.ok(snap);
          heal = recoveryService();
          heal.start();
          clock = Date.parse(lock.updatedAtIso) + 3 * 60_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.deepEqual(snapshot(), recovery === "confirmed" ? ["1:3:7", "41:78", "28:78", "LTE"] : before);
          if (recovery !== "confirmed") assert.equal(fx.state.executedCommands.some(s => /^AT\+QNWPREFCFG="\w+",/.test(s)), false);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte_band", "nr5g_band", "nsa_nr5g_band"] as const) {
    for (const changed of ["late", "still held", "owner", "cell"] as const) {
      it(`rechecks an uncertain ${side} release before recovering the remaining selection (${changed})`, async () => {
        let skip = 0;
        const fx = runtimeFixture({ refuseCommand: s => s === `AT+QNWPREFCFG="${side}"` && skip > 0 && --skip === 0 });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          const lte = side === "lte_band";
          if (changed === "cell") await controls.lockCell(firstLte);
          else await controls.lockBands({ lteBands: [3], nrBands: [78] });
          skip = 2;
          const lock = await controls.lockBands(lte ? { lteBands: "all" } : { nrBands: "all" });
          assert.equal(skip, 0);
          assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
          const { lteBand, nrBand, nsaBand } = fx.state;
          if (changed === "owner" || changed === "still held") {
            if (lte) fx.state.lteBand = changed === "owner" ? "7" : "3";
            else {
              fx.state.nrBand = changed === "owner" ? "41" : "78";
              fx.state.nsaBand = changed === "owner" ? "28" : "78";
            }
          }
          const snapshot = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand];
          const current = snapshot();
          await net.downAfter(lock, 3);
          if (changed === "owner") {
            assert.deepEqual(snapshot(), current);
            assert.equal(net.rolledBack(), "");
          } else if (changed === "cell") {
            assert.equal(fx.state.lock4g, "0");
            assert.deepEqual(snapshot(), current);
          } else if (changed === "late") {
            assert.deepEqual(snapshot(), lte ? [lteBand, "41:78", "28:78"] : ["1:3:7", nrBand, nsaBand]);
            assert.ok(net.rolledBack());
          } else if (lte) {
            assert.ok(net.rolledBack());
            assert.deepEqual(snapshot(), ["1:3:7", "41:78", "28:78"]);
          } else {
            // The other 5G subcommand was confirmed released. Seeing
            // both locked again must be treated as a fresh edit.
            assert.deepEqual(snapshot(), current);
            assert.equal(net.rolledBack(), "");
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const listModel of [false, true]) {
    for (const rat of ["LTE", "NR"] as const) {
      for (const missing of ["pci", "arfcn", "empty", "manual"] as const) {
        it(`requires proof of a FiberHome ${rat} selection, list ${listModel}, missing ${missing}`, async () => {
          const router = fiberhomeRouter({ model: listModel ? "LG6151M" : "LG6121F", header: null });
          const fx = runtimeFixture({ family: "fiberhome", username: "admin", url: FIBERHOME_URL, password: FIBERHOME_PASSWORD, fetchImpl: router.mock.fetchImpl });
          const key = listModel ? "app_get_cell_list" : "app_get_lockcell";
          let stored = router.store[key]!;
          const active = () => stored[listModel ? "enable" : "LockCellEnable"] === "1";
          let blind = missing !== "manual";
          Object.defineProperty(router.store, key, {
            set(value: Record<string, unknown>) { stored = value; },
            get() {
              if (!active() || !blind) return stored;
              if (missing === "empty") return {};
              const field = missing === "pci" ? "pci" : "arfcn";
              return listModel
                ? { ...stored, lock_cell: (stored["lock_cell"] as Record<string, unknown>[]).map(row => ({ ...row, [field]: "" })) }
                : { ...stored, [field === "pci" ? "LockPci" : "LockArfcn"]: "" };
            },
          });
          try {
            safetyNet(fx);
            const { controls } = fx.core;
            const lock = await controls.lockCell(rat === "LTE" ? firstLte : firstNr);
            assert.equal(fx.applied.at(-1)?.check?.readback, blind ? "unknown" : "match");
            assert.equal(lock.mode, "cell_lock");
            assert.ok(active());
            blind = true;
            if (missing === "manual") {
              const released = await controls.unlockAllLocks();
              assert.equal(released.mode === "unlocked", !active());
              assert.equal(fx.applied.at(-1)?.check?.readback === "match", !active());
            } else {
              const outcome = await controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true);
              assert.equal(outcome.applied, false);
              assert.ok(active());
            }
          } finally { await fx.cleanup(); }
        });
      }
    }
  }

  for (const rat of ["LTE", "NR"] as const) {
    for (const variant of ["current", "unknown", "changed", "prior"] as const) {
      it(`verifies a single-slot switch from ${rat} after one unreadable answer (${variant})`, async () => {
        let blind = false;
        const fx = runtimeFixture({ ...fibocomFixture, refuseCommand: s => blind && s === "AT+GTCELLLOCK?" });
        try {
          fx.state.dial.up = false;
          const net = safetyNet(fx);
          await fx.core.controls.lockCell(rat === "LTE" ? firstLte : firstNr);
          const prior = fx.state.fibocomCellLock;
          blind = true;
          const lock = await fx.core.controls.lockCell(rat === "LTE" ? firstNr : firstLte);
          assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
          blind = variant === "unknown";
          if (variant === "changed") fx.state.fibocomCellLock = fx.state.fibocomCellLock.replace("211", "209").replace("142", "139");
          if (variant === "prior") fx.state.fibocomCellLock = prior;
          const observed = fx.state.fibocomCellLock;
          await net.downAfter(lock, 3);
          assert.equal(fx.state.fibocomCellLock, variant === "current" ? "0" : observed);
          assert.equal(!!net.rolledBack(), variant === "current");
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte_band", "nr5g_band", "nsa_nr5g_band"] as const) {
    for (const variant of ["combined first", "separate then change", "separate then reapply"] as const) {
      it(`preserves the recovery scope after a delayed ${side} answer (${variant})`, async () => {
        let skip = 0;
        const fx = runtimeFixture({ refuseCommand: s => s === `AT+QNWPREFCFG="${side}"` && skip > 0 && --skip === 0 });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          const lte = side === "lte_band";
          const first = variant === "combined first";
          if (!first) await controls.lockBands({ lteBands: [3], nrBands: [78] });
          skip = 2;
          let lock = await controls.lockBands(lte ? { lteBands: "all", ...(first ? { nrBands: [78] } : {}) }
            : { nrBands: "all", ...(first ? { lteBands: [3] } : {}) });
          assert.equal(skip, 0);
          const { lteBand, nrBand, nsaBand } = fx.state;
          if (!first) {
            lock = await controls.lockBands(lte === (variant === "separate then reapply") ? { lteBands: [3, 7] } : { nrBands: [41, 78] });
          }
          await net.downAfter(lock, 3);
          assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand], [
            !first && lte ? lteBand : "1:3:7", !first && !lte ? nrBand : "41:78", !first && !lte ? nsaBand : "28:78",
          ]);
          assert.ok(net.rolledBack());
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const missing of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref"] as const) {
    for (const part of ["LTE", "NR", "both", "mode", "NR+mode"] as const) {
      for (const again of [false, true]) {
        it(`retires the whole later ${part} release after missing ${missing} (another change ${again})`, async () => {
          let skip = 0;
          const fx = runtimeFixture({ refuseCommand: s => s === `AT+QNWPREFCFG="${missing}"` && skip > 0 && --skip === 0 });
          try {
            const net = safetyNet(fx);
            const { controls } = fx.core;
            fx.state.modePref = "LTE";
            const lte = part === "LTE" || part === "both";
            const nr = part === "NR" || part === "both" || part === "NR+mode";
            const mode = part === "mode" || part === "NR+mode";
            await controls.lockBands({ lteBands: [3], nrBands: [78], networkMode: "08" });
            skip = 2;
            let lock = await controls.lockBands({
              ...(lte ? { lteBands: "all" as const } : part === "mode" ? { lteBands: [3] } : {}),
              ...(nr ? { nrBands: "all" as const } : {}), ...(mode ? { networkMode: "00" as const } : {}),
            });
            assert.equal(skip, 0);
            const { lteBand, nrBand, nsaBand, modePref } = fx.state;
            if (again) lock = await controls.lockBands({ lteBands: [7] });
            const start = fx.state.executedCommands.length;
            await net.downAfter(lock, 3);
            assert.ok(net.rolledBack());
            assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref],
              [lte ? lteBand : "1:3:7", nr ? nrBand : "41:78", nr ? nsaBand : "28:78", mode ? modePref : "LTE"]);
            const excluded = [...(lte && !again ? ["lte_band"] : []), ...(nr ? ["nr5g_band", "nsa_nr5g_band"] : []),
              ...(mode ? ["mode_pref", "nr5g_disable_mode"] : [])];
            assert.ok(!fx.state.executedCommands.slice(start).some(cmd => excluded.some(key => cmd.startsWith(`AT+QNWPREFCFG="${key}",`))));
          } finally { await fx.cleanup(); }
        });
      }
    }
  }

  for (const missing of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref"] as const) {
    for (const order of ["cell first", "cell last", "split", "together", "two cells"] as const) {
      it(`narrows to just the cell after a delayed ${missing} release (${order})`, async () => {
        let skip = 0;
        const fx = runtimeFixture({ refuseCommand: s => s === `AT+QNWPREFCFG="${missing}"` && skip > 0 && --skip === 0 });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          fx.state.modePref = "LTE";
          const cell = () => controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          if (order !== "cell last") await cell();
          const lte = missing === "lte_band";
          const mode = missing === "mode_pref";
          const split = order === "split" || order === "together";
          await controls.lockBands({ ...(lte || split || mode ? { lteBands: [3] } : {}),
            ...(!lte && !mode || split ? { nrBands: [78] } : {}), ...(mode ? { networkMode: "08" as const } : {}) });
          skip = 2;
          let lock = await controls.lockBands({ ...(lte || order === "together" || mode ? { lteBands: "all" as const } : {}),
            ...(!lte && !mode || order === "together" ? { nrBands: "all" as const } : {}), ...(mode ? { networkMode: "00" as const } : {}) });
          assert.equal(skip, 0);
          if (order === "split") lock = await controls.lockBands(lte || mode ? { nrBands: "all" } : { lteBands: "all" });
          if (order === "cell last") lock = await cell();
          if (order === "two cells") lock = await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          const { lteBand, nrBand, nsaBand, modePref } = fx.state;
          const start = fx.state.executedCommands.length;
          await net.downAfter(lock, 3);
          assert.ok(net.rolledBack());
          assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref], [lteBand, nrBand, nsaBand, modePref]);
          assert.equal(fx.state.lock4g, "0");
          assert.ok(!fx.state.executedCommands.slice(start).some(cmd => /^AT\+QNWPREFCFG="[^"]+",/.test(cmd)));
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const missing of ["nr5g_band", "nsa_nr5g_band", "mode_pref"] as const) {
    for (const stage of ["before", "after", "both"] as const) {
      it(`consumes a delayed ${missing} release across a second incomplete read (${stage})`, async () => {
        let n = 0;
        const fx = runtimeFixture({ refuseCommand: s => {
          if (s !== `AT+QNWPREFCFG="${missing}"`) return false;
          n++;
          return n === 4 || (n === 5 && stage !== "after") || (n === 6 && stage !== "before");
        } });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          fx.state.modePref = "LTE";
          const mode = missing === "mode_pref";
          await controls.lockBands({ lteBands: [3], nrBands: [78], networkMode: "08" });
          await controls.lockBands(mode ? { lteBands: [3], networkMode: "00" } : { nrBands: "all" });
          const { nrBand, nsaBand, modePref } = fx.state;
          const lock = await controls.lockBands({ lteBands: [7] });
          assert.equal(n, 6);
          await net.downAfter(lock, 3);
          assert.ok(net.rolledBack());
          assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref],
            ["1:3:7", mode ? "41:78" : nrBand, mode ? "28:78" : nsaBand, mode ? modePref : "LTE"]);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const field of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref"] as const) {
    for (const step of ["new form", "refused", "wait", "normal"] as const) {
      it(`closes a previous chain after the final ${field} release (${step})`, async () => {
        let skip = 0, reject = false;
        const fx = runtimeFixture({ refuseCommand: s => (s === `AT+QNWPREFCFG="${field}"` && skip > 0 && --skip === 0)
          || (reject && /^AT\+QNWPREFCFG="[^"]+",/.test(s)) });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          const mode = field === "mode_pref";
          const lte = field === "lte_band";
          if (mode) fx.state.modePref = "LTE";
          await controls.lockBands(mode ? { lteBands: [1, 3, 7], networkMode: "08" } : lte ? { lteBands: [3] } : { nrBands: [78] });
          if (step !== "normal") skip = 2;
          let lock = await controls.lockBands(mode ? { lteBands: [1, 3, 7], networkMode: "00" } : lte ? { lteBands: "all" } : { nrBands: "all" });
          assert.equal(skip, 0);
          const snapshot = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref, fx.state.nrDisableMode];
          const previous = snapshot();
          if (step !== "wait") {
            reject = step === "refused";
            const change = controls.lockBands(mode ? { lteBands: [3], nrBands: "all", networkMode: "08" }
              : lte ? { lteBands: [3], nrBands: "all" } : { lteBands: "all", nrBands: [78] });
            if (reject) await assert.rejects(change);
            else lock = await change;
          }
          reject = false;
          const start = fx.state.executedCommands.length;
          await net.downAfter(lock, 3);
          assert.deepEqual(snapshot(), previous);
          if (step === "refused" || step === "wait") {
            assert.equal(net.rolledBack(), "");
            assert.ok(!fx.state.executedCommands.slice(start).some(cmd => /^AT\+QNWPREFCFG="[^"]+",/.test(cmd)));
          } else assert.ok(net.rolledBack());
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const pref of ["LTE", "LTE:NR5G"] as const) {
    for (const part of ["lte_band", "nr5g_band", "nsa_nr5g_band", "common/4g", "common/5g"] as const) {
      it(`keeps a partial release after the modem reset ${pref} but retained ${part}`, async () => {
        const errors: string[] = [];
        const fx = runtimeFixture({ atErrors: errors });
        try {
          fx.state.modePref = pref;
          fx.state.nrDisableMode = pref === "LTE" ? "0" : "1";
          const net = safetyNet(fx);
          const { controls } = fx.core;
          if (part === "common/4g") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          else if (part === "common/5g") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          else await controls.lockBands({ lteBands: [3], nrBands: [78] });
          errors.push(`AT+${part.startsWith("common") ? "QNWLOCK" : "QNWPREFCFG"}="${part}",`);
          await controls.unlockAllLocks();
          errors.length = 0;
          assert.equal(fx.state.modePref, "AUTO");
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, false);
          await net.downAfter(controls.getPersistedLockState(), 3);
          assert.ok(net.rolledBack());
          assert.equal(fx.state.lock4g, "0");
          assert.equal(fx.state.lock5g, "0");
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const released of ["LTE", "NR", "mode"] as const) {
    for (const next of ["stop", "relock", "together"] as const) {
      it(`preserves the confirmed ${released} release during an independent rollback (${next})`, async () => {
        const fx = runtimeFixture();
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          fx.state.modePref = "LTE";
          const mode = released === "mode";
          const before = [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref];
          if (next !== "together") {
            await controls.lockBands(mode ? { lteBands: [3], networkMode: "08" } : { lteBands: [3], nrBands: [78] });
          }
          let lock = await controls.lockBands(mode ? { lteBands: [3], networkMode: "00" } :
            released === "LTE" ? { lteBands: "all", ...(next === "together" ? { nrBands: [78] } : {}) } :
            { nrBands: "all", ...(next === "together" ? { lteBands: [3] } : {}) });
          const { lteBand, nrBand, nsaBand, modePref } = fx.state;
          if (next === "relock") lock = await controls.lockBands(mode ? { lteBands: [3], networkMode: "08" } :
            released === "LTE" ? { lteBands: [3] } : { nrBands: [78] });
          const start = fx.state.executedCommands.length;
          await net.downAfter(lock, 3);
          assert.ok(net.rolledBack());
          const result = [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref];
          if (next === "together") {
            // A single combined change restores its full starting point.
            assert.deepEqual(result, before);
            return;
          }
          assert.deepEqual(result, [
            released === "LTE" ? lteBand : "1:3:7",
            released === "NR" ? nrBand : "41:78",
            released === "NR" ? nsaBand : "28:78",
            mode ? modePref : "LTE",
          ]);
          if (next !== "relock") {
            const forbidden = mode ? ["mode_pref", "nr5g_disable_mode"] : released === "LTE" ? ["lte_band"] : ["nr5g_band", "nsa_nr5g_band"];
            assert.ok(!fx.state.executedCommands.slice(start).some(cmd => forbidden.some(key => cmd.startsWith(`AT+QNWPREFCFG="${key}",`))));
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const [pref, disable] of [["AUTO", "0"], ["LTE:NR5G", "1"], ["LTE", "1"]] as const) {
    for (const point of ["initial", "restore"] as const) for (const outcome of ["rejected", "ignored"] as const) {
      for (const restart of [false, true]) for (const band of ["3", "1:3:7"] as const) {
        it(`recovers a split mode write (${pref}, ${point} ${outcome}, restart ${restart}, LTE ${band})`, async () => {
          const dir = tempDir("fengsui-mode-parts-");
          let fail = point === "initial";
          let failed = false;
          const refuseCommand = (s: string) => {
            if (!fail || outcome !== "rejected" || !s.startsWith('AT+QNWPREFCFG="mode_pref",')) return false;
            failed = true;
            return true;
          };
          let fx = runtimeFixture({ dir, refuseCommand });
          let clock = Date.now();
          const alerts: string[] = [];
          const recoveryService = () => {
            fx.core.scheduler.on("alert", (a: AlertEventRecord) => alerts.push(a.code));
            const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
              lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
            fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
            return heal;
          };
          let heal = recoveryService();
          try {
            fx.state.lteBand = band;
            fx.state.nrDisableMode = disable;
            let stored: string = pref;
            Object.defineProperty(fx.state, "modePref", {
              configurable: true, get: () => stored, set: (s: string) => {
                if (fail && outcome === "ignored") failed = true;
                else stored = s;
              },
            });
            const apply = fx.core.controls.lockBands({ lteBands: [3], networkMode: "08" });
            if (point === "initial" && outcome === "rejected") await assert.rejects(apply);
            else await apply;
            const lock = fx.core.controls.getPersistedLockState();
            assert.equal(fx.state.nrDisableMode, "2");
            const down = async (minutes: number) => {
              fx.state.serving = "none";
              const snap = await fx.core.monitor.refreshTelemetry({ ignoreCooldown: true });
              assert.ok(snap);
              clock = Date.parse(lock.updatedAtIso) + minutes * 60_000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            };
            if (point === "restore") {
              fail = true;
              await down(3);
              assert.ok(!alerts.includes("LOCK_ROLLED_BACK"));
            }
            assert.ok(failed);
            fail = false;
            assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, false);
            if (restart) {
              const { lteBand, modePref, nrDisableMode } = fx.state;
              await heal.stop();
              await fx.cleanup(true);
              fx = runtimeFixture({ dir });
              Object.assign(fx.state, { lteBand, modePref, nrDisableMode, serving: "none" });
              await fx.core.monitor.refreshTelemetry();
              heal = recoveryService();
              heal.start();
            }
            const start = fx.state.executedCommands.length;
            await down(point === "initial" ? 3 : 10);
            assert.deepEqual([fx.state.modePref, fx.state.nrDisableMode, fx.state.lteBand], [pref, disable, band]);
            assert.ok(alerts.includes("LOCK_ROLLED_BACK"));
            const resumed = fx.state.executedCommands.slice(start).filter(s => /^AT\+QNWPREFCFG="(?:mode_pref|nr5g_disable_mode)",/.test(s));
            assert.deepEqual(resumed, [point === "initial" ? `AT+QNWPREFCFG="nr5g_disable_mode",${disable}` : `AT+QNWPREFCFG="mode_pref",${pref}`]);
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
  }

  for (const failed of [false, true]) for (const owner of ["preference", "disable", "missing", "none"] as const) {
    it(`rechecks both parts before mode recovery (partial ${failed}, ${owner})`, async () => {
      let refuse = failed, blind = false;
      const fx = runtimeFixture({ refuseCommand: s => (refuse && s.startsWith('AT+QNWPREFCFG="mode_pref",')) ||
        (blind && s === 'AT+QNWPREFCFG="nr5g_disable_mode"') });
      try {
        const net = safetyNet(fx);
        const apply = fx.core.controls.lockBands({ lteBands: [3], networkMode: "08" });
        if (failed) await assert.rejects(apply);
        else await apply;
        refuse = false;
        const lock = fx.core.controls.getPersistedLockState();
        if (owner === "preference") fx.state.modePref = "LTE";
        if (owner === "disable") fx.state.nrDisableMode = "1";
        blind = owner === "missing";
        const start = fx.state.executedCommands.length;
        await net.downAfter(lock, 3);
        if (owner !== "none") {
          assert.ok(!fx.state.executedCommands.slice(start).some(cmd => /^AT\+QNWPREFCFG="[^"]+",/.test(cmd)));
          assert.equal(net.rolledBack(), "");
          if (!blind) return;
          blind = false;
          await net.downAfter(lock, 10);
        }
        assert.ok(net.rolledBack());
        assert.deepEqual([fx.state.lteBand, fx.state.modePref, fx.state.nrDisableMode], ["1:3:7", "AUTO", "0"]);
      } finally { await fx.cleanup(); }
    });
  }

  for (const point of ["initial", "restore"] as const) {
    for (const [pref, disable] of [["AUTO", "0"], ["LTE:NR5G", "1"], ["LTE", "1"]] as const) {
      it(`checks an ignored first mode step (${point}, ${pref})`, async () => {
        const fx = runtimeFixture();
        try {
          const net = safetyNet(fx);
          let ignore = point === "initial";
          let stored: string = disable;
          fx.state.modePref = pref;
          Object.defineProperty(fx.state, "nrDisableMode", {
            configurable: true, get: () => stored, set: (s: string) => { if (!ignore) stored = s; },
          });
          const lock = await fx.core.controls.lockBands({ lteBands: [3], networkMode: "08" });
          if (point === "restore") {
            ignore = true;
            await net.downAfter(lock, 3);
            assert.equal(net.rolledBack(), "");
          }
          ignore = false;
          const start = fx.state.executedCommands.length;
          await net.downAfter(lock, point === "initial" ? 3 : 10);
          assert.deepEqual([fx.state.modePref, stored, fx.state.lteBand], [pref, disable, "1:3:7"]);
          assert.ok(net.rolledBack());
          const resumed = fx.state.executedCommands.slice(start).filter(s => /^AT\+QNWPREFCFG="(?:mode_pref|nr5g_disable_mode)",/.test(s));
          assert.deepEqual(resumed, [point === "initial" ? `AT+QNWPREFCFG="mode_pref",${pref}` : `AT+QNWPREFCFG="nr5g_disable_mode",${disable}`]);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const missing of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref", "nr5g_disable_mode", "common/4g"] as const) {
    for (const follow of ["wait", "bands", "cell", "reject"] as const) {
      it(`retires a complete manual reset despite a late ${missing} answer (${follow})`, async () => {
        let skip = false, reject = false;
        const fx = runtimeFixture({ refuseCommand: s => {
          if (skip && s.endsWith(`="${missing}"`)) {
            skip = false;
            return true;
          }
          return reject && s.startsWith('AT+QNWPREFCFG="lte_band",');
        } });
        try {
          const net = safetyNet(fx);
          const { state, core: { controls } } = fx;
          await controls.lockBands({ lteBands: [3], nrBands: [78] });
          if (missing === "common/4g") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          skip = true;
          await controls.unlockAllLocks();
          assert.equal(skip, false);
          assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
          const values = () => [state.lteBand, state.nrBand, state.nsaBand, state.modePref, state.nrDisableMode, state.lock4g, state.lock5g];
          const open = values();
          if (follow === "bands") await controls.lockBands({ lteBands: [3] });
          if (follow === "cell") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          if (follow === "reject") {
            reject = true;
            await assert.rejects(controls.lockBands({ lteBands: [3] }));
            reject = false;
          }
          const start = state.executedCommands.length;
          await net.downAfter(controls.getPersistedLockState(), 3);
          assert.deepEqual(values(), open);
          const commands = state.executedCommands.slice(start).filter(s => /^AT\+Q(NWPREFCFG|NWLOCK)="[^"]+",/.test(s));
          if (follow === "cell" || follow === "bands") {
            assert.ok(net.rolledBack());
            assert.equal(commands.length, 1);
          } else {
            assert.equal(net.rolledBack(), "");
            assert.deepEqual(commands, []);
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const release of ["4g", "5g"]) {
    for (const next of ["narrow", "widen", "rejected", "ignored", "later", "no second read"] as const) {
      for (const owner of [false, true]) {
        it(`honors a delayed cell release before another band form (${release}, ${next}, owner ${owner})`, async () => {
          let clearing = false, skip = 0, reject = false;
          const missing = `AT+QNWLOCK="common/${release}"`;
          const declined = `AT+QNWLOCK="common/${release === "4g" ? "5g" : "4g"}",0`;
          const fx = runtimeFixture({ refuseCommand: s => (clearing && s === declined) ||
            (skip > 0 && s === missing && --skip >= 0) || (reject && s.startsWith('AT+QNWPREFCFG="lte_band",')) });
          try {
            const net = safetyNet(fx);
            const { state, core: { controls } } = fx;
            await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
            await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
            clearing = true;
            skip = next === "later" ? 2 : next === "no second read" ? 3 : 1;
            await controls.unlockAllLocks();
            clearing = false;
            reject = next === "rejected";
            let ignored = false;
            if (next === "ignored") {
              let lte = state.lteBand;
              Object.defineProperty(state, "lteBand", {
                configurable: true, get: () => lte, set: (value: string) => {
                  if (ignored) lte = value;
                  else ignored = true;
                },
              });
            }
            const apply = controls.lockBands({ lteBands: next === "widen" ? "all" : [3] });
            if (reject) await assert.rejects(apply);
            else await apply;
            reject = false;
            assert.equal(skip, 0);
            const lock = controls.getPersistedLockState();
            if (owner) {
              if (release === "4g") state.lock4g = "1,1850,209";
              else state.lock5g = "650000,143,30,78";
            }
            const start = state.executedCommands.length;
            await net.downAfter(lock, 3);
            const sent = state.executedCommands.slice(start).filter(s => /^AT\+Q(NWPREFCFG|NWLOCK)="[^"]+",/.test(s));
            if (owner) {
              assert.deepEqual(sent, []);
              assert.equal(net.rolledBack(), "");
            } else {
              assert.equal(state.lock4g, "0");
              assert.equal(state.lock5g, "0");
              assert.ok(net.rolledBack());
            }
          } finally { await fx.cleanup(); }
        });
      }
    }
  }

  for (const ignore of ["nrBand", "nsaBand"] as const) {
    for (const combination of ["alone", "with LTE", "open LTE", "release NR"] as const) {
      for (const owner of [false, true]) {
        it(`preserves the unconfirmed half of a split NR form (${ignore}, ${combination}, owner ${owner})`, async () => {
          let miss = 0;
          const missing = ignore === "nrBand" ? "nsa_nr5g_band" : "nr5g_band";
          const fx = runtimeFixture({ refuseCommand: s => s.endsWith(`="${missing}"`) && miss > 0 && --miss === 0 });
          try {
            const net = safetyNet(fx);
            const { state, core: { controls } } = fx;
            const bands = () => [state.lteBand, state.nrBand, state.nsaBand];
            const original = bands();
            if (combination === "release NR") await controls.lockBands({ lteBands: [3], nrBands: [78] });
            let ignored = false, remembered = state[ignore];
            Object.defineProperty(state, ignore, {
              configurable: true, get: () => remembered, set: (value: string) => {
                if (ignored) remembered = value;
                else ignored = true;
              },
            });
            miss = 2;
            const lock = await controls.lockBands({
              ...(combination === "alone" ? {} : { lteBands: combination === "open LTE" ? "all" as const : [3] }),
              nrBands: combination === "release NR" ? "all" : [78],
            });
            assert.ok(ignored && !miss);
            if (owner) state[ignore === "nrBand" ? "nsaBand" : "nrBand"] = ignore === "nrBand" ? "28" : "41";
            const snapshot = bands();
            const start = state.executedCommands.length;
            await net.downAfter(lock, 3);
            if (owner) {
              assert.ok(!state.executedCommands.slice(start).some(s => /^AT\+QNWPREFCFG="[^"]+",/.test(s)));
              assert.deepEqual(bands(), snapshot);
              assert.equal(net.rolledBack(), "");
            } else {
              assert.deepEqual(bands(), original);
              assert.ok(net.rolledBack());
            }
          } finally { await fx.cleanup(); }
        });
      }
    }
  }

  for (const missing of ["nr5g_band", "nsa_nr5g_band", "lte_band"] as const) {
    for (const release of [false, true]) {
      it(`ignores a refused change when only the unchanged ${missing} reply is missing (release ${release})`, async () => {
        let skip = 0;
        const fx = runtimeFixture({ refuseCommand: s => s.endsWith(`="${missing}"`) && skip > 0 && --skip === 0 });
        try {
          const net = safetyNet(fx);
          const { state, core: { controls } } = fx;
          const values = () => [state.lteBand, state.nrBand, state.nsaBand];
          const original = values();
          const lte = missing === "lte_band";
          await controls.lockBands(release ? { lteBands: [3], nrBands: [78] } : lte ? { lteBands: [3] } : { nrBands: [78] });
          let ignored = 0;
          for (const key of (lte ? ["nrBand", "nsaBand"] : ["lteBand"]) as ("nrBand" | "lteBand" | "nsaBand")[]) {
            let value = state[key], first = true;
            Object.defineProperty(state, key, {
              configurable: true, get: () => value, set: (s: string) => {
                if (first) { first = false; ignored++; }
                else value = s;
              },
            });
          }
          skip = 2;
          const lock = await controls.lockBands({ lteBands: !lte && release ? "all" : [3], nrBands: lte && release ? "all" : [78] });
          assert.equal(skip, 0);
          assert.equal(ignored, lte ? 2 : 1);
          await net.downAfter(lock, 3);
          assert.deepEqual(values(), original);
          assert.ok(net.rolledBack());
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const missing of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref", "nr5g_disable_mode"]) {
    for (const mode of ["AUTO", "LTE", "LTE:NR5G"]) {
      it(`retires a complete manual reset while preserving disabled mode ${mode} after missing ${missing}`, async () => {
        let skip = false;
        const fx = runtimeFixture({ refuseCommand: s => {
          if (!skip || !s.endsWith(`="${missing}"`)) return false;
          skip = false;
          return true;
        } });
        try {
          const { monitor, scheduler, controls } = fx.core;
          fx.state.modePref = mode;
          fx.state.nrDisableMode = mode === "LTE:NR5G" ? "1" : "0";
          await monitor.refreshTelemetry();
          scheduler.device.setDisabledWrites([{ model: "RM520N-GL", feature: "networkMode" }]);
          const net = safetyNet(fx);
          await controls.lockBands({ lteBands: [3], nrBands: [78] });
          skip = true;
          await controls.unlockAllLocks();
          assert.equal(skip, false);
          const start = fx.state.executedCommands.length;
          assert.equal(scheduler.device.writeAccess("networkMode"), "disabled");
          if (missing.includes("mode")) {
            assert.equal(fx.applied.at(-1)?.check?.readback, "match");
            assert.equal(controls.getPersistedLockState().mode, "unlocked");
          }
          await net.downAfter(controls.getPersistedLockState(), 3);
          assert.equal(fx.state.modePref, mode);
          assert.equal(net.rolledBack(), "");
          assert.ok(!fx.state.executedCommands.slice(start).some(s => /^AT\+Q(NWPREFCFG|NWLOCK)="[^"]+",/.test(s)));
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const key of ["lte_band_lock", "nr5g_band_mask"]) {
    it(`retires a full goform reset with a late ${key} answer`, async (t) => {
      // The pauses between two readings of a lock
      t.mock.method(LanHttp.prototype, "sleep", async () => undefined);
      const zte = zteRouter();
      const { values, posts } = zte.state;
      values["ppp_status"] = "ppp_disconnected";
      values["nr5g_band_mask"] = "41,78";
      values["lte_band_lock"] = "0x45";
      let threshold = Infinity, missing = true;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const response = await zte.mock.fetchImpl(input, init);
        if (missing && posts.slice(threshold).some(row => row.goformId?.includes("BAND_LOCK")) && url.searchParams.get("cmd")?.startsWith("lte_band_lock,")) {
          const body = await response.json() as Record<string, unknown>;
          delete body[key];
          return Response.json(body);
        }
        // Every read of the release's own session, however many a written form takes
        if (posts.slice(threshold).some(row => row.goformId === "LOGOUT")) missing = false;
        return response;
      };
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl });
      try {
        const net = safetyNet(fx, () => undefined);
        const { controls } = fx.core;
        await controls.lockBands({ lteBands: [3], nrBands: [78] });
        threshold = posts.length;
        const lock = await controls.unlockAllLocks();
        assert.equal(missing, false);
        assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
        const start = posts.length;
        await net.downAfter(lock, 3);
        assert.equal(net.rolledBack(), "");
        assert.ok(!posts.slice(start).some(row => row.goformId?.includes("BAND_LOCK")));
      } finally { await fx.cleanup(); }
    });
  }

  it("does not restore a saved mask over an already unlocked module with the same timestamp", async () => {
    const fx = runtimeFixture();
    try {
      const { controls } = fx.core;
      await controls.lockBands({ lteBands: [3] });
      const open = await controls.unlockAllLocks();
      assert.equal(open.mode, "unlocked");
      fx.state.serving = "none";
      const outcome = await controls.rollBackLocks(open.updatedAtIso, { lteMask: "45" }, "band", () => true);
      assert.deepEqual(outcome, { applied: false, skipped: "lock_changed" });
    } finally { await fx.cleanup(); }
  });

  for (const retained of ["LTE", "NR"] as const) {
    for (const next of ["wait", "bands", "owner"] as const) {
      it(`honors a late release of the settled ${retained} peer before ${next}`, async () => {
        let skip = false, clearing = false;
        const missing = retained === "LTE" ? "4g" : "5g";
        const refused = retained === "LTE" ? "5g" : "4g";
        const fx = runtimeFixture({ refuseCommand: s => {
          if (skip && s === `AT+QNWLOCK="common/${missing}"`) {
            skip = false;
            return true;
          }
          return clearing && s === `AT+QNWLOCK="common/${refused}",0`;
        } });
        try {
          const { state, core: { controls } } = fx;
          const lte = { rat: "LTE", band: 3, arfcn: 1850, pci: 211 } as const;
          const nr = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
          const prior = await controls.lockCell(retained === "LTE" ? lte : nr);
          fx.stateStore.update({ selfHealLockWatch: { settled: true, lockUpdatedAtIso: prior.updatedAtIso } });
          const net = safetyNet(fx);
          await controls.lockCell(retained === "LTE" ? nr : lte);
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.guardedCells?.retained?.rat, retained);
          skip = clearing = true;
          await controls.unlockAllLocks();
          clearing = false;
          assert.equal(skip, false);
          if (next === "bands") await controls.lockBands({ lteBands: [3] });
          if (next === "owner") {
            if (retained === "LTE") state.lock4g = "1,1850,209";
            else state.lock5g = "650000,143,30,78";
          }
          const start = state.executedCommands.length;
          await net.downAfter(controls.getPersistedLockState(), 3);
          if (next === "owner") {
            assert.equal(net.rolledBack(), "");
            assert.ok(!state.executedCommands.slice(start).some(s => /^AT\+Q(NWPREFCFG|NWLOCK)="[^"]+",/.test(s)));
          } else {
            assert.deepEqual([state.lock4g, state.lock5g], ["0", "0"]);
            assert.ok(net.rolledBack());
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const [phase, missing, refused] of [
    ["apply", "lte_band", "nr5g_band"], ["apply", "nr5g_band", "nsa_nr5g_band"],
    ["apply", "nr5g_disable_mode", "mode_pref"], ["unlock", "lte_band", "nr5g_band"],
    ["unlock", "nr5g_band", "nsa_nr5g_band"], ["unlock", "mode_pref", "common/4g"],
    ["unlock", "nr5g_disable_mode", "common/4g"], ["unlock", "common/4g", "common/5g"],
    ["recover", "lte_band", "nsa_nr5g_band"], ["recover", "nr5g_band", "nsa_nr5g_band"],
    ["recover", "nr5g_disable_mode", "mode_pref"], ["recover", "common/4g", "common/5g"],
  ] as const) {
    for (const owner of [false, true]) {
      it(`checks an acknowledged step after one missing query (${phase}, ${missing}, owner ${owner})`, async () => {
        let armed = false, declined = false, omitted = false;
        const fx = runtimeFixture({ refuseCommand: s => {
          if (!armed) return false;
          if (!declined && s.includes(`="${refused}",`)) return declined = true;
          if (declined && !omitted && s.endsWith(`="${missing}"`)) return omitted = true;
          return false;
        } });
        try {
          const net = safetyNet(fx);
          const { state, core: { controls } } = fx;
          const values = () => [state.lteBand, state.nrBand, state.nsaBand, state.modePref, state.nrDisableMode];
          const original = values();
          const cells = refused.startsWith("common/");
          armed = phase === "apply";
          if (cells) {
            if (missing === "mode_pref") state.modePref = "LTE";
            if (missing === "nr5g_disable_mode") {
              state.modePref = "LTE:NR5G";
              state.nrDisableMode = "1";
            }
            await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
            if (missing === "common/4g") await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          } else {
            const change = controls.lockBands(refused === "mode_pref"
              ? { lteBands: [1, 3, 7], networkMode: "08" } : { lteBands: [3], nrBands: [78] });
            if (armed) await assert.rejects(change);
            else await change;
          }
          armed = true;
          if (phase === "unlock") await controls.unlockAllLocks();
          const lock = controls.getPersistedLockState();
          if (phase === "recover") await net.downAfter(lock, 3);
          assert.ok(declined && omitted);
          armed = false;
          if (owner) {
            if (missing === "common/4g") state.lock4g = "1,1850,209";
            if (missing === "mode_pref") state.modePref = "NR5G";
            if (missing === "nr5g_disable_mode") state.nrDisableMode = phase === "unlock" ? "2" : "1";
            if (missing === "lte_band") state.lteBand = "7";
            if (missing === "nr5g_band") state.nrBand = "41";
          }
          const start = state.executedCommands.length;
          await net.downAfter(lock, phase === "recover" ? 10 : 3);
          const writes = state.executedCommands.slice(start).filter(s => /^AT\+Q(NWPREFCFG|NWLOCK)="[^"]+",/.test(s));
          if (owner) {
            assert.deepEqual(writes, []);
            assert.equal(net.rolledBack(), "");
          } else {
            assert.ok(net.rolledBack());
            if (!cells) assert.deepEqual(values(), original);
            assert.equal(state.lock4g, "0");
            assert.equal(state.lock5g, "0");
            if (phase === "recover" || missing === "common/4g") assert.ok(!writes.some(s => s.includes(`="${missing}",`)));
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const manual of [true, false]) for (const owner of [true, false]) {
    it(`tracks the NR step after a partial full release (manual ${manual}, owner ${owner})`, async () => {
      let refuse = false;
      const fx = runtimeFixture({ refuseCommand: s => refuse && s === 'AT+QNWPREFCFG="mode_pref",AUTO' });
      try {
        const net = safetyNet(fx);
        const { controls } = fx.core;
        await controls.lockBands({ lteBands: [3], networkMode: "08" });
        refuse = true;
        if (manual) await controls.unlockAllLocks();
        else await assert.rejects(controls.lockBands({ lteBands: "all", networkMode: "00" }));
        refuse = false;
        const lock = controls.getPersistedLockState();
        assert.equal(fx.state.modePref, "NR5G");
        assert.equal(fx.state.nrDisableMode, "0");
        if (owner) fx.state.nrDisableMode = "1";
        const start = fx.state.executedCommands.length;
        await net.downAfter(lock, 3);
        if (owner) {
          assert.ok(!fx.state.executedCommands.slice(start).some(cmd => /^AT\+QNWPREFCFG="[^"]+",/.test(cmd)));
          assert.equal(net.rolledBack(), "");
        } else {
          assert.equal(fx.state.modePref, "AUTO");
          assert.ok(net.rolledBack());
        }
      } finally { await fx.cleanup(); }
    });
  }

  for (const mode of ["NR5G", "LTE:NR5G"] as const) {
    for (const when of ["first", "rollback"] as const) {
      if (mode === "LTE:NR5G" && when === "rollback") continue;
      it(`does not mistake an incomplete ${mode} mode for automatic (${when})`, async () => {
        let blind = false;
        const fx = runtimeFixture({ refuseCommand: s => blind && s === 'AT+QNWPREFCFG="nr5g_disable_mode"' });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          fx.state.modePref = mode;
          fx.state.nrDisableMode = mode === "NR5G" ? "2" : "1";
          if (when === "first") {
            blind = true;
            await assert.rejects(controls.lockBands({ lteBands: [3], networkMode: "03" }), CpeControlValidationError);
            assert.equal(fx.state.modePref, mode);
            assert.equal(fx.state.lteBand, "1:3:7");
          } else {
            fx.state.modePref = "LTE";
            const lock = await controls.lockBands({ lteBands: [3], networkMode: "08" });
            assert.equal(fx.state.modePref, mode);
            blind = true;
            await net.downAfter(lock, 3);
            assert.equal(fx.state.modePref, mode);
            assert.equal(net.rolledBack(), "");
            blind = false;
            await net.downAfter(lock, 10);
            assert.equal(fx.state.modePref, "LTE");
            assert.equal(fx.state.lteBand, "1:3:7");
            assert.ok(net.rolledBack());
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const key of ["lte_band", "nr5g_band", "nsa_nr5g_band", "mode_pref", "nr5g_disable_mode"] as const) {
    for (const missing of [true, false]) {
      it(`retains the Quectel baseline on a second band command (${key}, missing ${missing})`, async () => {
        let blind = false;
        const fx = runtimeFixture({ refuseCommand: s => {
          if (!blind || s !== `AT+QNWPREFCFG="${key}"`) return false;
          blind = false;
          return true;
        } });
        try {
          const net = safetyNet(fx);
          const { controls } = fx.core;
          const nr = key.endsWith("5g_band"), mode = key === "mode_pref" || key === "nr5g_disable_mode";
          if (!nr) fx.state.nrBand = fx.state.nsaBand = MODULE_NR_BANDS;
          if (mode) fx.state.modePref = "LTE";
          const before = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.modePref];
          const original = before();
          const target = (again: boolean) => nr ? { nrBands: again ? [28, 78] : [78] }
            : { lteBands: again ? [3, 7] : [3], ...(mode ? { networkMode: "08" as const } : {}) };
          let lock = await controls.lockBands(target(false));
          const current = before();
          blind = missing;
          const change = controls.lockBands(target(true));
          if (missing) {
            await assert.rejects(change, CpeControlValidationError);
            assert.deepEqual(before(), current);
          } else lock = await change;
          assert.equal(blind, false);
          await net.downAfter(lock, 3);
          assert.deepEqual(before(), original);
          assert.ok(net.rolledBack());
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const field of ["lock4g", "lock5g", "fibocomCellLock", "fibocomNR"] as const) {
    for (const stage of ["manual", "before", "after", "mixed", "unknown"] as const) {
      it(`requires proof of a release for a known ${field} lock (${stage})`, async () => {
        const fibocom = field.startsWith("fibocom");
        const nr = field === "lock5g" || field === "fibocomNR";
        const key = fibocom ? "fibocomCellLock" : nr ? "lock5g" : "lock4g";
        const clear = fibocom ? "AT+GTCELLLOCK=0" : `AT+QNWLOCK="common/${nr ? 5 : 4}g",0`;
        const read = fibocom ? "AT+GTCELLLOCK?" : clear.slice(0, -2);
        let blind = false, clearing = false, partial = false;
        const fx = runtimeFixture({
          ...(fibocom ? { brand: "fibocom" as const, qmodem: true, ati: "Fibocom Wireless Inc.\nFM160-EAU\n\nOK\n" } : {}),
          refuseCommand: s => {
            if (s === clear && partial) {
              clearing = true;
              if (stage === "manual") return true;
            }
            return s === read && blind && clearing;
          },
        });
        try {
          fx.state.dial.up = false;
          const net = safetyNet(fx);
          const { controls } = fx.core;
          if (stage === "mixed") await controls.lockBands({ lteBands: [3] });
          const lock = await controls.lockCell(nr ? { rat: "NR", band: 78, arfcn: 650000, pci: 142 } : { rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
          let actual = fx.state[key];
          const original = actual;
          const short = fibocom ? (nr ? "1,0" : "0,0") : nr ? "142,650000,30" : "";
          Object.defineProperty(fx.state, key, {
            get: () => partial && (stage === "before" || clearing) ? short : actual,
            set: (value: string) => { if (!partial) actual = value; },
          });
          partial = true;
          blind = stage === "manual" || stage === "mixed" || stage === "unknown";
          if (stage === "manual") {
            const left = await controls.unlockAllLocks();
            assert.notEqual(left.mode, "unlocked");
            assert.notEqual(fx.applied.at(-1)?.check?.readback, "match");
          } else {
            await net.downAfter(lock, 3);
            assert.equal(net.rolledBack(), "");
            if (stage === "before") assert.equal(clearing, false);
          }
          assert.equal(actual, original);
          if (stage !== "before" && stage !== "manual") {
            assert.equal(clearing, true);
            assert.ok(net.alerts.some(alert => alert.code === "LOCK_ROLLBACK_FAILED"));
            partial = blind = false;
            await net.downAfter(lock, 10);
            assert.equal(actual, original);
            assert.equal(net.rolledBack(), "");
            return;
          }
          assert.notEqual(fx.stateStore.getState().selfHealLockWatch?.settled, true);
          partial = blind = false;
          await net.downAfter(lock, 10);
          assert.equal(actual, "0");
          assert.ok(net.rolledBack());
        } finally { await fx.cleanup(); }
      });
    }
  }

  it("resumes a paired cell rollback across a restart", async () => {
    const dir = tempDir("fengsui-paired-");
    let fx = runtimeFixture({ dir });
    let clock = Date.now();
    const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
      lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
    let heal = recovery();
    try {
      fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      const lock = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
      const { lock4g, lock5g } = fx.state;
      await fx.cleanup(true);
      fx = runtimeFixture({ dir });
      Object.assign(fx.state, { lock4g, lock5g, serving: "none" });
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.ok(snap);
      heal = recovery();
      heal.start();
      clock = Date.parse(lock.updatedAtIso) + 3 * 60_000;
      await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      assert.deepEqual([fx.state.lock4g, fx.state.lock5g], ["0", "0"]);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  it("disarms a persisted rollback before probing the same model at a different origin", async () => {
    const dir = tempDir("fengsui-change-origin-");
    let fx = runtimeFixture({ dir });
    let clock = Date.now();
    let probes = 0;
    const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
      lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined,
      lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
    let heal = recovery();
    try {
      fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      fx.state.lteBand = "3";
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      await fx.cleanup(true);
      fx = runtimeFixture({ dir, url: "http://192.168.3.1" });
      fx.state.lteBand = "1";
      fx.state.serving = "none";
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.ok(snap);
      heal = recovery();
      heal.start();
      for (const min of [2, 2.5, 3]) {
        clock = Date.parse(lock.updatedAtIso) + min * 60_000;
        await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      }
      assert.equal(probes, 0);
      assert.equal(fx.state.lteBand, "1");
      assert.equal(heal.pauseBlock(), null);
      assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const family of ["fiberhome", "pinsu", "tozed"] as const) {
    it(`protects a combined band selection on ${family} if the mode command fails`, async () => {
      const fixture = family === "fiberhome"
        ? { router: fiberhomeRouter({ invalidAnswer: "app_set_network_info" }), url: FIBERHOME_URL, password: FIBERHOME_PASSWORD }
        : family === "pinsu"
          ? { router: pinsuRouter({ refuse: "mnet_set_prefer_net_mode" }), url: PINSU_URL, password: PINSU_PASSWORD }
          : { router: tozedRouter({ refuse: 218 }), url: TOZED_URL, password: TOZED_PASSWORD };
      const fx = runtimeFixture({ family, fetchImpl: fixture.router.mock.fetchImpl, url: fixture.url, username: "admin", password: fixture.password });
      try {
        let saved: SavedBandSetting | undefined;
        fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
        await assert.rejects(fx.core.controls.lockBands({ lteBands: [3], nrBands: [78], networkMode: "03" }));
        const lock = fx.core.controls.getPersistedLockState();
        assert.deepEqual([lock.lteBands, lock.nrBands], [[3], [78]]);
        assert.deepEqual(saved, { lteMask: "all", nrMask: "all" });
        assert.equal(fx.applied.length, 0);
      } finally { await fx.cleanup(); }
    });
  }

  it("resumes only a rejected mode change when the combined bands were restored", async () => {
    const opts = { refuse: -1 };
    const tozed = tozedRouter(opts);
    const fx = runtimeFixture({ family: "tozed", fetchImpl: tozed.mock.fetchImpl, url: TOZED_URL, username: "admin", password: TOZED_PASSWORD });
    try {
      tozed.state[161] = { ...tozed.state[161], band_4g_switch: "1", band_4g_mask: bandsToHex([1, 3, 7]) };
      let saved: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
      const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78], networkMode: "03" });
      tozed.state[113] = { network_status: "0" };
      opts.refuse = 218;
      const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true);
      await assert.rejects(undo());
      assert.deepEqual(fx.core.controls.getPersistedLockState().lteBands, [1, 3, 7]);
      opts.refuse = -1;
      assert.ok((await undo()).applied);
      assert.equal(tozed.posts.filter(p => p["cmd"] === 161).length, 2);
    } finally { await fx.cleanup(); }
  });

  it("resumes only the independent NSA restore after a refusal and a restart", async () => {
    const dir = tempDir("fengsui-nsa-");
    const errors: string[] = [];
    let fx = runtimeFixture({ dir, atErrors: errors });
    let clock = Date.now();
    const recovery = () => new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
      lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
    let heal = recovery();
    try {
      fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      fx.state.serving = "none";
      errors.push('AT+QNWPREFCFG="nsa_nr5g_band",');
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.ok(snap);
      clock = Date.parse(lock.updatedAtIso) + 3 * 60_000;
      await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      const { lteBand, nrBand, nsaBand } = fx.state;
      assert.deepEqual([lteBand, nrBand, nsaBand], ["1:3:7", "41:78", "78"]);
      assert.deepEqual(fx.core.controls.getPersistedLockState().bandReadback?.nrNsaBands, [78]);
      await heal.stop();
      await fx.cleanup(true);
      fx = runtimeFixture({ dir });
      Object.assign(fx.state, { lteBand, nrBand, nsaBand, serving: "none" });
      const fresh = await fx.core.monitor.refreshTelemetry();
      assert.ok(fresh);
      heal = recovery();
      heal.start();
      clock += 35_000;
      await heal.ingestTelemetry({ ...fresh, capturedAtMs: clock });
      assert.deepEqual(fx.state.executedCommands.filter(c => /^AT\+QNWPREFCFG="\w+_band",/.test(c)), ['AT+QNWPREFCFG="nsa_nr5g_band",28:78']);
      assert.equal(fx.state.nsaBand, "28:78");
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  it("leaves a separate NSA change alone after an SA lock", async () => {
    const fx = runtimeFixture();
    try {
      let saved: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      fx.state.serving = "none";
      fx.state.nsaBand = "41";
      assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true), { applied: false, skipped: "lock_changed" });
      assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], ["78", "41"]);
    } finally { await fx.cleanup(); }
  });

  it("does not claim a match when the Quectel NSA list cannot be read", async () => {
    const fx = runtimeFixture({ noNsaReadback: true });
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.equal(fx.applied.at(-1)?.check?.readback, "unknown");
    } finally { await fx.cleanup(); }
  });

  it("reports an unconfirmed Quectel NSA unlock instead of claiming a complete rollback", async () => {
    const fx = runtimeFixture({ noNsaReadback: true });
    try {
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      fx.state.serving = "none";
      await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "band", () => true, true), /confirm/i);
      assert.equal(fx.applied.some(e => e.action === "auto_unlock_rf_locks"), false);
    } finally { await fx.cleanup(); }
  });

  it("restores the original separate NSA bands even when LTE was unrestricted", async () => {
    const fx = runtimeFixture();
    try {
      const net = safetyNet(fx);
      fx.state.lteBand = "1:3:5:7:8:20:28:38:40:41";
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      await net.downAfter(lock, 3);
      assert.deepEqual([fx.state.nrBand, fx.state.nsaBand], ["41:78", "28:78"]);
      assert.ok(!fx.state.executedCommands.some(c => c.startsWith('AT+QNWPREFCFG="lte_band",')));
    } finally { await fx.cleanup(); }
  });

  for (const driver of ["zte-zwrt", "openwrt"] as const) {
    for (const failingLock of [true, false]) it(`tracks accepted steps on ${driver} after NR fails during ${failingLock ? "lock" : "restore"}`, async () => {
      const opts = { fail: "" };
      const zwrt = zwrtRouter(opts);
      zwrt.netinfo["lte_band"] = "1,3,7";
      zwrt.netinfo["nr5g_sa_band_lock"] = "41,78";
      const errors: string[] = [];
      const fx = driver === "zte-zwrt"
        ? runtimeFixture({ family: driver, fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD })
        : runtimeFixture({ atErrors: errors });
      const lteWrites = () => driver === "zte-zwrt"
        ? zwrt.calls.filter(c => c.method === "nwinfo_set_lte_ext_band").length
        : fx.state.executedCommands.filter(c => c.startsWith('AT+QNWPREFCFG="lte_band",')).length;
      const fail = () => {
        opts.fail = NR_BAND_WRITES;
        errors.push('AT+QNWPREFCFG="nr5g_band",');
      };
      try {
        let saved: SavedBandSetting | undefined;
        fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
        if (failingLock) fail();
        const writing = fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        if (failingLock) await assert.rejects(writing);
        else await writing;
        const lock = fx.core.controls.getPersistedLockState();
        assert.deepEqual(lock.lteBands, [3]);
        assert.deepEqual(lock.nrBands, failingLock ? [41, 78] : [78]);
        assert.equal(saved?.lteMask, bandsToHex([1, 3, 7]));
        assert.equal(saved?.nrMask, failingLock ? undefined : bandsToHex([41, 78]));
        zwrt.state.wwan["connect_status"] = "disconnected";
        fx.state.serving = "none";
        const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true);
        if (!failingLock) {
          fail();
          await assert.rejects(undo());
          assert.deepEqual(fx.core.controls.getPersistedLockState().lteBands, [1, 3, 7]);
        }
        errors.length = 0;
        opts.fail = "";
        assert.ok((await undo()).applied);
        assert.equal(lteWrites(), 2);
        assert.deepEqual(fx.core.controls.getPersistedLockState().nrBands, [41, 78]);
      } finally { await fx.cleanup(); }
    });
  }

  for (const failure of ["unavailable", "replaced"] as const) {
    it(`requires a fresh ZTE restore target when the latest lock is ${failure}`, async () => {
      const zte = zteRouter();
      let active = false;
      let reads = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (active && url.searchParams.get("cmd")?.startsWith("lte_band_lock,")) {
          reads++;
          if (reads === 1 && failure === "unavailable") {
            zte.state.values["lte_band_lock"] = "0x40";
            throw new Error("test reading unavailable");
          }
          if (reads === 2) zte.state.values["lte_band_lock"] = "0x40";
        }
        return await zte.mock.fetchImpl(input, init);
      };
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl });
      try {
        const lock = await fx.core.controls.lockBands({ lteBands: [3] });
        zte.state.values["ppp_status"] = "ppp_disconnected";
        active = true;
        const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "band", () => true, true);
        if (failure === "unavailable") await assert.rejects(undo());
        assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
        assert.ok(reads >= 2);
        assert.equal(zte.state.values["lte_band_lock"], "0x40");
        assert.equal(zte.state.posts.filter(p => p.goformId === "BAND_SELECT").length, 1);
      } finally { await fx.cleanup(); }
    });
  }

  it("rechecks the feature switch after preparing a lock", async () => {
    const zte = zteRouter();
    let disabled = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await zte.mock.fetchImpl(input, init);
      if (!disabled && zte.state.posts.at(-1)?.goformId === "DEVELOPER_OPTION_LOGIN") {
        disabled = true;
        fx.core.scheduler.device.setDisabledWrites([{ model: "MC888", feature: "bandLock" }]);
      }
      return response;
    };
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl });
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [3] }), DeviceWriteDisabledError);
      assert.equal(disabled, true);
      assert.ok(!zte.state.posts.some(p => p.goformId === "BAND_SELECT"));
      assert.equal(fx.applied.length, 0);
    } finally { await fx.cleanup(); }
  });

  it("honors a stale check after preparation and before the first band change", async () => {
    const zte = zteRouter();
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [3] });
      zte.state.values["ppp_status"] = "ppp_disconnected";
      const start = zte.state.posts.length;
      const fresh = () => !zte.state.posts.slice(start).some(p => p.goformId === "DEVELOPER_OPTION_LOGIN");
      assert.deepEqual(await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "all" }, "band", fresh, true),
        { applied: false, skipped: "check_expired" });
      assert.equal(fresh(), false);
      assert.ok(!zte.state.posts.slice(start).some(p => p.goformId === "BAND_SELECT"));
    } finally { await fx.cleanup(); }
  });

  for (const rat of ["LTE", "NR"] as const) {
    it(`preserves a pre-existing NR restriction when LTE was unrestricted before a ${rat} lock`, async () => {
      const zte = zteRouter();
      zte.state.values["nr5g_band_mask"] = "41";
      zte.state.values["net_select"] = "Only_LTE";
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
      try {
        const net = safetyNet(fx, () => { zte.state.values["ppp_status"] = "ppp_disconnected"; });
        const lock = await fx.core.controls.lockBands(rat === "LTE" ? { lteBands: [3] } : { nrBands: [78] });
        const start = zte.state.posts.length;
        await net.downAfter(lock, 3);
        assert.equal(zte.state.values["nr5g_band_mask"], "41");
        assert.equal(zte.state.values["net_select"], "Only_LTE");
        assert.deepEqual(fx.core.controls.getPersistedLockState().nrBands, [41]);
        assert.deepEqual(zte.state.posts.slice(start).map(p => p.goformId).filter(id => id !== "LOGOUT" && id !== "DEVELOPER_OPTION_LOGIN"),
          [rat === "LTE" ? "BAND_SELECT" : "WAN_PERFORM_NR5G_BAND_LOCK_MERGE"]);
      } finally { await fx.cleanup(); }
    });
  }

  it("observes the independent mode switch during combined band writes and restoration", async () => {
    const zte = zteRouter();
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
    try {
      const disable = () => fx.core.scheduler.device.setDisabledWrites([{ model: "MC888", feature: "networkMode" }]);
      const combined = () => fx.core.controls.lockBands({ lteBands: [3], networkMode: "03" });
      await fx.core.monitor.refreshTelemetry();
      disable();
      await assert.rejects(combined(), DeviceWriteDisabledError);
      assert.ok(!zte.state.posts.some(p => p.goformId === "BAND_SELECT"));
      fx.core.scheduler.device.setDisabledWrites([]);
      let saved: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
      const lock = await combined();
      disable();
      zte.state.values["ppp_status"] = "ppp_disconnected";
      const restore = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true);
      await assert.rejects(restore(), DeviceWriteDisabledError);
      assert.equal(zte.state.posts.filter(p => p.goformId === "SET_BEARER_PREFERENCE").length, 1);
    } finally { await fx.cleanup(); }
  });

  for (const family of ["pinsu", "tplink", "MC801A", "MC888"] as const) {
    for (const change of ["missing band", "missing spacing", "spacing", "band", "unchanged"] as const) {
      // The merged form does not request the spacing on reads.
      if (family === "MC888" && change.includes("spacing")) continue;
      it(`protects the configured NR cell on ${family} across a ${change} readback`, async () => {
        const options = () => {
          if (family === "pinsu") {
            const r = pinsuRouter();
            return { family, url: PINSU_URL, username: "admin", password: PINSU_PASSWORD, mock: r.mock,
              locked: () => r.values["mnet_cell_lock_info"]?.includes("650000"),
              set: (band: string, spacing: string) => { r.values["mnet_cell_lock_info"] = `lte,,;nr5g,650000,142,${band},${spacing}`; } };
          }
          if (family === "tplink") {
            const r = tplinkRouter({ form: "ex", omitWanStatus: true, networkType: "3", bandSearch: { supportBandList: "B1;B3;N78S;N78N;" } });
            return { family, url: TPLINK_URL, username: "user", password: TPLINK_PASSWORD, mock: r.mock,
              locked: () => r.state.nrCellLock["nrCelllockEnable"] === "1",
              set: (band: string, spacing: string) => { Object.assign(r.state.nrCellLock, { band, scs: spacing }); } };
          }
          const packed = family === "MC801A";
          const r = zteRouter(packed ? { hw: "MC801A_HW1.0", model: "MC801A" } : {});
          const values = r.state.values;
          values["ppp_status"] = "ppp_disconnected";
          return { family: "zte-goform" as const, username: "admin", url: "http://192.168.0.1", password: ZTE_PASSWORD, mock: r.mock,
            locked: () => packed ? values["nr5g_cell_lock"]?.includes("650000") : values["Z5g_lockcell_arfcn"] === "650000",
            set: (band: string, spacing: string) => {
              if (packed) values["nr5g_cell_lock"] = `142,650000,${band},${spacing}`;
              else values["Z5g_lockcell_band"] = band;
            } };
        };
        const { mock, locked, set, ...connection } = options();
        const missing = change.startsWith("missing");
        let opaque = missing;
        const fx = runtimeFixture({ ...connection, fetchImpl: (...args) => {
          if (opaque && locked()) set(change === "missing band" ? "" : "78", change === "missing spacing" ? "" : "30");
          return mock.fetchImpl(...args);
        } });
        const { scheduler, controls, monitor } = fx.core;
        let clock = Date.now();
        const heal = new WanSelfHeal({ controls, scheduler, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock,
          log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
        controls.onExperimentalLock = event => heal.guardExperimentalLock(event);
        try {
          await monitor.refreshTelemetry();
          const lock = await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          assert.equal(locked(), true);
          const readback = scheduler.genericWrites.at(-1)?.readback;
          if (!missing) {
            assert.equal(readback, "match");
            if (change !== "unchanged") set(change === "band" ? "77" : "78", change === "spacing" ? "15" : "30");
          }
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          const offline = async (seconds: number[]) => {
            for (const sec of seconds) {
              clock = Date.parse(lock.updatedAtIso) + sec * 1000;
              await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
            }
          };
          await offline([120, 150, 180]);
          assert.equal(locked(), change !== "unchanged");
          if (missing) {
            assert.notEqual(readback, "match");
            opaque = false;
            set("78", "30");
            await offline([210, 240, 270]);
            assert.equal(locked(), false);
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const brand of ["quectel", "fibocom"] as const) {
    for (const change of ["band", "spacing"] as const) {
      it(`preserves a later NR ${change} edit on ${brand} with the same channel and PCI`, async () => {
        const fx = runtimeFixture(brand === "fibocom" ? { brand, qmodem: true, ati: "Fibocom Wireless Inc.\nFM160-EAU\n\nOK\n" } : { brand });
        try {
          fx.state.dial.up = false;
          const net = safetyNet(fx);
          const lock = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          const field = brand === "fibocom" ? "fibocomCellLock" : "lock5g";
          const manual = brand === "fibocom"
            ? (change === "band" ? "1,0,650000,142,1,5077" : "1,0,650000,142,0,5078")
            : (change === "band" ? "142,650000,30,77" : "142,650000,15,78");
          fx.state[field] = manual;
          await net.downAfter(lock, 3);
          assert.equal(fx.state[field], manual);
          assert.equal(net.rolledBack(), "");
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
          assert.equal(lock.cellLock?.scsKhz, 30);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const change of ["modem", "model", "unknown"] as const) {
    it(`checks the rollback session identity after probing (${change})`, async () => {
      const first = zteRouter(), second = zteRouter();
      first.state.values["imei"] = "860000000000000";
      let active = first;
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD,
        fetchImpl: (...args) => active.mock.fetchImpl(...args) });
      let clock = Date.now(), probes = 0;
      const { scheduler, monitor, controls } = fx.core;
      const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined, lockProbeFetch: async () => {
          if (++probes === 7) active = second;
          throw new Error("offline");
        } });
      controls.onExperimentalLock = event => heal.guardExperimentalLock(event);
      try {
        await monitor.refreshTelemetry();
        const lock = await controls.lockBands({ lteBands: [3] });
        first.state.values["ppp_status"] = "ppp_disconnected";
        Object.assign(second.state.values, first.state.values, change === "model"
          ? { model_name: "MC889" } : { imei: change === "modem" ? "86".padEnd(15, "1") : "" });
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        const offline = async (seconds: number[]) => {
          for (const sec of seconds) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
        };
        await offline([120, 150, 180]);
        assert.equal(probes, 9);
        assert.ok(second.state.posts.some(p => p.goformId === "LOGOUT"));
        assert.ok(second.state.posts.every(p => p.goformId === "LOGOUT"));
        assert.ok(!fx.applied.some(e => e.action === "auto_unlock_rf_locks"));
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, change !== "unknown");
        if (change === "unknown") {
          active = first;
          await offline([210, 240]);
          assert.equal(probes, 15);
          assert.ok(!fx.applied.some(e => e.action === "auto_unlock_rf_locks"));
          await offline([270]);
          assert.ok(fx.applied.some(e => e.action === "auto_unlock_rf_locks"));
        }
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const brand of ["quectel", "fibocom"] as const) {
    it(`does not mistake an empty or unrecognised ${brand} radio reply for a reported WAN outage`, async () => {
      for (const servingReply of ["", "OK\n", "unrecognised\nOK\n"]) {
        const fx = runtimeFixture({ brand, servingReply });
        let clock = Date.now();
        const { scheduler, monitor, controls } = fx.core;
        const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeEnabled: () => false, lockProbeFetch: async () => assert.fail("disabled") });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          assert.equal(snap.device.connectionStatus, "");
          clock = Date.parse(lock.updatedAtIso) + 180_000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          assert.deepEqual(await controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true), { applied: false, skipped: "check_expired" });
          assert.deepEqual(fx.applied.map(e => e.action), ["lock_cell"]);
        } finally { await heal.stop(); await fx.cleanup(); }
      }
    });

    it(`accepts fresh host evidence or QModem No with no ${brand} radio reading`, async () => {
      for (const qmodem of [false, true]) {
        const fx = runtimeFixture({ brand, qmodem, servingReply: "OK\n" });
        let clock = Date.now(), probes = 0;
        const { scheduler, monitor, controls } = fx.core;
        const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeEnabled: () => !qmodem,
          lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          fx.state.dial.up = false;
          const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          assert.equal(snap.device.connectionStatus, qmodem ? "902" : "");
          for (const sec of [120, 150, 180]) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          assert.equal(probes, qmodem ? 0 : 9);
          assert.equal(fx.applied.at(-1)?.action, "auto_unlock_rf_locks");
        } finally { await heal.stop(); await fx.cleanup(); }
      }
    });

    it(`checks the host route on ${brand} with a serving cell and no WAN reading, but trusts explicit QModem status`, async () => {
      for (const qmodem of [false, true]) {
        const fx = runtimeFixture({ brand, qmodem });
        let clock = Date.now(), probes = 0;
        const { scheduler, monitor, controls } = fx.core;
        const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
          now: () => clock, log: () => undefined, lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
        controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
        try {
          fx.state.dial.up = true;
          const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
          const snap = await monitor.refreshTelemetry();
          assert.ok(snap);
          assert.equal(snap.device.connectionStatus, "901");
          assert.equal(snap.device.connectionInferred === true, !qmodem);
          for (const sec of [120, 150, 180]) {
            clock = Date.parse(lock.updatedAtIso) + sec * 1000;
            await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
          }
          assert.equal(probes, qmodem ? 0 : 9);
          assert.equal(fx.applied.filter(e => e.action === "auto_unlock_rf_locks").length, qmodem ? 0 : 1);
          if (qmodem) {
            assert.deepEqual(await controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true), { applied: false, skipped: "wan_up" });
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      }
    });
  }

  for (const combined of [true, false]) {
    it(`only a separate LTE release can keep a previously confirmed NR cell on goform (combined ${combined})`, async () => {
      const zte = zteRouter({ hw: "1.0", model: combined ? "MC8512" : "MC801A" });
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
      const { monitor, controls } = fx.core;
      try {
        await monitor.refreshTelemetry();
        // The combined CELL_LOCK form has no side effect in this test
        // router. Give both branches the same confirmed LTE reading.
        if (combined) Object.assign(zte.state.values, { lte_pci_lock: "211", lte_earfcn_lock: "300" });
        const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
        assert.equal(lock.cellLock?.pci, 211);
        const prior = { rat: "NR", band: 78, arfcn: 650000, pci: 142 } as const;
        Object.assign(zte.state.values, { nr5g_cell_lock: "142,650000,78,30", ppp_status: "ppp_disconnected" });
        fx.stateStore.update({ selfHealLockWatch: { settled: false, guard: true, lockUpdatedAtIso: lock.updatedAtIso,
          kind: "cell", guardedCells: { retained: prior, LTE: lock.cellLock! } } });
        const start = zte.state.posts.length;
        const rollback = controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true);
        if (combined) await assert.rejects(rollback, /earlier lock/);
        else {
          assert.ok((await rollback).applied);
          assert.deepEqual(controls.getPersistedLockState().cellLock, prior);
        }
        assert.equal(zte.state.values["nr5g_cell_lock"], "142,650000,78,30");
        assert.deepEqual(zte.state.posts.slice(start).map(p => p.goformId).filter(id => id.includes("CELL")),
          combined ? [] : ["LTE_LOCK_CELL_SET"]);
      } finally { await fx.cleanup(); }
    });
  }

  it("removes only the watched cell even with the band and mode switches disabled", async () => {
    const zte = zteRouter();
    Object.assign(zte.state.values, { lte_band_lock: "0x5", nr5g_band_mask: "41,78", net_select: "Only_LTE" });
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
    try {
      const net = safetyNet(fx, () => { zte.state.values["ppp_status"] = "ppp_disconnected"; });
      await fx.core.monitor.refreshTelemetry();
      fx.core.scheduler.device.setDisabledWrites([{ model: "MC888", feature: "bandLock" }, { model: "MC888", feature: "networkMode" }]);
      const lock = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      const start = zte.state.posts.length;
      await net.downAfter(lock, 3);
      assert.deepEqual(zte.state.posts.slice(start).map(p => p.goformId).filter(id => id !== "LOGOUT" && id !== "DEVELOPER_OPTION_LOGIN"), ["LTE_LOCK_CELL_SET"]);
      assert.equal(zte.state.values["net_select"], "Only_LTE");
      assert.equal(zte.state.values["lte_band_lock"], "0x5");
      assert.equal(zte.state.values["nr5g_band_mask"], "41,78");
      const kept = fx.core.controls.getPersistedLockState();
      assert.deepEqual([kept.mode, kept.cellLock, kept.lteBands, kept.nrBands], ["band_lock", null, [1, 3], [41, 78]]);
      assert.match(net.rolledBack(), /cell lock/);
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
    } finally { await fx.cleanup(); }
  });

  it("keeps a separate NSA restriction on an LTE-only change and its rollback", async () => {
    const fx = runtimeFixture();
    try {
      const { controls } = fx.core;
      fx.state.nrBand = MODULE_NR_BANDS;
      fx.state.nsaBand = "78";
      const all = await controls.lockBands({ lteBands: "all" });
      assert.deepEqual([all.mode, all.lteBands, all.nrBands, all.bandReadback?.nrNsaBands], ["band_lock", "all", [], [78]]);
      const lock = await controls.lockBands({ lteBands: [3] });
      fx.state.serving = "none";
      assert.equal((await controls.rollBackLocks(lock.updatedAtIso, { lteMask: "all" }, "band", () => true)).applied, true);
      const kept = controls.getPersistedLockState();
      assert.deepEqual([kept.mode, kept.lteBands, kept.nrBands, kept.bandReadback?.nrNsaBands], ["band_lock", "all", [], [78]]);
    } finally { await fx.cleanup(); }
  });

  for (const status of ["missing LTE", "missing NR", "independent NSA"] as const) {
    it(`keeps only confirmed band settings after a cell release with ${status}`, async () => {
      const fx = runtimeFixture({ atErrors: status === "missing LTE" ? ['AT+QNWPREFCFG="lte_band"']
        : status === "missing NR" ? ['AT+QNWPREFCFG="nr5g_band"'] : [] });
      try {
        const { controls } = fx.core;
        fx.state.lteBand = "1:3:5:7:8:20:28:38:40:41";
        fx.state.nrBand = MODULE_NR_BANDS;
        fx.state.nsaBand = status === "independent NSA" ? "78" : "1:3:28:41:78";
        const lock = status === "missing NR"
          ? await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })
          : await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        fx.state.serving = "none";
        const result = await controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true);
        assert.equal(result.applied, true);
        const kept = controls.getPersistedLockState();
        assert.deepEqual([kept.lteBands, kept.nrBands, kept.cellLock], ["all", [], null]);
        assert.equal(kept.mode, status === "independent NSA" ? "band_lock" : "unlocked");
        assert.deepEqual(kept.bandReadback?.nrNsaBands, status === "independent NSA" ? [78] : "all");
        assert.equal(kept.bandReadback?.lteBands, status === "missing LTE" ? null : "all");
        assert.equal(kept.bandReadback?.nrBands, status === "missing NR" ? null : "all");
      } finally { await fx.cleanup(); }
    });
  }

  for (const brand of ["quectel", "fibocom"] as const) {
    it(`does not reset ${brand} bands during a targeted cell release`, async () => {
      const fx = runtimeFixture({ brand, qmodem: brand === "fibocom" });
      fx.state.dial.up = false;
      const net = safetyNet(fx);
      try {
        const original = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.fibocomAct];
        const before = original();
        const lock = await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
        const start = fx.state.executedCommands.length;
        await net.downAfter(lock, 3);
        assert.equal(fx.applied.at(-1)?.action, "auto_unlock_rf_locks");
        assert.deepEqual(original(), before);
        assert.deepEqual(fx.state.executedCommands.slice(start).filter(c => /^(?:AT\+(?:GTACT|GTCELLLOCK)=|AT\+(?:QNWPREFCFG|QNWLOCK)="[^"]+",)/.test(c)),
          [brand === "quectel" ? 'AT+QNWLOCK="common/4g",0' : "AT+GTCELLLOCK=0"]);
      } finally { await fx.cleanup(); }
    });
  }

  for (const attempt of ["manual", "mixed", "missing", "during"] as const) {
    it(`honors a disabled network mode write during a Quectel ${attempt} unlock`, async () => {
      let miss = false;
      let mid: (() => void) | null = null;
      const fx = runtimeFixture({ refuseCommand: cmd => {
        if (cmd === 'AT+QNWLOCK="common/4g",0') mid?.();
        if (miss && cmd === 'AT+QNWPREFCFG="mode_pref"') {
          miss = false;
          return true;
        }
        return false;
      } });
      const { monitor, scheduler, controls } = fx.core;
      try {
        fx.state.modePref = "LTE";
        fx.state.nrDisableMode = "2";
        await monitor.refreshTelemetry();
        const disable = () => scheduler.device.setDisabledWrites([{ model: "RM520N-GL", feature: "networkMode" }]);
        if (attempt === "during") mid = disable;
        else disable();
        const net = safetyNet(fx);
        await controls.lockBands({ lteBands: [3] });
        const lock = await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 });
        fx.state.executedCommands.length = 0;
        if (attempt === "manual" || attempt === "during") await controls.unlockAllLocks();
        else {
          miss = attempt === "missing";
          await net.downAfter(lock, 3);
          assert.equal(miss, false);
          assert.ok(net.rolledBack());
        }
        assert.equal(scheduler.device.writeAccess("networkMode"), "disabled");
        assert.deepEqual([fx.state.modePref, fx.state.nrDisableMode, fx.state.lock4g], ["LTE", "2", "0"]);
        assert.ok(fx.state.lteBand.includes(":"));
        assert.ok(!fx.state.executedCommands.some(c => /^AT\+QNWPREFCFG="(?:mode_pref|nr5g_disable_mode)",/.test(c)));
        assert.equal(fx.applied.at(-1)?.check?.readback, "match");
      } finally { await fx.cleanup(); }
    });
  }

  for (const [restore, missing] of [[true, false], [false, false], [true, true], [false, true]] as const) {
    it(`honors ${missing ? "missing data" : "manual edits"} in the final Fibocom ${restore ? "restore" : "unlock"} form`, async () => {
      let reads = 0;
      let armed = false;
      const fx = runtimeFixture({ brand: "fibocom", qmodem: true, refuseCommand: cmd => {
        if (armed && cmd === "AT+GTACT?" && ++reads === 3) {
          if (missing) return true;
          fx.state.fibocomAct = "17,6,2,107,541,578";
        }
        return false;
      } });
      try {
        const { controls } = fx.core;
        if (!restore) fx.state.fibocomAct = "17,6,2";
        const lock = await controls.lockBands({ lteBands: [3] });
        fx.state.serving = "none";
        fx.state.dial.up = false;
        fx.state.executedCommands.length = 0;
        armed = true;
        const result = await controls.rollBackLocks(lock.updatedAtIso, restore ? { lteMask: "5" } : undefined, "band", () => true, true);
        assert.ok(reads >= 3);
        assert.deepEqual(result, { applied: false, skipped: missing ? "check_expired" : "lock_changed" });
        assert.ok(!fx.state.executedCommands.some(c => c.startsWith("AT+GTACT=") || c.startsWith("AT+GTCELLLOCK=")));
        if (!missing) assert.equal(fx.state.fibocomAct, "17,6,2,107,541,578");
      } finally { await fx.cleanup(); }
    });
  }

  it("preserves the mode and preferences on a combined Fibocom unlock, refusing an unreadable form", async () => {
    const errors: string[] = [];
    const fx = runtimeFixture({ brand: "fibocom", atErrors: errors });
    try {
      await fx.core.monitor.refreshTelemetry();
      const model = fx.core.scheduler.device.current?.model;
      assert.ok(model);
      fx.core.scheduler.device.setDisabledWrites([{ model, feature: "networkMode" }]);
      fx.state.fibocomAct = "14,1,2,103,578";
      errors.push("AT+GTACT?");
      fx.state.executedCommands.length = 0;
      await assert.rejects(fx.core.controls.unlockAllLocks());
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1] }));
      assert.ok(!fx.state.executedCommands.some(c => c.startsWith("AT+GTACT=") || c.startsWith("AT+GTCELLLOCK=")));
      errors.length = 0;
      await fx.core.controls.unlockAllLocks();
      assert.equal(fx.state.fibocomAct, "14,1,2");
      fx.core.scheduler.device.setDisabledWrites([]);
      await fx.core.controls.unlockAllLocks();
      assert.equal(fx.state.fibocomAct, "17,6,2");
    } finally { await fx.cleanup(); }
  });

  for (const reqproc of [false, true]) {
    it(`honors a disabled mode switch while preparing the optional ZTE unlock form (reqproc=${reqproc})`, async () => {
      const z = zteRouter({ reqproc });
      z.state.values["net_select"] = "Only_LTE";
      z.state.values["lte_band_lock"] = "0x4";
      const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD,
        fetchImpl: async (input, init) => {
          const res = await z.mock.fetchImpl(input, init);
          if (z.state.posts.some(p => p.goformId === "BAND_SELECT") &&
            new URL(String(input)).searchParams.get("cmd") === (reqproc ? "get_token" : "RD")) {
            fx.core.scheduler.device.setDisabledWrites([{ model: reqproc ? "CPE_NV8645" : "MC888", feature: "networkMode" }]);
          }
          return res;
        } });
      try {
        await fx.core.controls.unlockAllLocks();
        assert.equal(fx.core.scheduler.device.writeAccess("networkMode"), "disabled");
        assert.equal(z.state.values["net_select"], "Only_LTE");
        assert.ok(!z.state.posts.some(p => p.goformId === "SET_BEARER_PREFERENCE"));
        assert.equal(fx.applied.at(-1)?.check?.readback, "match");
      } finally { await fx.cleanup(); }
    });
  }

  it("honors a disabled mode switch while preparing the optional Tozed unlock form", async () => {
    const z = tozedRouter();
    z.state[218] = { networkMode: "3", mode5g: "0" };
    z.state[161] = { ...z.state[161], band_4g_switch: "1", band_4g_mask: "4" };
    const fx = runtimeFixture({ family: "tozed", url: TOZED_URL, username: "admin", password: TOZED_PASSWORD,
      fetchImpl: async (input, init) => {
        const res = await z.mock.fetchImpl(input, init);
        if (z.posts.some(row => row["cmd"] === 161) && String(init?.body).includes('"cmd":233')) {
          fx.core.scheduler.device.setDisabledWrites([{ model: "VN007+", feature: "networkMode" }]);
        }
        return res;
      } });
    try {
      await fx.core.controls.unlockAllLocks();
      assert.equal(fx.core.scheduler.device.writeAccess("networkMode"), "disabled");
      assert.deepEqual(z.state[218], { networkMode: "3", mode5g: "0" });
      assert.ok(!z.posts.some(row => row["cmd"] === 218));
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
    } finally { await fx.cleanup(); }
  });

  it("keeps the ZTE bearer setting when the separate mode switch is off", async () => {
    const zte = zteRouter();
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
    try {
      await fx.core.controls.lockBands({ lteBands: [3], networkMode: "03" });
      const original = zte.state.values["net_select"];
      fx.core.scheduler.device.setDisabledWrites([{ model: "MC888", feature: "networkMode" }]);
      await fx.core.controls.unlockAllLocks();
      assert.equal(zte.state.values["net_select"], original);
      assert.equal(zte.state.posts.filter(p => p.goformId === "SET_BEARER_PREFERENCE").length, 1);
      fx.core.scheduler.device.setDisabledWrites([]);
      await fx.core.controls.unlockAllLocks();
      assert.equal(zte.state.posts.filter(p => p.goformId === "SET_BEARER_PREFERENCE").length, 2);
    } finally { await fx.cleanup(); }
  });

  it("reports every Quectel setting in a manual unlock", async () => {
    const fx = runtimeFixture();
    try {
      await fx.core.controls.unlockAllLocks();
      assert.deepEqual(fx.applied.at(-1)?.check?.endpoints, ["AT+QNWLOCK/4g", "AT+QNWLOCK/5g", "AT+QNWPREFCFG/lte_band",
        "AT+QNWPREFCFG/nr5g_band", "AT+QNWPREFCFG/nsa_nr5g_band", "AT+QNWPREFCFG/nr5g_disable_mode", "AT+QNWPREFCFG/mode_pref"].map(n => `openwrt:${n}`));
    } finally { await fx.cleanup(); }
  });

  for (const rat of ["LTE", "NR"] as const) {
    it(`does not claim a zWRT ${rat} rollback or reset every band if the lock is never reported`, async () => {
      const z = zwrtRouter({ omitCell: rat });
      const fx = runtimeFixture({ family: "zte-zwrt", url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD, fetchImpl: z.mock.fetchImpl });
      const net = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockCell(rat === "LTE" ? { rat, band: 1, arfcn: 300, pci: 211 } : { rat, band: 78, arfcn: 650000, pci: 142 });
        await net.downAfter(lock, 3);
        assert.equal(net.rolledBack(), "");
        assert.equal(fx.core.controls.getPersistedLockState().cellLock?.rat, rat);
        assert.equal(z.calls.filter(c => /^nwinfo_(lock|reset)/.test(c.method)).length, 1);
        assert.equal(z.netinfo[rat === "LTE" ? "lock_lte_cell" : "lock_nr_cell"], rat === "LTE" ? "211,300" : "142,650000,78");
      } finally { await fx.cleanup(); }
    });
  }

  it("keeps a secondary radio selection on a zWRT router during a targeted cell release", async () => {
    for (const rat of ["LTE", "NR"] as const) {
      const z = zwrtRouter();
      z.netinfo["nr5g_sa_band_lock"] = "41,78";
      const fx = runtimeFixture({ family: "zte-zwrt", url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD, fetchImpl: z.mock.fetchImpl });
      const net = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockCell(rat === "LTE" ? { rat, band: 1, arfcn: 300, pci: 211 } : { rat, band: 78, arfcn: 650000, pci: 142 });
        await net.downAfter(lock, 3);
        assert.equal(z.netinfo["nr5g_sa_band_lock"], "41,78");
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        assert.equal(!!net.rolledBack(), rat === "LTE", "only LTE can be cleared independently");
      } finally { await fx.cleanup(); }
    }
  });

  for (const form of ["mr", "ex"] as const) {
    it(`keeps a TP-Link ${form} cell lock with no reported WAN state when host checks are off`, async () => {
      const router = tplinkRouter({ form, omitWanStatus: true, networkType: "3" });
      const fx = runtimeFixture({ family: "tplink", username: form === "mr" ? "admin" : "user",
        url: TPLINK_URL, password: TPLINK_PASSWORD, fetchImpl: router.mock.fetchImpl });
      const { scheduler, monitor, controls } = fx.core;
      let clock = Date.now(), probes = 0;
      const heal = new WanSelfHeal({ scheduler, monitor, controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0,
        now: () => clock, log: () => undefined, lockProbeEnabled: () => false,
        lockProbeFetch: async () => { probes++; throw new Error("offline"); } });
      controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      try {
        const lock = await controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        for (const sec of [120, 150, 180]) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
        assert.equal(probes, 0);
        assert.equal(controls.getPersistedLockState().mode, "cell_lock");
        assert.equal(snap.device.connectionStatus, "");
        assert.deepEqual(await controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, false), { applied: false, skipped: "check_expired" });
        assert.ok(!fx.applied.some(e => e.action === "auto_unlock_rf_locks"));
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const family of ["pinsu", "tozed", "nradio", "fiberhome", "mr", "nx"] as const) {
    it(`uses a targeted cell release on ${family} without resetting the mode or other bands`, async () => {
      const router = family === "pinsu" ? pinsuRouter() : family === "tozed" ? tozedRouter() : family === "nradio" ? nradioModule()
        : family === "fiberhome" ? fiberhomeRouter() : family === "mr" ? tplinkRouter({ networkType: "3" })
        : tplinkRouter({ form: "ex", bandSearch: { supportBandList: "B1;B3;N78S;N78N;" } });
      await router.client.withSession(async s => {
        await s.setBandLock({ lte: family === "fiberhome" ? "all" : [1, 3], nr: null, networkMode: family === "fiberhome" ? "lte" : null }, newWriteCheck());
        await s.setCellLock({ rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null }, newWriteCheck());
        const before = await s.lockState();
        const check = newWriteCheck();
        let reread = false;
        await s.unlockAll(check, { cells: ["LTE"], recheck: () => { reread = true; } });
        const after = await s.lockState();
        assert.equal(reread, true);
        assert.deepEqual([after.lteBands, after.nrBands, after.networkMode], [before.lteBands, before.nrBands, before.networkMode]);
        assert.equal(after.lteCell?.locked, family === "nradio" ? undefined : false);
        assert.equal(check.readback, family === "nradio" ? "unknown" : "match");
      });
    });
  }

  it("never advertises a rejected automatic cell release as successful", async () => {
    const zte = zteRouter({ z5gLockSticks: true });
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
    try {
      const lock = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      zte.state.values["ppp_status"] = "ppp_disconnected";
      await assert.rejects(fx.core.controls.rollBackLocks(lock.updatedAtIso, undefined, "cell", () => true, true), /confirm/i);
      assert.equal(fx.core.controls.getPersistedLockState().mode, "cell_lock");
      assert.ok(!fx.applied.some(e => e.action === "auto_unlock_rf_locks"));
    } finally { await fx.cleanup(); }
  });

  it("does not erase a restricted NR selection just to reset the LTE side on zWRT", async () => {
    const z = zwrtRouter();
    z.netinfo["nr5g_sa_band_lock"] = "41";
    const fx = runtimeFixture({ family: "zte-zwrt", url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD, fetchImpl: z.mock.fetchImpl });
    try {
      const net = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      const lock = await fx.core.controls.lockBands({ lteBands: [3] });
      await net.downAfter(lock, 3);
      assert.equal(z.netinfo["nr5g_sa_band_lock"], "41");
      assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
      assert.equal(net.rolledBack(), "");
    } finally { await fx.cleanup(); }
  });

  for (const saved of [false, true]) it(`resumes only the remaining NR step of a goform rollback (saved=${saved})`, async () => {
    const refuse: string[] = [];
    const zte = zteRouter({ refuse });
    const fx = runtimeFixture({ family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
    const writes = () => zte.state.posts.map(p => p.goformId).filter(id => id !== "LOGOUT" && id !== "DEVELOPER_OPTION_LOGIN");
    try {
      if (saved) {
        zte.state.values["lte_band_lock"] = "0x5";
        zte.state.values["nr5g_band_mask"] = "41,78";
      }
      let restore: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = change => { restore = change.saved ?? undefined; };
      const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      assert.equal(!!restore, saved);
      zte.state.values["ppp_status"] = "ppp_disconnected";
      const nr = "WAN_PERFORM_NR5G_BAND_LOCK_MERGE";
      const undo = () => fx.core.controls.rollBackLocks(lock.updatedAtIso, restore, "band", () => true, true);
      refuse.push(nr);
      const n = writes().length;
      await assert.rejects(undo(), /failure/);
      assert.deepEqual(writes().slice(n), ["BAND_SELECT", nr]);
      const partial = fx.core.controls.getPersistedLockState();
      assert.equal(partial.updatedAtIso, lock.updatedAtIso);
      assert.deepEqual(partial.lteBands, saved ? [1, 3] : "all");
      assert.deepEqual(partial.bandReadback?.lteBands, partial.lteBands);
      assert.deepEqual(partial.nrBands, [78]);
      refuse.length = 0;
      const expected = zte.state.values["lte_band_lock"]!;
      zte.state.values["lte_band_lock"] = "0x40";
      assert.deepEqual(await undo(), { applied: false, skipped: "lock_changed" });
      assert.deepEqual(writes().slice(n), ["BAND_SELECT", nr]);
      zte.state.values["lte_band_lock"] = expected;
      const result = await undo();
      assert.ok(result.applied);
      assert.deepEqual(result.lockState?.nrBands, saved ? [41, 78] : []);
      assert.deepEqual(writes().slice(n), ["BAND_SELECT", nr, nr]);
    } finally { await fx.cleanup(); }
  });

  for (const first of [true, false]) it(`guards only a confirmed partial goform lock after rejection (first=${first})`, async () => {
    const nr = "WAN_PERFORM_NR5G_BAND_LOCK_MERGE";
    const refuse = [first ? "BAND_SELECT" : nr];
    const zte = zteRouter({ refuse });
    const dir = tempDir("fengsui-half-lock-");
    let clock = Date.now();
    const start = () => {
      const fx = runtimeFixture({ dir, family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
      const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
        lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
      fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      heal.start();
      return { fx, heal };
    };
    let run = start();
    try {
      await run.fx.core.monitor.refreshTelemetry();
      const writes = () => zte.state.posts.map(p => p.goformId).filter(id => id !== "LOGOUT" && id !== "DEVELOPER_OPTION_LOGIN");
      const n = writes().length;
      await assert.rejects(run.fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] }), /failure/);
      assert.equal(run.fx.applied.length, 0);
      assert.equal(run.fx.audits.at(-1)?.outcome, "failed");
      const lock = run.fx.core.controls.getPersistedLockState();
      if (first) {
        assert.equal(lock.mode, "unlocked");
        assert.equal(run.heal.lockDeadlineMs, null);
        assert.deepEqual(writes().slice(n), ["BAND_SELECT"]);
        return;
      }
      assert.equal(lock.mode, "band_lock");
      assert.deepEqual([lock.lteBands, lock.nrBands], [[3], []]);
      assert.equal(run.heal.lockDeadlineMs, Date.parse(lock.updatedAtIso) + 180_000);
      assert.equal(run.fx.stateStore.getState().selfHealLockWatch?.settled, false);
      assert.deepEqual(writes().slice(n), ["BAND_SELECT", nr]);
      await run.heal.stop();
      await run.fx.cleanup(true);
      refuse.length = 0;
      zte.state.values["ppp_status"] = "ppp_disconnected";
      clock = Date.parse(lock.updatedAtIso) + 181_000;
      run = start();
      const down = await run.fx.core.monitor.refreshTelemetry();
      assert.ok(down);
      await run.heal.ingestTelemetry({ ...down, capturedAtMs: clock });
      assert.equal(run.heal.lockDeadlineMs, null);
      assert.equal(run.fx.core.controls.getPersistedLockState().mode, "unlocked");
      assert.deepEqual(writes().slice(n), ["BAND_SELECT", nr, "BAND_SELECT"]);
    } finally { await run.heal.stop(); await run.fx.cleanup(); }
  });

  it("respects a manual data disconnect across restarts on a router with no data switch readback", async () => {
    const zte = zteRouter();
    const dir = tempDir("fengsui-intent-");
    let clock = Date.now();
    let probes = 0;
    const start = () => {
      const fx = runtimeFixture({ dir, family: "zte-goform", url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, fetchImpl: zte.mock.fetchImpl });
      const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
        lockRollbackAfterMs: 0, reconnectAfterMs: 3 * 60_000, now: () => clock, log: () => undefined,
        lockProbeFetch: async () => { probes += 1; throw new Error("offline"); } });
      fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
      heal.start();
      return { fx, heal };
    };
    let run = start();
    try {
      await run.fx.core.monitor.refreshTelemetry();
      const lock = await run.fx.core.controls.lockBands({ lteBands: [1] });
      await run.fx.core.controls.setMobileData(false);
      const posts = () => zte.state.posts.map(p => p.goformId).filter(id => id !== "LOGOUT");
      const manual = posts();
      assert.equal(manual.at(-1), "DISCONNECT_NETWORK");
      const down = await run.fx.core.monitor.refreshTelemetry();
      assert.equal(down?.device.connectionStatus, "902");
      assert.ok(down);
      const tick = async (min: number) => {
        clock = Date.parse(lock.updatedAtIso) + min * 60_000;
        await run.heal.ingestTelemetry({ ...down, capturedAtMs: clock });
      };
      for (const min of [2, 2.5, 3, 6, 9]) await tick(min);
      assert.deepEqual(posts(), manual);
      assert.equal(probes, 0);
      assert.equal(run.heal.pauseBlock(), null);
      await run.heal.stop();
      await run.fx.cleanup(true);
      run = start();
      for (const min of [10, 13, 16]) await tick(min);
      assert.deepEqual(posts(), manual);
      assert.equal(probes, 0);
      await run.fx.core.controls.setMobileData(true);
      for (const min of [17, 18]) await tick(min);
      assert.equal(run.heal.status().reconnect.wanDownSinceIso, new Date(Date.parse(lock.updatedAtIso) + 17 * 60_000).toISOString());
    } finally { await run.heal.stop(); await run.fx.cleanup(); }
  });

  it("ends pending changes on an explicit airplane-mode command, even when subsequent reports omit the flag", async () => {
    const fx = runtimeFixture();
    let clock = Date.now();
    const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls,
      lockRollbackAfterMs: 0, reconnectAfterMs: 3 * 60_000, now: () => clock, log: () => undefined });
    fx.core.controls.onExperimentalLock = change => heal.guardExperimentalLock(change);
    heal.start();
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [1] });
      heal.guardLinkChange({ kind: "sim_slot", appliedAtMs: Date.parse(lock.updatedAtIso), change: null });
      await fx.core.controls.setAirplaneMode(true, { confirm: true });
      assert.equal(heal.pauseBlock(), null);
      assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
      assert.equal(fx.stateStore.getState().selfHealLinkWatches.length, 0);
      fx.state.serving = "none";
      const down = await fx.core.monitor.refreshTelemetry();
      assert.ok(down);
      for (const min of [1, 4, 7]) {
        clock = Date.parse(lock.updatedAtIso) + min * 60_000;
        await heal.ingestTelemetry({ ...down, capturedAtMs: clock, status: null });
      }
      assert.equal(heal.status().reconnect.wanDownSinceIso, null);
      assert.equal(fx.state.lteBand, "1");
      assert.equal(fx.state.cfun, 4);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  it("ends the watch when the connection is pointed at another router: what was read on the earlier one is never written to this one", async () => {
    const fx = runtimeFixture();
    let clock = Date.now();
    const alerts: AlertEventRecord[] = [];
    fx.core.scheduler.on("alert", (alert: AlertEventRecord) => alerts.push(alert));
    const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock, log: () => undefined });
    fx.core.controls.onExperimentalLock = (change) => heal.guardExperimentalLock(change);
    heal.start();
    try {
      fx.state.lteBand = "1:3:7";
      const lock = await fx.core.controls.lockBands({ lteBands: [1, 3] });
      assert.equal(fx.state.lteBand, "1:3");
      assert.notEqual(heal.lockDeadlineMs, null, "the lock is watched for 3 minutes");
      // The same router saved again (a new password, say): still the router the lock was made on
      await fx.core.scheduler.applyConnection({ ...OPENWRT, family: "openwrt" });
      assert.notEqual(heal.lockDeadlineMs, null, "the same address and brand: the watch goes on");
      // Another address: another router (the mock answers there too, as that router would)
      await fx.core.scheduler.applyConnection({ ...OPENWRT, url: "http://192.168.2.1", family: "openwrt" });
      assert.equal(heal.lockDeadlineMs, null, "the change was made on the earlier router: no longer watched");
      assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true, "and a restart does not pick it up again");
      assert.deepEqual(alerts.map((alert) => [alert.severity, alert.code]), [["warning", "ROLLBACK_WATCH_ENDED"]]);
      assert.match(alerts[0]?.messageEn ?? "", /another router.*will not be put back/);
      // That router is offline three minutes after the lock: FengSui writes nothing to it
      fx.state.serving = "none";
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.equal(snap?.device.connectionStatus, "902");
      clock = Date.parse(lock.updatedAtIso) + 3 * 60_000 + 1000;
      if (snap) await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
      assert.equal(fx.state.lteBand, "1:3", "the band setting read on the earlier router was not written here");
      assert.deepEqual(fx.applied.map((event) => event.action).filter((action) => action.startsWith("auto_")), []);
    } finally {
      await heal.stop();
      await fx.cleanup();
    }
  });

  it("ends the watch too when the switch to another router was waiting right behind the lock it is for", async () => {
    const fx = runtimeFixture();
    const alerts: AlertEventRecord[] = [];
    fx.core.scheduler.on("alert", (alert: AlertEventRecord) => alerts.push(alert));
    const heal = new WanSelfHeal({ scheduler: fx.core.scheduler, monitor: fx.core.monitor, controls: fx.core.controls, lockRollbackAfterMs: 0, reconnectAfterMs: 0, log: () => undefined });
    fx.core.controls.onExperimentalLock = (change) => heal.guardExperimentalLock(change);
    heal.start();
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry());
      fx.state.lteBand = "1:3:7";
      // The lock goes into its session; the switch to another address is asked for while it runs, and takes its turn right after it
      const locking = fx.core.controls.lockBands({ lteBands: [1, 3] });
      const switching = fx.core.scheduler.applyConnection({ ...OPENWRT, url: "http://192.168.2.1", family: "openwrt" });
      const lock = await locking;
      await switching;
      assert.equal(lock.mode, "band_lock", "the lock ran, on the router it was asked of");
      assert.equal(heal.lockDeadlineMs, null, "and is not watched on the router now connected");
      assert.equal(heal.pauseBlock(), null);
      assert.deepEqual(alerts.map((alert) => alert.code), ["ROLLBACK_WATCH_ENDED"], "its owner is told it will not be put back");
    } finally {
      await heal.stop();
      await fx.cleanup();
    }
  });

  it("a band lock that set the network mode is rolled back to the mode read before it", async () => {
    const fx = runtimeFixture();
    const net = safetyNet(fx);
    try {
      fx.state.lteBand = "1:3";
      const lock = await fx.core.controls.lockBands({ lteBands: [1], networkMode: "03" });
      assert.deepEqual([fx.state.lteBand, fx.state.modePref], ["1", "LTE"]);
      await net.downAfter(lock, 3);
      assert.deepEqual([fx.state.lteBand, fx.state.modePref, fx.state.nrDisableMode, fx.state.nrBand], ["1:3", "AUTO", "0", "41:78"], "the mode as it was; the NR bands the lock left alone, too");
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
      assert.match(net.rolledBack(), /the band setting from before the lock was written back/);
    } finally {
      await fx.cleanup();
    }
  });

  it("rolls a lock back on a Tozed router, which says through cmd 113 whether it is connected", async () => {
    const tozed = tozedRouter();
    const fx = runtimeFixture({ family: "tozed", fetchImpl: tozed.mock.fetchImpl, url: TOZED_URL, username: "admin", password: TOZED_PASSWORD });
    const net = safetyNet(fx, () => {
      tozed.state[113] = { network_status: "0" };
    });
    try {
      tozed.state[161] = { ...tozed.state[161], band_4g_switch: "1", band_4g_mask: bandsToHex([1, 3, 7]) };
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([tozed.state[161]?.["band_5g_switch"], tozed.state[161]?.["band_5g_mask"]], ["1", bandsToHex([78])]);
      await net.downAfter(lock, 3);
      assert.deepEqual(
        [tozed.state[161]?.["band_4g_switch"], tozed.state[161]?.["band_4g_mask"], tozed.state[161]?.["band_5g_switch"]],
        ["1", bandsToHex([1, 3, 7]), "0"],
        "LTE as it was, NR on every band again"
      );
      assert.match(net.rolledBack(), /the band setting from before the lock was written back/);
    } finally {
      await fx.cleanup();
    }
  });

  /** Exercise the watcher with a simulated offline host and no live requests. */
  function offlineWatch(fx: ReturnType<typeof runtimeFixture>) {
    const { scheduler, controls, monitor } = fx.core;
    let clock = Date.now();
    const heal = new WanSelfHeal({ controls, scheduler, monitor, lockRollbackAfterMs: 0, reconnectAfterMs: 0, now: () => clock,
      log: () => undefined, lockProbeFetch: async () => { throw new Error("offline"); } });
    controls.onExperimentalLock = event => heal.guardExperimentalLock(event);
    return {
      start: () => heal.start(),
      stop: () => heal.stop(),
      run: async (lock: PersistedLockState, seconds = [120, 150, 180, 240, 300, 360, 420]) => {
        const snap = await monitor.refreshTelemetry();
        assert.ok(snap);
        for (const sec of seconds) {
          clock = Date.parse(lock.updatedAtIso) + sec * 1000;
          await heal.ingestTelemetry({ ...snap, capturedAtMs: clock });
        }
      },
    };
  }

  for (const stage of ["recovery", "readback", "before another lock"] as const) {
    for (const operation of ["lte", "nr", "cell"] as const) it(`preserves the module's expanded bands across a missing capability list (${stage}, ${operation})`, async () => {
      let skip = -1;
      const fx = runtimeFixture({ refuseCommand: cmd => cmd === 'AT+QNWPREFCFG="ue_capability_band"' && --skip === 0 });
      const heal = offlineWatch(fx);
      const { controls } = fx.core;
      try {
        await controls.unlockAllLocks();
        const { lteBand, nrBand, nsaBand } = fx.state;
        if (stage === "readback") skip = 2;
        if (operation === "cell") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
        else {
          if (stage === "readback") {
            fx.state.lteBand = "1:3";
            fx.state.nrBand = "41";
            fx.state.nsaBand = "28";
            skip = -1;
            await controls.lockBands({ lteBands: [3], nrBands: [78] });
            skip = 3;
            await controls.lockBands(operation === "nr" ? { nrBands: "all" } : { lteBands: "all" });
          } else await controls.lockBands(operation === "nr" ? { nrBands: [78] } : { lteBands: [3] });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        }
        fx.state.serving = "none";
        if (stage !== "readback") skip = 1;
        if (stage === "before another lock") {
          await controls.lockBands(operation === "nr" ? { nrBands: [78] } : { lteBands: [3] })
            .catch((err: unknown) => assert.ok(err instanceof CpeControlValidationError));
        }
        await heal.run(controls.getPersistedLockState());
        assert.ok(skip <= 0);
        const expected = stage !== "readback" || operation === "cell" ? [lteBand, nrBand, nsaBand]
          : operation === "nr" ? ["1:3", nrBand, nsaBand] : [lteBand, "41", "28"];
        assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand], expected);
        assert.equal(fx.state.lock4g, "0");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const [part, missing] of [
    ["nsa", /,"nsa_nr5g_band",[0-9:]+/], ["sa", /,"nr5g_band",[0-9:]+/], ["lte", /,"lte_band",[0-9:]+/],
  ] as const) {
    for (const phase of ["before", "write", "readback", "unlock", "recovery", "cell", "restore"] as const) {
      it(`honours separate module tables on a partial ${part} reply at ${phase}`, async () => {
        let skip = -1;
        const fx = runtimeFixture({ capabilityReply: text => --skip === 0 ? text.replace(missing, "") : text });
        const heal = offlineWatch(fx);
        const { controls } = fx.core;
        const selection = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.lock4g];
        try {
          await controls.unlockAllLocks();
          const original = selection();
          if (phase === "cell") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
          else await controls.lockBands(phase === "recovery" ? { lteBands: [3] } : { lteBands: [3], nrBands: [78] });
          if (phase === "recovery" || phase === "cell" || phase === "restore") {
            fx.state.serving = "none";
            skip = phase === "restore" ? 2 : 1;
            await heal.run(controls.getPersistedLockState());
            assert.deepEqual(selection(), original);
          } else if (phase === "readback") {
            skip = 3;
            await controls.lockBands({ nrBands: "all" });
            assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
            assert.deepEqual(selection(), ["3", ...original.slice(1)]);
          } else {
            if (phase === "unlock") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
            const locked = selection();
            skip = phase === "write" ? 2 : 1;
            await assert.rejects(phase === "unlock" ? controls.unlockAllLocks() : controls.lockBands({ nrBands: "all" }),
              /supported bands|capability band list/);
            assert.deepEqual(selection(), locked, "the release must be atomic when its inputs are incomplete");
          }
          assert.ok(skip <= 0);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const [part, short] of [
    ["lte", (s: string) => s.replace("38:40:41", "38:40")],
    ["nr", (s: string) => s.replace("77:78:79", "77:78")],
    ["nsa", (s: string) => s.replace("1:3:28:41:78", "1:28:41:78")],
  ] as const) {
    for (const operation of ["lte", "nr", "cell", "both", "later cell", "unlock", "recovery"] as const) {
      it(`does not freeze a short ${part} module table after ${operation}`, async () => {
        let skip = -1;
        const fx = runtimeFixture({ capabilityReply: text => --skip === 0 ? short(text) : text });
        const heal = offlineWatch(fx);
        const { controls } = fx.core;
        const radio = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.lock4g, fx.state.lock5g];
        try {
          // A combined cell and band guard releases both. Start that
          // case on the full factory lists, so a failed release is visible.
          if (operation === "later cell") await controls.unlockAllLocks();
          const prior = radio();
          if (operation === "later cell" || operation === "unlock" || operation === "recovery") {
            await controls.lockBands({ lteBands: [3] });
          }
          skip = 1;
          if (operation === "cell" || operation === "later cell") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
          if (operation === "nr") await controls.lockBands({ nrBands: [78] });
          if (operation === "lte") await controls.lockBands({ lteBands: [3] });
          if (operation === "both") await controls.lockBands({ lteBands: [3], nrBands: [78] });
          if (operation === "unlock") {
            const locked = radio();
            await assert.rejects(controls.unlockAllLocks(), /capability band list|band options/i);
            assert.deepEqual(radio(), locked, "never write a truncated list in place of every band");
          }
          fx.state.serving = "none";
          await heal.run(controls.getPersistedLockState());
          assert.ok(skip <= 0);
          assert.deepEqual(radio(), prior);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const [part, all, original] of [
    ["lte", "1:3:5:7:8:20:28:38:40:41", "1:3:7"],
    ["sa", "1:3:28:41:77:78:79", "41:78"],
    ["nsa", "1:3:28:41:78", "28:78"],
  ] as const) {
    for (const command of ["lte", "nr", "both", "cell"] as const) {
      it(`preserves the module's actual list when all of the shorter ${part} table is selected (${command})`, async () => {
        let once = true;
        const fx = runtimeFixture({ capabilityReply: text => {
          if (!once) return text;
          once = false;
          return text.replace(all, original);
        } });
        const heal = offlineWatch(fx);
        try {
          const radio = () => [fx.state.lteBand, fx.state.nrBand, fx.state.nsaBand, fx.state.lock4g, fx.state.lock5g];
          const initial = radio();
          const { controls } = fx.core;
          const lock = command === "cell" ? await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 }) :
            await controls.lockBands({ ...(command === "nr" ? {} : { lteBands: [3] }), ...(command === "lte" ? {} : { nrBands: [78] }) });
          assert.equal(once, false);
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
          if (command === "nr") assert.deepEqual(lock.lteBands, [1, 3, 7]);
          fx.state.serving = "none";
          await heal.run(lock);
          assert.deepEqual(radio(), initial);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  const nxOffers = "B1;B3;B7;N41S;N41N;N78S;N78N;";
  function nxFixture(selectedBand = "") {
    const tp = tplinkRouter({ form: "ex", omitWanStatus: true, networkType: "3",
      bandSearch: { supportBandList: nxOffers, selectedBand, selectedMode: selectedBand ? "2" : "1" } });
    const create = (dir?: string) => runtimeFixture({ ...(dir ? { dir } : {}), family: "tplink", url: TPLINK_URL, username: "user", password: TPLINK_PASSWORD, fetchImpl: tp.mock.fetchImpl });
    return { bands: tp.state.bandSearch, lte: tp.state.lteCellLock, nr: tp.state.nrCellLock, create };
  }


  for (const form of ["mr", "ex"] as const) for (const nr of [true, false]) {
    it(`restores a 4G-only ${form} prior mask even with explicit NR all (${nr})`, async () => {
      const router = tplinkRouter({ form, omitWanStatus: true, networkType: "3",
        settings: { bandSelectSwitch: "1", bandSelectedMaskL: "5", bandSelectedMaskH: "0" },
        bandSearch: { supportBandList: "B1;B3;B7;", selectedMode: "2", selectedBand: "B1;B3;" } });
      const { settings, bandSearch } = router.state;
      const selection = () => form === "mr" ? [settings["bandSelectSwitch"], settings["bandSelectedMaskL"]] :
        [bandSearch["selectedMode"], bandSearch["selectedBand"]];
      const initial = selection();
      const fx = runtimeFixture({ family: "tplink", username: form === "mr" ? "admin" : "user",
        url: TPLINK_URL, password: TPLINK_PASSWORD, fetchImpl: router.mock.fetchImpl });
      const heal = offlineWatch(fx);
      try {
        const lock = await fx.core.controls.lockBands({ lteBands: [3], ...(nr ? { nrBands: "all" as const } : {}) });
        assert.deepEqual(selection(), form === "mr" ? ["1", "4"] : ["2", "B3;"]);
        await heal.run(lock);
        assert.deepEqual(selection(), initial);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const [target, shortened] of [
    ["lte", "B3;N41S;N41N;N78S;N78N;"], ["nr", "B1;B3;B7;N41S;N78S;N78N;"],
    ["nr", "B1;B3;B7;N41N;N78S;N78N;"], ["nr", "B1;B3;B7;N41N;N78N;"],
    ["nr", "B1;B3;B7;N41S;N78S;"], ["nr", "B1;B3;B7;"], ["lte", "B3;"],
  ] as const) for (const missed of [1, 2]) {
    it(`recovers EX/NX when capability read ${missed} briefly reports only ${shortened}`, async () => {
      const { bands, create } = nxFixture();
      const fx = create();
      const heal = offlineWatch(fx);
      try {
        const lock = await fx.core.controls.lockBands(target === "lte" ? { lteBands: [3] } : { nrBands: [78] });
        assert.equal(bands["selectedMode"], "2");
        let read = 0;
        Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => ++read === missed ? shortened : nxOffers });
        await heal.run(lock);
        assert.ok(read >= missed);
        assert.equal(bands["selectedMode"], "1");
        assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const [wanted, sa, nsa] of [[[41, 78], [41], [78]], [[41], [41], []], [[78], [], [78]]] as const) {
    it(`uses the actual EX/NX standalone band group in the lock summary (${wanted.join(",")})`, async () => {
      const { bands, create } = nxFixture();
      bands["supportBandList"] = "B1;B3;B7;N41S;N77S;N78N;N79N;";
      const fx = create();
      try {
        const lock = await fx.core.controls.lockBands({ nrBands: [...wanted] });
        assert.equal(lock.mode, "band_lock");
        assert.deepEqual(lock.bandReadback?.nrBands, sa);
        assert.deepEqual(lock.bandReadback?.nrNsaBands, nsa);
        assert.deepEqual(lock.nrBands, sa);
        assert.deepEqual(fx.core.controls.getPersistedLockState().nrBands, sa);
      } finally { await fx.cleanup(); }
    });
  }


  for (const missed of [1, 2, 3]) it(`refuses to infer automatic EX/NX from a short support list at step ${missed}`, async () => {
    const { bands, create } = nxFixture("B1;B3;N41S;N41N;");
    let reads = 0;
    Object.defineProperty(bands, "supportBandList", {
      enumerable: true, get: () => ++reads === missed ? "B1;B3;N41S;N41N;" : nxOffers,
    });
    const fx = create();
    const heal = offlineWatch(fx);
    try {
      const command = fx.core.controls.lockBands({ lteBands: [3] });
      if (missed < 3) {
        await assert.rejects(command, CpeControlValidationError);
      } else {
        const lock = await command;
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
        await heal.run(lock);
      }
      assert.equal(bands["selectedBand"], "B1;B3;N41S;N41N;");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const kind of ["lte", "nr", "two cells", "bands then cell"] as const) {
    for (const gap of ["before", "after"] as const) for (const restart of [false, true]) {
      it(`recovers EX/NX when ${gap} ${kind} a shorter table appears once (restart ${restart})`, async () => {
        const { bands, create, lte, nr } = nxFixture();
        const dir = tempDir("fengsui-nx-short-");
        let fx = create(dir);
        let heal = offlineWatch(fx);
        try {
          const lteCell = { rat: "LTE" as const, band: 3, arfcn: 1850, pci: 222 };
          if (kind === "two cells") await fx.core.controls.lockCell(lteCell);
          if (kind === "bands then cell") await fx.core.controls.lockBands({ lteBands: [3] });
          let skip = gap === "after" ? 2 : 1;
          Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => --skip === 0 ? "B3;N78S;N78N;" : nxOffers });
          const lock = await fx.core.controls.lockCell(kind === "lte" ? lteCell : { rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          assert.ok(skip <= 0);
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = create(dir);
            await fx.core.monitor.refreshTelemetry();
            heal = offlineWatch(fx);
            heal.start();
          }
          await heal.run(lock);
          assert.equal(lte["lteCelllockEnable"], "0");
          assert.equal(nr["nrCelllockEnable"], "0");
          assert.equal(bands["selectedMode"], "1");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const prior of ["", "B1;B3;B7;N41S;"]) for (const restart of [false, true]) {
    it(`keeps an unconfirmed NSA-only EX/NX restriction armed (${prior}, restart ${restart})`, async () => {
      const { create, bands } = nxFixture(prior);
      const dir = tempDir("fengsui-nx-nsa-");
      let fx = create(dir);
      let heal = offlineWatch(fx);
      const offered = "B1;B3;B7;N41S;N77S;N78N;N79N;";
      let read = 0;
      Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => ++read === 3 ? "" : offered });
      try {
        const lock = await fx.core.controls.lockBands({ nrBands: [78] });
        assert.equal(bands["selectedBand"], "B1;B3;B7;N78N;");
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
        assert.equal(lock.mode, "band_lock");
        assert.deepEqual(lock.bandReadback?.unconfirmed?.nrNsaBands, [78]);
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = create(dir);
          await fx.core.monitor.refreshTelemetry();
          heal = offlineWatch(fx);
          heal.start();
        }
        await heal.run(lock);
        assert.equal(bands["selectedMode"], prior ? "2" : "1");
        assert.equal(bands["selectedBand"], prior);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const [supportBandList, selected, expectation] of [
    ["B1;B3;B7;N41S;N78N;", [41, 78], "unlocked"],
    ["B1;B3;B7;N41S;N78N;", [78], "band_lock"],
    ["B1;B3;B7;N41S;N78N;", [41], "band_lock"],
    ["B1;B3;B7;N41N;N78N;", [78], "band_lock"],
    ["B1;B3;B7;N41S;N78S;", [41, 78], "unlocked"],
  ] as const) {
    it(`derives EX/NX restrictions from confirmed groups (${supportBandList}, ${selected.join(",")})`, async () => {
      const { bands, create } = nxFixture();
      bands["supportBandList"] = supportBandList;
      const fx = create();
      try {
        const lock = await fx.core.controls.lockBands({ nrBands: [...selected] });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        assert.equal(bands["selectedMode"], expectation === "unlocked" ? "1" : "2");
        assert.equal(lock.mode, expectation);
        assert.deepEqual(lock.nrBands, Array.isArray(lock.bandReadback?.nrBands) ? lock.bandReadback.nrBands : []);
      } finally { await fx.cleanup(); }
    });
  }

  for (const stage of ["lte", "nr", "both", "separate", "combined", "first"] as const) {
    for (const restart of [false, true]) for (const literal of [false, true]) {
      it(`respects a later full EX/NX selection (${stage}, restart ${restart}, literal ${literal})`, async () => {
        const original = "B1;B3;N41S;";
        const { bands, create } = nxFixture(original);
        const dir = tempDir("fengsui-nx-all-");
        bands["supportBandList"] = "B1;B3;B7;N41S;N77S;N78N;N79N;";
        let fx = create(dir);
        let heal = offlineWatch(fx);
        try {
          const { controls } = fx.core;
          const allLte = { lteBands: literal ? "all" as const : [7, 3, 1] };
          const allNr = { nrBands: literal ? "all" as const : [79, 78, 77, 41] };
          if (stage !== "first") await controls.lockBands({ lteBands: [3], nrBands: [78] });
          if (stage === "separate") await controls.lockBands(allNr);
          const lock = await controls.lockBands(stage === "lte" || stage === "separate" ? allLte :
            stage === "nr" ? allNr : stage === "both" ? { ...allLte, ...allNr } : { ...allLte, nrBands: [78] });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = create(dir);
            await fx.core.monitor.refreshTelemetry();
            heal = offlineWatch(fx);
            heal.start();
          }
          await heal.run(lock);
          const expected = stage === "first" ? original : stage === "both" || stage === "separate" ? ""
            : stage === "nr" ? "B1;B3;N41S;N77S;N78N;N79N;" : "B1;B3;B7;N41S;";
          assert.equal(bands["selectedBand"], expected);
          assert.equal(bands["selectedMode"], expected ? "2" : "1");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const release of ["lte", "nr", "both", "separate"] as const) for (const literal of [false, true]) {
    it(`respects a later full module selection (${release}, literal ${literal})`, async () => {
      const fx = runtimeFixture({ capabilityReply: text => text.replace("1:3:28:41:77:78:79", "1:3:28:41:78") });
      const heal = offlineWatch(fx);
      try {
        const { controls } = fx.core;
        const prior = { ...fx.state };
        const lte = [1, 3, 5, 7, 8, 20, 28, 38, 40, 41];
        const nr = [1, 3, 28, 41, 78];
        const allLte = { lteBands: literal ? "all" as const : lte };
        const allNr = { nrBands: literal ? "all" as const : nr };
        await controls.lockBands({ lteBands: [3], nrBands: [78] });
        if (release === "separate") await controls.lockBands(allLte);
        const lock = await controls.lockBands(release === "lte" ? allLte : release === "both" ? { ...allLte, ...allNr } : allNr);
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        fx.state.serving = "none";
        await heal.run(lock);
        assert.equal(fx.state.lteBand, release === "nr" ? prior.lteBand : lte.join(":"));
        assert.equal(fx.state.nrBand, release === "lte" ? prior.nrBand : nr.join(":"));
        assert.equal(fx.state.nsaBand, release === "lte" ? prior.nsaBand : nr.join(":"));
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const release of ["lte", "nr", "both"] as const) {
    for (const router of ["module", "ex"] as const) for (const literal of [false, true]) {
      it(`keeps the later complete list released after a missing reading (${router}, ${release}, literal ${literal})`, async () => {
        const { bands, create } = nxFixture("B1;B3;N41S;");
        let skip = -1;
        Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => --skip === 0 ? "" : nxOffers });
        const fx = router === "ex" ? create() : runtimeFixture({
          capabilityReply: text => text.replace("1:3:28:41:77:78:79", "1:3:28:41:78"),
          refuseCommand: cmd => cmd === 'AT+QNWPREFCFG="lte_band"' && --skip === 0,
        });
        const heal = offlineWatch(fx);
        try {
          const { controls } = fx.core;
          const prior = { ...fx.state };
          const lte = router === "ex" ? [1, 3, 7] : [1, 3, 5, 7, 8, 20, 28, 38, 40, 41];
          const nr = router === "ex" ? [41, 78] : [1, 3, 28, 41, 78];
          await controls.lockBands({ lteBands: [3], nrBands: [78] });
          skip = router === "ex" ? 3 : 2;
          const lock = await controls.lockBands({
            ...(release !== "nr" ? { lteBands: literal ? "all" as const : lte } : {}),
            ...(release !== "lte" ? { nrBands: literal ? "all" as const : nr } : {}),
          });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
          fx.state.serving = "none";
          await heal.run(lock);
          if (router === "ex") {
            assert.equal(bands["selectedBand"], release === "both" ? "" :
              release === "nr" ? "B1;B3;N41S;N78S;N41N;N78N;" : "B1;B3;B7;N41S;");
          } else {
            assert.equal(fx.state.lteBand, release === "nr" ? prior.lteBand : lte.join(":"));
            assert.equal(fx.state.nrBand, release === "lte" ? prior.nrBand : nr.join(":"));
            assert.equal(fx.state.nsaBand, release === "lte" ? prior.nsaBand : nr.join(":"));
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const rat of ["LTE", "NR"] as const) for (const gap of [1, 2]) {
    it(`keeps the explicit EX selection when all of the shorter table is selected (${rat}, ${gap})`, async () => {
      const prior = "B3;N78S;N78N;";
      const { bands, create, lte, nr } = nxFixture(prior);
      let left = gap;
      Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => --left === 0 ? prior : nxOffers });
      const fx = create();
      const heal = offlineWatch(fx);
      try {
        const lock = await fx.core.controls.lockCell(rat === "LTE"
          ? { rat, band: 3, arfcn: 1850, pci: 222 } : { rat, band: 78, arfcn: 650000, pci: 142 });
        assert.ok(left <= 0);
        await heal.run(lock);
        assert.equal(lte["lteCelllockEnable"], "0");
        assert.equal(nr["nrCelllockEnable"], "0");
        assert.equal(bands["selectedBand"], prior);
        assert.equal(bands["selectedMode"], "2");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const release of ["lte", "nr", "both"] as const) {
    for (const router of ["module", "ex"] as const) for (const literal of [false, true]) {
      it(`keeps the first complete list released after a missing reading (${router}, ${release}, literal ${literal})`, async () => {
        const { bands, create } = nxFixture("B1;B3;N41S;");
        let skip = -1;
        Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => --skip === 0 ? "" : nxOffers });
        const fx = router === "ex" ? create() : runtimeFixture({
          capabilityReply: text => text.replace("1:3:28:41:77:78:79", "1:3:28:41:78"),
          refuseCommand: cmd => cmd === 'AT+QNWPREFCFG="lte_band"' && --skip === 0,
        });
        const heal = offlineWatch(fx);
        try {
          const { controls } = fx.core;
          const prior = { ...fx.state };
          const lte = router === "ex" ? [1, 3, 7] : [1, 3, 5, 7, 8, 20, 28, 38, 40, 41];
          const nr = router === "ex" ? [41, 78] : [1, 3, 28, 41, 78];
          skip = router === "ex" ? 3 : 2;
          const lock = await controls.lockBands({
            ...(release !== "nr" ? { lteBands: literal ? "all" as const : lte } : {}),
            ...(release !== "lte" ? { nrBands: literal ? "all" as const : nr } : {}),
          });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
          fx.state.serving = "none";
          await heal.run(lock);
          if (router === "ex") {
            assert.equal(bands["selectedBand"], release === "both" ? "" :
              release === "nr" ? "B1;B3;N41S;N78S;N41N;N78N;" : "B1;B3;B7;N41S;");
          } else {
            assert.equal(fx.state.lteBand, release === "nr" ? prior.lteBand : lte.join(":"));
            assert.equal(fx.state.nrBand, release === "lte" ? prior.nrBand : nr.join(":"));
            assert.equal(fx.state.nsaBand, release === "lte" ? prior.nsaBand : nr.join(":"));
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["S", "N", "both"] as const) for (const gap of [false, true]) {
    for (const group of [[78], [41], [41, 78]] as const) {
      it(`watches an EX selection with only the ${side} options (${group.join("+")}, missing ${gap})`, async () => {
        const { bands, create } = nxFixture();
        const options = side === "both" ? nxOffers : `B1;B3;B7;N41${side};N78${side};`;
        let left = gap ? 3 : -1;
        Object.defineProperty(bands, "supportBandList", { enumerable: true, get: () => --left === 0 ? "" : options });
        const fx = create();
        const heal = offlineWatch(fx);
        try {
          const lock = await fx.core.controls.lockBands({ nrBands: [...group] });
          if (group.length === 1) assert.equal(bands["selectedMode"], "2");
          await heal.run(lock);
          assert.equal(bands["selectedMode"], "1");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const target of ["LTE", "NR"] as const) it(`keeps a TP-Link ${target} lock under watch through missing band capabilities`, async () => {
    const { bands, create } = nxFixture();
    const fx = create();
    const heal = offlineWatch(fx);
    try {
      const lock = await fx.core.controls.lockBands(target === "LTE" ? { lteBands: [3] } : { nrBands: [78] });
      assert.equal(bands["selectedMode"], "2");
      bands["supportBandList"] = "";
      await heal.run(lock, [120, 150, 180]);
      assert.equal(bands["selectedMode"], "2");
      bands["supportBandList"] = nxOffers;
      await heal.run(lock, [240, 300, 360, 420]);
      assert.equal(bands["selectedMode"], "1");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const restart of [false, true]) {
    for (const initial of ["B1;B3;N41S;", "B1;B3;N41N;", "B1;B3;", "N41S;N41N;", "N41S;", "B1;B3;N41S;N78S;N41N;"]) {
      for (const side of ["both", "nr", "lte"] as const) {
        it(`puts back the exact EX/NX band groups (${initial}, ${side}, restart ${restart})`, async () => {
          const { bands, create } = nxFixture(initial);
          const dir = tempDir("fengsui-nx-groups-");
          let fx = create(dir);
          let heal = offlineWatch(fx);
          try {
            const lock = await fx.core.controls.lockBands(side === "both" ? { lteBands: [3], nrBands: [78] }
              : side === "nr" ? { nrBands: [78] } : { lteBands: [3] });
            assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
            assert.notEqual(bands["selectedBand"], initial);
            if (restart) {
              await heal.stop();
              await fx.cleanup(true);
              fx = create(dir);
              await fx.core.monitor.refreshTelemetry();
              heal = offlineWatch(fx);
              heal.start();
            }
            await heal.run(lock);
            assert.deepEqual([bands["selectedMode"], bands["selectedBand"]], ["2", initial]);
          } finally { await heal.stop(); await fx.cleanup(); }
        });
      }
    }
    for (const next of ["B1;B3;B7;N78S;", "B1;B3;B7;N78N;", "B1;B3;B7;", "N78S;N78N;"]) {
      it(`preserves a manual EX/NX group edit (${next}, restart ${restart})`, async () => {
        const { bands, create } = nxFixture();
        const dir = tempDir("fengsui-nx-edit-");
        let fx = create(dir);
        let heal = offlineWatch(fx);
        try {
          const lock = await fx.core.controls.lockBands({ nrBands: [78] });
          assert.equal(bands["selectedBand"], "B1;B3;B7;N78S;N78N;");
          bands["selectedBand"] = next;
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = create(dir);
            await fx.core.monitor.refreshTelemetry();
            heal = offlineWatch(fx);
            heal.start();
          }
          await heal.run(lock);
          assert.deepEqual([bands["selectedMode"], bands["selectedBand"]], ["2", next]);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const prior of ["B1;N41S;", "B1;N78N;", "B1;"]) it(`limits an asymmetric EX/NX request to the offered 5G groups (${prior})`, async () => {
    const { bands, create } = nxFixture(prior);
    bands["supportBandList"] = "B1;B3;N41S;N78N;N79N;";
    const fx = create();
    const heal = offlineWatch(fx);
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [79] });
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
      assert.equal(bands["selectedBand"], "B3;N79N;");
      await heal.run(lock);
      assert.equal(bands["selectedBand"], prior);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const operation of ["lte", "nr", "nr cell", "nr cell shared", "lte cell"] as const) {
    for (const stage of ["write", "recovery"] as const) for (const gap of ["nsa", "all"] as const) {
      it(`keeps a zWRT watch when the ${gap} defaults disappear at ${stage} (${operation})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
        const incomplete = { lte: gap === "all" ? "" : everyBand.lte, nr: gap === "all" ? "" : everyBand.nr, nsa: "" };
        const opts = { everyBand, bandDefaults: everyBand };
        const z = zwrtRouter(opts);
        if (operation !== "nr cell shared") z.netinfo["nr5g_nsa_band_lock"] = everyBand.nsa;
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        const controls = fx.core.controls;
        try {
          await controls.unlockAllLocks();
          if (stage === "write") opts.bandDefaults = incomplete;
          if (operation === "lte") await controls.lockBands({ lteBands: [3] });
          else if (operation === "nr") await controls.lockBands({ nrBands: [78] });
          else if (operation === "lte cell") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
          else await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          const lock = controls.getPersistedLockState();
          opts.bandDefaults = stage === "recovery" ? incomplete : everyBand;
          await heal.downAfter(lock, 3);
          if (stage === "recovery" && operation.startsWith("nr cell") && (gap === "all" || operation === "nr cell")) {
            assert.equal(z.netinfo["lock_nr_cell"], "142,650000,78", "never reset an unknown independent selection");
          }
          opts.bandDefaults = everyBand;
          await heal.downAfter(lock, 5);
          assert.equal(z.netinfo["lte_band"], everyBand.lte);
          assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
          if (operation !== "nr cell shared") assert.equal(z.netinfo["nr5g_nsa_band_lock"], everyBand.nsa);
          assert.equal(z.netinfo["lock_nr_cell"], "0,0,0");
          assert.ok(!z.netinfo["lock_lte_cell"] || z.netinfo["lock_lte_cell"] === "0,0");
          assert.ok(heal.rolledBack());
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const operation of ["full", "partial", "partial gap", "partial NSA", "cell", "both cells", "cell and NSA", "unknown", "changed"] as const) {
    for (const restart of [false, true]) it(`honours zWRT defaults during a recovery (${operation}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: everyBand, fail: "" };
      const z = zwrtRouter(opts);
      const dir = tempDir("fengsui-zwrt-full-");
      let dropAfter = "";
      const fetchImpl: typeof fetch = async (input, init) => {
        if (dropAfter && z.calls.at(-1)?.method === dropAfter) {
          opts.fail = "zte_nwinfo_api.nwinfo_get_netinfo";
          dropAfter = "";
        }
        try { return await z.mock.fetchImpl(input, init); }
        finally { if (z.calls.at(-1)?.method === "web_logout") opts.fail = ""; }
      };
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      let heal = net();
      const controls = fx.core.controls;
      try {
        if (operation.startsWith("partial")) {
          // Set apart from the SA list, though the lock makes the two read the same for a while
          if (operation === "partial NSA") z.netinfo["nr5g_nsa_band_lock"] = "78";
          z.netinfo["lte_band"] = "1,3";
          z.netinfo["nr5g_sa_band_lock"] = "41";
          await controls.lockBands({ lteBands: [3], nrBands: [78] });
          dropAfter = "nwinfo_set_nrbandlock";
          await controls.lockBands({ nrBands: "all" });
        } else if (operation === "full" || operation === "unknown") {
          z.netinfo["lte_band"] = "3";
          z.netinfo["nr5g_sa_band_lock"] = everyBand.nr;
          await controls.lockBands({ lteBands: [1, 3, 7] });
          dropAfter = "nwinfo_reset_band_cell_setting";
          await controls.unlockAllLocks();
          if (operation === "unknown") opts.bandDefaults = { lte: "", nr: "", nsa: "" };
        } else {
          if (operation === "cell and NSA" || operation === "changed") z.netinfo["nr5g_nsa_band_lock"] = everyBand.nsa;
          await controls.unlockAllLocks();
          if (operation === "both cells") await controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
          await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
          if (operation === "changed") z.netinfo["nr5g_nsa_band_lock"] = "41";
        }
        assert.equal(dropAfter, "");
        const lock = controls.getPersistedLockState();
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
          heal = net();
          heal.start();
        }
        if (operation === "partial gap") opts.bandDefaults = { lte: "", nr: "", nsa: "" };
        await heal.downAfter(lock, 3);
        if (operation === "partial gap") {
          assert.equal(z.netinfo["lte_band"], "3");
          assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
          opts.bandDefaults = everyBand;
          await heal.downAfter(lock, 5);
        }
        assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
        assert.equal(z.netinfo["lte_band"], operation.startsWith("partial") ? "1,3" : everyBand.lte);
        if (operation === "partial NSA") assert.equal(z.netinfo["nr5g_nsa_band_lock"], "78");
        if (operation === "changed") {
          assert.equal(z.netinfo["nr5g_nsa_band_lock"], "41");
          assert.equal(z.netinfo["lock_nr_cell"], "142,650000,78");
        } else {
          assert.equal(z.netinfo["lock_nr_cell"], "0,0,0");
          assert.ok(!z.netinfo["lock_lte_cell"] || z.netinfo["lock_lte_cell"] === "0,0");
        }
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("does not clear a new zWRT band selection during a cell rollback", async () => {
    for (const setting of ["lte_band_lock", "nr5g_sa_band_lock", "nr5g_nsa_band_lock"]) {
      const zwrt = zwrtRouter();
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        const locked = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
        zwrt.state.wwan["connect_status"] = "disconnected";
        const bands = setting === "lte_band_lock" ? "1,3" : "41";
        zwrt.netinfo[setting] = bands;
        assert.deepEqual(await fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "cell", () => true, true),
          { applied: false, skipped: "lock_changed" }, setting);
        assert.equal(zwrt.netinfo[setting], bands);
        assert.equal(zwrt.netinfo["lock_nr_cell"], "142,650000,78");
      } finally { await fx.cleanup(); }
    }
  });

  it("leaves a replacement zWRT NR band on the same channel and PCI alone", async () => {
    const zwrt = zwrtRouter();
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    try {
      const locked = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 630000, pci: 31 });
      zwrt.state.wwan["connect_status"] = "disconnected";
      zwrt.netinfo["lock_nr_cell"] = "31,630000,77";
      assert.deepEqual(await fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "cell", () => true, true),
        { applied: false, skipped: "lock_changed" });
      assert.equal(zwrt.netinfo["lock_nr_cell"], "31,630000,77");
    } finally { await fx.cleanup(); }
  });

  for (const baseline of ["saved", "missing"] as const) {
    it(`preserves an existing zWRT NSA restriction when the LTE and SA baseline is ${baseline}`, async () => {
      const bandDefaults = { lte: "", nr: "", nsa: "" };
      const zwrt = zwrtRouter({ bandDefaults });
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        zwrt.netinfo["nr5g_nsa_band_lock"] = "41";
        let saved: SavedBandSetting | undefined;
        fx.core.controls.onExperimentalLock = change => { saved = change.saved ?? undefined; };
        const locked = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        assert.deepEqual(saved, { lteMask: "all", nrMask: "all" });
        zwrt.state.wwan["connect_status"] = "disconnected";
        // An unknown default can neither authorize a reset nor prove a
        // restriction. The next complete table confirms the conflict.
        assert.deepEqual(await fx.core.controls.rollBackLocks(locked.updatedAtIso, baseline === "saved" ? saved : undefined, "band", () => true, true),
          { applied: false, skipped: "check_expired" });
        assert.ok(!zwrt.calls.some(call => call.method === "nwinfo_reset_band_cell_setting"));
        bandDefaults.nsa = "41,78";
        await assert.rejects(fx.core.controls.rollBackLocks(locked.updatedAtIso, baseline === "saved" ? saved : undefined, "band", () => true, true), /NSA/);
        assert.ok(!zwrt.calls.some(call => call.method === "nwinfo_reset_band_cell_setting"));
        assert.deepEqual([zwrt.netinfo["lte_band"], zwrt.netinfo["nr5g_sa_band_lock"], zwrt.netinfo["nr5g_nsa_band_lock"]], ["3", "78", "41"]);
      } finally { await fx.cleanup(); }
    });
  }

  it("protects the separate NSA setting when a zWRT band restore would reset every lock", async () => {
    const zwrt = zwrtRouter();
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    try {
      const locked = await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] });
      zwrt.state.wwan["connect_status"] = "disconnected";
      zwrt.netinfo["nr5g_nsa_band_lock"] = "41";
      assert.deepEqual(await fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "band", () => true, true),
        { applied: false, skipped: "lock_changed" });
      assert.equal(zwrt.netinfo["nr5g_sa_band_lock"], "78");
    } finally { await fx.cleanup(); }
  });

  it("keeps a separate cell lock when zWRT band recovery would clear every lock", async () => {
    for (const restore of [undefined, { lteMask: "5", nrMask: "all" as const }]) {
      const zwrt = zwrtRouter();
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        const locked = await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] });
        zwrt.state.wwan["connect_status"] = "disconnected";
        zwrt.netinfo["lock_nr_cell"] = "31,630000,78";
        assert.deepEqual(await fx.core.controls.rollBackLocks(locked.updatedAtIso, restore, "band", () => true, true),
          { applied: false, skipped: "lock_changed" });
        assert.equal(zwrt.netinfo["lock_nr_cell"], "31,630000,78");
      } finally { await fx.cleanup(); }
    }
  });

  for (const defaults of [true, false]) for (const prior of [true, false]) {
    it(`honours a manual shared zWRT release (prior ${prior}, defaults ${defaults})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const z = zwrtRouter({ everyBand, ...(defaults ? { bandDefaults: everyBand } : {}) });
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        if (prior) await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
        assert.equal(z.calls.filter(c => c.method === "nwinfo_reset_band_cell_setting").length, 1);
        assert.equal(z.netinfo["lte_band"], everyBand.lte);
        assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, defaults ? "match" : "unknown");
      } finally { await fx.cleanup(); }
    });
  }

  for (const group of ["lte", "nr", "both"] as const) for (const earlier of [true, false]) {
    it(`keeps a full explicit zWRT release (${group}, earlier lock ${earlier})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        if (earlier) await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        const lock = await fx.core.controls.lockBands({
          ...(group === "nr" ? {} : { lteBands: [1, 3, 7] }), ...(group === "lte" ? {} : { nrBands: [41, 78] }),
        });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo["lte_band"], group === "nr" ? "1,3" : everyBand.lte);
        assert.equal(z.netinfo["nr5g_sa_band_lock"], group === "lte" ? "41" : everyBand.nr);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const group of ["lte", "nr", "nsa"] as const) for (const both of [true, false]) {
    it(`does not reset zWRT cells over a shortened ${group} list (both ${both})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: everyBand };
      const z = zwrtRouter(opts);
      const field = group === "lte" ? "lte_band" : group === "nr" ? "nr5g_sa_band_lock" : "nr5g_nsa_band_lock";
      const chosen = group === "lte" ? "1,3" : "41";
      z.netinfo[field] = chosen;
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        if (both) await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
        const lock = await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
        opts.bandDefaults = { ...everyBand, [group]: chosen };
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo[field], chosen);
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        assert.equal(heal.rolledBack(), "");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const side of ["lte", "nr", "both"] as const) for (const limited of [false, true]) {
    it(`rechecks a zWRT restriction that filled a short initial table (${side}, prior ${limited})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: "3", nr: "78" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = limited ? "1,3" : "";
      z.netinfo["nr5g_sa_band_lock"] = limited ? "41" : "";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands({ ...(side === "nr" ? {} : { lteBands: [3] }), ...(side === "lte" ? {} : { nrBands: [78] }) });
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 3);
        const lte = z.netinfo["lte_band"], nr = z.netinfo["nr5g_sa_band_lock"];
        assert.ok(limited ? lte === "1,3" : !lte || lte === everyBand.lte);
        assert.ok(limited ? nr === "41" : !nr || nr === everyBand.nr);
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("settles both zWRT lists when a later session confirms the expanded reset", async () => {
    const everyBand = { lte: "1,3,7", nr: "41,78" };
    const opts = { everyBand, bandDefaults: { lte: "", nr: "" } };
    const z = zwrtRouter(opts);
    z.netinfo["lte_band"] = "1,3";
    z.netinfo["nr5g_sa_band_lock"] = "41";
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
    try {
      await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      const lock = await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
      opts.bandDefaults = everyBand;
      await heal.downAfter(lock, 3);
      assert.equal(z.netinfo["lte_band"], everyBand.lte);
      assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
      assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const first of ["lte", "nr", "both"] as const) for (const gap of ["empty", "short", "after"] as const) {
    for (const restart of [true, false]) it(`honours expanded zWRT bands after a later confirmation (${first}, ${gap}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: gap === "empty" ? { lte: "", nr: "" } : gap === "short" ? { lte: "1,3", nr: "41" } : everyBand, fail: "" };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const dir = tempDir("fengsui-zwrt-later-");
      let dropAfter = gap !== "after" ? "" : first === "lte" ? "nwinfo_set_lte_ext_band" : "nwinfo_set_nrbandlock";
      const fetchImpl: typeof fetch = async (input, init) => {
        if (dropAfter && z.calls.at(-1)?.method === dropAfter) {
          opts.fail = "zte_nwinfo_api.nwinfo_get_netinfo";
          dropAfter = "";
        }
        try { return await z.mock.fetchImpl(input, init); }
        finally { if (z.calls.at(-1)?.method === "web_logout") opts.fail = ""; }
      };
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      let heal = net();
      try {
        await fx.core.controls.lockBands({ ...(first === "nr" ? {} : { lteBands: [1, 3, 7] }), ...(first === "lte" ? {} : { nrBands: [41, 78] }) });
        assert.equal(dropAfter, "");
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
          heal = net();
          heal.start();
        }
        opts.bandDefaults = everyBand;
        if (first !== "both") await fx.core.controls.lockBands(first === "lte" ? { nrBands: [41, 78] } : { lteBands: [1, 3, 7] });
        await heal.downAfter(fx.core.controls.getPersistedLockState(), 3);
        assert.equal(z.netinfo["lte_band"], everyBand.lte);
        assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
        assert.equal(fx.core.controls.getPersistedLockState().mode, "unlocked");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const old of ["41", "41,78"]) for (const side of ["lte", "nr"]) {
    it(`does not narrow or reset zWRT bands from a short manual release table (${side}, ${old})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: { lte: everyBand.lte, nr: side === "nr" ? "78" : old } });
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = old;
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        await assert.rejects(fx.core.controls.lockBands(side === "nr" ? { nrBands: "all" } : { lteBands: "all" }), /band/i);
        assert.equal(z.netinfo["lte_band"], "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], old);
        assert.ok(!z.calls.some(c => /nwinfo_(set_|reset_)/.test(c.method)));
      } finally { await fx.cleanup(); }
    });
  }

  for (const operation of ["release", "lte", "nr", "both", "cell"] as const) {
    it(`reports no zWRT restriction after a confirmed full selection (${operation})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
      z.netinfo["lte_band"] = operation === "release" ? "" : everyBand.lte;
      z.netinfo["nr5g_sa_band_lock"] = operation === "release" ? "41" : everyBand.nr;
      z.netinfo["nr5g_nsa_band_lock"] = everyBand.nsa;
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        if (operation === "release") {
          // Confirm the untouched, expanded NSA group independently.
          await fx.core.controls.lockBands({ nrBands: [41] });
          await fx.core.controls.lockBands({ nrBands: "all" });
        }
        else {
          const lock = operation === "cell" ? await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 }) :
            await fx.core.controls.lockBands({ ...(operation === "nr" ? {} : { lteBands: [3] }), ...(operation === "lte" ? {} : { nrBands: [78] }) });
          await heal.downAfter(lock, 3);
        }
        assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
        assert.equal(z.netinfo["nr5g_nsa_band_lock"], everyBand.nsa);
        const state = fx.core.controls.getPersistedLockState();
        assert.equal(state.mode, "unlocked");
        assert.deepEqual(state.nrBands, []);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const full of ["lte", "nr"]) for (const gap of ["empty", "short"]) {
    it(`does not split a first zWRT combination when one list is complete (${full}, ${gap})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: gap === "empty" ? { lte: "", nr: "" } : { lte: "3", nr: "78" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands({ lteBands: full === "lte" ? [1, 3, 7] : [3], nrBands: full === "nr" ? [41, 78] : [78] });
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo["lte_band"], "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const first of ["lte", "nr", "both"] as const) for (const gap of ["empty", "short"]) {
    for (const second of ["open", "restricted"] as const) for (const repeat of [false, true]) {
      it(`keeps a zWRT release across consecutive short tables (${first}, ${gap}, ${second}, repeat ${repeat})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const short = { lte: "1,3", nr: "41" };
        const opts = { everyBand, bandDefaults: gap === "empty" ? { lte: "", nr: "" } : short };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = short.lte;
        z.netinfo["nr5g_sa_band_lock"] = short.nr;
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        try {
          const controls = fx.core.controls;
          await controls.lockBands({ ...(first === "nr" ? {} : { lteBands: [1, 3, 7] }), ...(first === "lte" ? {} : { nrBands: [41, 78] }) });
          opts.bandDefaults = short;
          const open = second === "open";
          const other = first === "nr" ? { lteBands: open ? [1, 3, 7] : [3] } : { nrBands: open ? [41, 78] : [78] };
          await controls.lockBands(other);
          if (repeat) await controls.lockBands(other);
          opts.bandDefaults = everyBand;
          const n = z.calls.length;
          await heal.downAfter(controls.getPersistedLockState(), 3);
          assert.equal(z.netinfo["lte_band"], first === "nr" && !open ? short.lte : everyBand.lte);
          assert.equal(z.netinfo["nr5g_sa_band_lock"], first === "lte" && !open ? short.nr : everyBand.nr);
          const changed = z.calls.slice(n).filter(c => /^nwinfo_(set_|reset_)/.test(c.method)).map(c => c.method);
          assert.deepEqual(changed, open ? [] : [first === "nr" ? "nwinfo_set_lte_ext_band" : "nwinfo_set_nrbandlock"]);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr", "both"] as const) for (const next of ["short", "peer", "repeat", "longer"] as const) {
    it(`requires zWRT defaults to cover previously observed selections (${side}, ${next})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: "3", nr: "78" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const controls = fx.core.controls;
        const request = { ...(side === "nr" ? {} : { lteBands: [3] }), ...(side === "lte" ? {} : { nrBands: [78] }) };
        await controls.lockBands(request);
        if (next === "peer") await controls.lockBands(side === "lte" ? { nrBands: [78] } : { lteBands: [3] });
        if (next === "repeat") await controls.lockBands(request);
        if (next !== "short") opts.bandDefaults = everyBand;
        const lock = controls.getPersistedLockState();
        await heal.downAfter(lock, 3);
        if (next === "short") {
          opts.bandDefaults = everyBand;
          await heal.downAfter(lock, 5);
        }
        assert.equal(z.netinfo["lte_band"], "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const side of ["lte", "nr", "both"] as const) for (const nsa of [true, false]) {
    it(`protects auto to explicit zWRT changes with a limited peer (${side}, NSA ${nsa})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: side === "nr" ? everyBand.lte : "3", nr: side === "lte" ? everyBand.nr : "78", nsa: everyBand.nsa } };
      const z = zwrtRouter(opts);
      const oldLte = !nsa && side === "nr" ? "1,3" : "";
      const oldNr = !nsa && side === "lte" ? "41" : "";
      z.netinfo["lte_band"] = oldLte;
      z.netinfo["nr5g_sa_band_lock"] = oldNr;
      if (nsa) z.netinfo["nr5g_nsa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands({ ...(side === "nr" ? {} : { lteBands: [3] }), ...(side === "lte" ? {} : { nrBands: [78] }) });
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 3);
        assert.ok(oldLte ? z.netinfo["lte_band"] === oldLte : !z.netinfo["lte_band"] || z.netinfo["lte_band"] === everyBand.lte);
        assert.ok(oldNr ? z.netinfo["nr5g_sa_band_lock"] === oldNr : !z.netinfo["nr5g_sa_band_lock"] || z.netinfo["nr5g_sa_band_lock"] === everyBand.nr);
        if (nsa) assert.equal(z.netinfo["nr5g_nsa_band_lock"], "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const first of ["lte", "nr"]) for (const rat of ["LTE", "NR"] as const) {
    it(`keeps a zWRT release across a short cell preflight (${first}, ${rat})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: "1,3", nr: "41" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        await fx.core.controls.lockBands(first === "lte" ? { lteBands: [1, 3, 7] } : { nrBands: [41, 78] });
        const lock = await fx.core.controls.lockCell(rat === "LTE" ? { rat, band: 3, arfcn: 1850, pci: 222 } : { rat, band: 78, arfcn: 650000, pci: 142 });
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo["lte_band"], first === "lte" ? everyBand.lte : "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], first === "nr" ? everyBand.nr : "41");
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        if (rat === "LTE") assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const side of ["lte", "nr", "nsa"] as const) {
    it(`keeps an unproven zWRT setting visible on a manual NR release (${side})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const bandDefaults = { ...everyBand, [side]: side === "lte" ? "3" : "41" };
      const z = zwrtRouter({ everyBand, bandDefaults });
      z.netinfo["lte_band"] = side === "lte" ? "3" : "";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      if (side === "nsa") z.netinfo["nr5g_nsa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        const state = await fx.core.controls.lockBands({ nrBands: "all" });
        const key = side === "lte" ? "lteBands" : side === "nr" ? "nrBands" : "nrNsaBands";
        assert.deepEqual(state.bandReadback?.[key], side === "lte" ? [3] : [41]);
        assert.equal(state.bandReadback?.unconfirmed?.[key], "all");
        assert.notEqual(state.mode, "unlocked");
      } finally { await fx.cleanup(); }
    });
  }

  for (const start of ["unset", "open", "locked", "apart"] as const) for (const resetOpensNsa of [true, false]) for (const restart of [false, true]) {
    it(`puts both zWRT 5G lists back when the WAN stays down (${start}, reset opens NSA ${resetOpensNsa}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: everyBand, resetOpensNsa });
      const [sa, nsa] = { unset: ["", ""], open: [everyBand.nr, everyBand.nsa], locked: ["41", "41"], apart: ["41", "41,78"] }[start] as [string, string];
      Object.assign(z.netinfo, { lte_band: start === "unset" ? "" : everyBand.lte, nr5g_sa_band_lock: sa, nr5g_nsa_band_lock: nsa });
      const dir = tempDir("fengsui-zwrt-nsa-");
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      let heal = net();
      try {
        const lock = await fx.core.controls.lockBands({ nrBands: [78] });
        assert.deepEqual([z.netinfo["nr5g_sa_band_lock"], z.netinfo["nr5g_nsa_band_lock"]], ["78", start === "apart" ? nsa : "78"]);
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
          heal = net();
          heal.start();
        }
        await heal.downAfter(lock, 3);
        // Where nothing was locked before, the unlock writes every band by name
        assert.deepEqual([z.netinfo["nr5g_sa_band_lock"], z.netinfo["nr5g_nsa_band_lock"]], start === "unset" ? [everyBand.nr, everyBand.nsa] : [sa, nsa]);
        assert.ok(heal.rolledBack());
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("says a zWRT rollback is not done while the NSA list keeps the locked bands", async () => {
    const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
    let writes = 0;
    const z = zwrtRouter({ everyBand, bandDefaults: everyBand, intercept: (call) => (call.args["nr5g_type"] === "1" && (writes += 1) > 1 ? { payload: { result: 0 } } : undefined) });
    Object.assign(z.netinfo, { lte_band: everyBand.lte, nr5g_sa_band_lock: "41", nr5g_nsa_band_lock: "41" });
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
    try {
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      await heal.downAfter(lock, 3);
      assert.deepEqual([z.netinfo["nr5g_sa_band_lock"], z.netinfo["nr5g_nsa_band_lock"], writes], ["41", "78", 2]);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const how of ["late", "swapped"] as const) {
    it(`keeps watching a zWRT lock whose NSA half did not go as asked (${how})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      let writes = 0;
      const z: ReturnType<typeof zwrtRouter> = zwrtRouter({ everyBand, bandDefaults: everyBand, resetOpensNsa: true, intercept: (call) => {
        if (call.args["nr5g_type"] !== "1" || (writes += 1) > 1) return undefined;
        if (how === "swapped") z.netinfo["nr5g_sa_band_lock"] = "41";
        return { payload: { result: 0 } };
      } });
      Object.assign(z.netinfo, { lte_band: everyBand.lte, nr5g_sa_band_lock: everyBand.nr, nr5g_nsa_band_lock: everyBand.nsa });
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands({ nrBands: [78] });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, how === "late" ? "match" : "mismatch");
        // Shown only now: not a change of the owner's
        if (how === "late") z.netinfo["nr5g_nsa_band_lock"] = "78";
        await heal.downAfter(lock, 3);
        assert.deepEqual([z.netinfo["nr5g_sa_band_lock"], z.netinfo["nr5g_nsa_band_lock"]], [everyBand.nr, everyBand.nsa]);
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("reports an NSA restriction left by the first zWRT unlock", async () => {
    const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
    const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
    z.netinfo["lte_band"] = "1,3";
    z.netinfo["nr5g_sa_band_lock"] = "41";
    z.netinfo["nr5g_nsa_band_lock"] = "41";
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    try {
      const state = await fx.core.controls.unlockAllLocks();
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
      assert.equal(state.mode, "band_lock");
      assert.deepEqual(fx.core.controls.getPersistedLockState().bandReadback?.nrNsaBands, [41]);
    } finally { await fx.cleanup(); }
  });

  for (const field of ["lteBand", "nrBand", "nsaBand", "lock4g", "lock5g"] as const) {
    it(`reports a remaining Quectel lock on first unlock (${field})`, async () => {
      const fx = runtimeFixture();
      try {
        const old = { lteBand: "3", nrBand: "41", nsaBand: "41", lock4g: "1,1850,209", lock5g: "139,650000,30,78" }[field];
        Object.defineProperty(fx.state, field, { get: () => old, set: () => { /* accepted but ignored */ } });
        const state = await fx.core.controls.unlockAllLocks();
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
        assert.equal(state.mode, field.startsWith("lock") ? "cell_lock" : "band_lock");
        assert.equal(fx.core.controls.getPersistedLockState().mode, state.mode);
        if (field.startsWith("lock")) assert.equal(state.cellLock?.rat, field === "lock4g" ? "LTE" : "NR");
        else assert.deepEqual(state.bandReadback?.[field === "lteBand" ? "lteBands" : field === "nrBand" ? "nrBands" : "nrNsaBands"], field === "lteBand" ? [3] : [41]);
      } finally { await fx.cleanup(); }
    });
  }

  for (const first of ["nr", "combined", "ordered", "reverse"]) for (const restart of [false, true]) {
    it(`does not accept an NR release with a proven incomplete zWRT list (${first}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: "3", nr: "78" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const dir = tempDir("fengsui-zwrt-table-");
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      let heal = net();
      try {
        if (first === "ordered") await fx.core.controls.lockBands({ lteBands: [3] });
        await fx.core.controls.lockBands({ ...(first === "combined" ? { lteBands: [3] } : {}), nrBands: [78] });
        if (first === "reverse") await fx.core.controls.lockBands({ lteBands: [3] });
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
          heal = net();
          heal.start();
        }
        const start = z.calls.length;
        await assert.rejects(fx.core.controls.lockBands({ nrBands: "all" }), /band/i);
        assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
        opts.bandDefaults = everyBand;
        const lock = fx.core.controls.getPersistedLockState();
        assert.equal(lock.mode, "band_lock");
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo["lte_band"], "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const auto of ["lte", "nr"]) for (const nsa of [true, false]) for (const both of [true, false]) {
    it(`waits before expanding an incomplete zWRT list for restoration (${auto}, NSA ${nsa}, both ${both})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: { ...everyBand, [auto]: auto === "lte" ? "1" : "41" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = auto === "lte" ? "" : "1,3";
      z.netinfo["nr5g_sa_band_lock"] = auto === "nr" ? "" : "41";
      if (nsa) z.netinfo["nr5g_nsa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands({ ...(both || auto === "lte" ? { lteBands: [3] } : {}), ...(both || auto === "nr" ? { nrBands: [78] } : {}) });
        const start = z.calls.length;
        await heal.downAfter(lock, 3);
        assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
        assert.ok(!heal.rolledBack());
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 5);
        assert.equal(z.netinfo["lte_band"], auto === "lte" ? everyBand.lte : "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], auto === "nr" ? everyBand.nr : "41");
        if (nsa) assert.equal(z.netinfo["nr5g_nsa_band_lock"], "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const first of ["lte", "nr", "both"] as const) for (const prior of [true, false]) {
    for (const ignored of ["lte", "nr"] as const) {
      if (first !== "both" && ignored !== first) continue;
      it(`does not reissue an unobserved zWRT opening (${first}, skipped ${ignored}, prior ${prior})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const opts = { everyBand, bandDefaults: everyBand, fail: "" };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = "1,3";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        let dropAfter = "";
        const fetchImpl: typeof fetch = async (input, init) => {
          if (dropAfter && z.calls.at(-1)?.method === dropAfter) {
            opts.fail = "zte_nwinfo_api.nwinfo_get_netinfo";
            dropAfter = "";
          }
          try { return await z.mock.fetchImpl(input, init); }
          finally { if (z.calls.at(-1)?.method === "web_logout") opts.fail = ""; }
        };
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        try {
          if (prior) await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
          const field = ignored === "lte" ? "lte_band" : "nr5g_sa_band_lock";
          const value = z.netinfo[field];
          const attempted = ignored === "lte" ? everyBand.lte : everyBand.nr;
          let writes = 0;
          let current = value;
          Object.defineProperty(z.netinfo, field, {
            get: () => current, set: (item: string) => {
              if (item === attempted && ++writes === 1) return;
              current = item;
            },
          });
          dropAfter = first === "lte" ? "nwinfo_set_lte_ext_band" : "nwinfo_set_nrbandlock";
          const lock = await fx.core.controls.lockBands({ ...(first === "nr" ? {} : { lteBands: [1, 3, 7] }), ...(first === "lte" ? {} : { nrBands: [41, 78] }) });
          assert.equal(dropAfter, "");
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
          await heal.downAfter(lock, 3);
          assert.equal(writes, 1);
          assert.equal(z.netinfo[field], ignored === "lte" ? "1,3" : "41");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr"]) for (const restart of [true, false]) {
    it(`keeps a confirmed zWRT opening through partial recovery (${side}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: "", nr: "" }, fail: "" };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const dir = tempDir("fengsui-zwrt-partial-");
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      let heal = net();
      try {
        await fx.core.controls.lockBands(side === "lte" ? { lteBands: [1,3,7] } : { nrBands: [41,78] });
        const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        opts.bandDefaults = everyBand;
        opts.fail = NR_BAND_WRITES;
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo["lte_band"], side === "lte" ? everyBand.lte : "1,3");
        assert.ok(!heal.rolledBack());
        const start = z.calls.length;
        opts.fail = "";
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
          heal = net();
          heal.start();
        }
        await heal.downAfter(lock, 5);
        assert.equal(z.netinfo["lte_band"], side === "lte" ? everyBand.lte : "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], side === "nr" ? everyBand.nr : "41");
        assert.ok(!z.calls.slice(start).some(c => c.method === "nwinfo_set_lte_ext_band"));
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const refused of ["nr", "ignored nr", "ignored lte"]) for (const nsa of [true, false]) {
    it(`recovers a partial zWRT change from automatic on a short table (${refused}, NSA ${nsa})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: { ...everyBand, lte: "3", nr: "78" }, fail: "" };
      const z = zwrtRouter(opts);
      const lte = refused === "ignored lte";
      const old = lte ? "1,3" : "41";
      z.netinfo["lte_band"] = lte ? old : "";
      z.netinfo["nr5g_sa_band_lock"] = lte ? "" : old;
      if (nsa) z.netinfo["nr5g_nsa_band_lock"] = "41";
      if (refused === "nr") opts.fail = NR_BAND_WRITES;
      else Object.defineProperty(z.netinfo, lte ? "lte_band" : "nr5g_sa_band_lock", { get: () => old, set: () => { /* accepted but ignored */ } });
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const action = fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        if (refused === "nr") await assert.rejects(action);
        else await action;
        opts.fail = "";
        opts.bandDefaults = everyBand;
        const lock = fx.core.controls.getPersistedLockState();
        assert.equal(lock.mode, "band_lock");
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo["lte_band"], lte ? old : everyBand.lte);
        assert.equal(z.netinfo["nr5g_sa_band_lock"], lte ? everyBand.nr : old);
        if (nsa) assert.equal(z.netinfo["nr5g_nsa_band_lock"], "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const side of ["lte", "nr"]) for (const origin of ["auto", "list"] as const) {
    it(`honours changes between auto and explicit on a short zWRT table (${side}, ${origin})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: { lte: "3", nr: "78" } });
      const field = side === "lte" ? "lte_band" : "nr5g_sa_band_lock";
      if (origin === "list") z.netinfo[field] = side === "lte" ? "1,3" : "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = origin === "list" ? await fx.core.controls.lockBands(side === "lte" ? { lteBands: [3] } : { nrBands: [78] })
          : await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
        const owner = origin === "list" ? "" : side === "lte" ? "3" : "78";
        z.netinfo[field] = owner;
        const start = z.calls.length;
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo[field], owner);
        assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("preserves a proven LTE restriction through a valid zWRT NR opening", async () => {
    const everyBand = { lte: "1,3,7", nr: "41,78" };
    const opts = { everyBand, bandDefaults: { lte: "3", nr: "41,78" } };
    const z = zwrtRouter(opts);
    z.netinfo["lte_band"] = "1,3";
    z.netinfo["nr5g_sa_band_lock"] = "41";
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
    try {
      await fx.core.controls.lockBands({ lteBands: [3] });
      const lock = await fx.core.controls.lockBands({ nrBands: "all" });
      assert.equal(lock.mode, "band_lock");
      assert.deepEqual(lock.lteBands, [3]);
      opts.bandDefaults = everyBand;
      await heal.downAfter(lock, 3);
      assert.equal(z.netinfo["lte_band"], "1,3");
      assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
    } finally { await heal.stop(); await fx.cleanup(); }
  });

  for (const side of ["lte", "nr"] as const) for (const restart of [true, false]) {
    for (const action of ["auto", "edit", "ignored"] as const) {
      it(`checks the actual zWRT sentinel against a short table (${side}, ${action}, restart ${restart})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const opts = { everyBand, bandDefaults: { lte: "3", nr: "78" } };
        const z = zwrtRouter(opts);
        delete z.netinfo["lte_band_lock"];
        z.netinfo["lte_band"] = side === "lte" && action !== "edit" ? "" : "1,3";
        z.netinfo["nr5g_sa_band_lock"] = side === "nr" && action !== "edit" ? "" : "41";
        const key = side === "lte" ? "lte_band" : "nr5g_sa_band_lock";
        const dir = tempDir("fengsui-table-");
        const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        let fx = setup();
        const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        let heal = net();
        try {
          if (action === "auto") await fx.core.controls.lockBands(side === "lte" ? { lteBands: [1, 3] } : { nrBands: [41, 78] });
          if (action === "ignored") Object.defineProperty(z.netinfo, key, {
            configurable: true, get: () => "", set: () => { /* remains automatic */ },
          });
          if (action === "edit") Object.defineProperty(z.netinfo, key, {
            configurable: true, get: () => side === "lte" ? "1,3" : "41",
            set: () => { Object.defineProperty(z.netinfo, key, { configurable: true, value: undefined, writable: true }); },
          });
          let lock = await fx.core.controls.lockBands(side === "lte" ? { lteBands: [3] } : { nrBands: [78] });
          const readback = fx.core.scheduler.genericWrites.at(-1)?.readback;
          if (action !== "auto") Object.defineProperty(z.netinfo, key, { configurable: true, value: "", writable: true });
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = setup();
            await fx.core.monitor.refreshTelemetry();
            heal = net();
            heal.start();
          }
          if (action === "ignored") {
            opts.bandDefaults = everyBand;
            lock = await fx.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 222 });
          }
          const start = z.calls.length;
          await heal.downAfter(lock, 4);
          if (action === "auto") {
            assert.ok(!heal.rolledBack(), "never report restoration on a proven partial list");
            assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
            opts.bandDefaults = everyBand;
            await heal.downAfter(lock, 6);
            assert.ok(heal.rolledBack());
            assert.equal(z.netinfo[key], everyBand[side]);
          } else {
            assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_band)/.test(c.method)));
            assert.equal(z.netinfo[key], "");
            assert.equal(readback, action === "ignored" ? "mismatch" : "unknown");
            if (action === "edit") assert.ok(!heal.rolledBack());
            else assert.ok(heal.rolledBack());
          }
          if (side === "lte") assert.equal(z.netinfo["nr5g_sa_band_lock"], "41");
          else assert.equal(z.netinfo["lte_band"], "1,3");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr"] as const) for (const peer of [true, false]) {
    it(`honors a previous wider zWRT factory table during AUTO recovery (${side}, other lock ${peer})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: everyBand };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = side === "lte" ? "" : "1,3";
      z.netinfo["nr5g_sa_band_lock"] = side === "nr" ? "" : "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands(side === "lte" ? { lteBands: [3] } : { nrBands: [78] });
        assert.deepEqual(lock.bandReadback?.resetDefaults?.lte, [1, 3, 7]);
        opts.bandDefaults = { ...everyBand, [side]: side === "lte" ? "3" : "78" };
        const start = z.calls.length;
        if (peer) await assert.rejects(fx.core.controls.lockBands(side === "lte" ? { nrBands: [78] } : { lteBands: [3] }), /supported bands/);
        await heal.downAfter(lock, 4);
        assert.ok(!heal.rolledBack());
        assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 6);
        assert.equal(z.netinfo["lte_band"], side === "lte" ? everyBand.lte : "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], side === "nr" ? everyBand.nr : "41");
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const selection of ["lte", "nr", "both"] as const) for (const restart of [true, false]) {
    it(`displays an actual zWRT restriction after restoration (${selection}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: { lte: "3", nr: "78" } });
      z.netinfo["lte_band"] = selection === "nr" ? "" : "3";
      z.netinfo["nr5g_sa_band_lock"] = selection === "lte" ? "" : "78";
      const dir = tempDir("fengsui-table-");
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      let heal = net();
      try {
        const lock = await fx.core.controls.lockBands({ ...(selection === "nr" ? {} : { lteBands: [1] }), ...(selection === "lte" ? {} : { nrBands: [41] }) });
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
          heal = net();
          heal.start();
        }
        await heal.downAfter(lock, 4);
        assert.ok(heal.rolledBack());
        const after = fx.core.controls.getPersistedLockState();
        assert.equal(z.netinfo["lte_band"], selection === "nr" ? "" : "3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], selection === "lte" ? "" : "78");
        assert.equal(after.mode, "band_lock");
        assert.deepEqual(after.lteBands, selection === "nr" ? "all" : [3]);
        assert.deepEqual(after.nrBands, selection === "lte" ? [] : [78]);
        assert.deepEqual(after.bandReadback?.observedBands, lock.bandReadback?.observedBands);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const short of ["78", "77,78"]) for (const restart of [true, false]) {
    it(`checks the zWRT table before the next manual release after recovery (${short}, restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,77,78" };
      const opts = { everyBand, bandDefaults: { lte: "1,3,7", nr: short } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "";
      z.netinfo["nr5g_sa_band_lock"] = "78";
      const dir = tempDir("fengsui-table-");
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const lock = await fx.core.controls.lockBands({ nrBands: [41] });
        await heal.downAfter(lock, 4);
        assert.ok(heal.rolledBack());
        assert.equal(z.netinfo["nr5g_sa_band_lock"], "78");
        z.state.wwan["connect_status"] = "ipv4_ipv6_connected";
        if (restart) {
          await heal.stop();
          await fx.cleanup(true);
          fx = setup();
        }
        await fx.core.monitor.refreshTelemetry();
        const calls = z.calls.length;
        await assert.rejects(fx.core.controls.lockBands({ nrBands: "all" }), /incomplete/);
        assert.ok(!z.calls.slice(calls).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
        opts.bandDefaults = everyBand;
        await fx.core.controls.lockBands({ nrBands: "all" });
        assert.equal(z.netinfo["nr5g_sa_band_lock"], everyBand.nr);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const edit of ["lte", "nr", "both"] as const) for (const silent of [true, false]) {
    it(`shows confirmed owner edits when a zWRT watch stops (${edit}, earlier missing read ${silent})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: everyBand, fail: "" };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      let missing = silent;
      const fetchImpl: typeof fetch = async (input, init) => {
        if (missing && z.calls.at(-1)?.method === "nwinfo_set_nrbandlock") {
          opts.fail = "zte_nwinfo_api.nwinfo_get_netinfo";
          missing = false;
        }
        try { return await z.mock.fetchImpl(input, init); }
        finally { if (z.calls.at(-1)?.method === "web_logout") opts.fail = ""; }
      };
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        await fx.core.monitor.refreshTelemetry();
        const lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, silent ? "unknown" : "match");
        if (edit !== "nr") z.netinfo["lte_band"] = "7";
        if (edit !== "lte") z.netinfo["nr5g_sa_band_lock"] = "";
        const start = z.calls.length;
        await heal.downAfter(lock, 4);
        assert.ok(!heal.rolledBack());
        assert.ok(!z.calls.slice(start).some(c => /^nwinfo_(set_|reset_)/.test(c.method)));
        const after = fx.core.controls.getPersistedLockState();
        assert.deepEqual(after.lteBands, edit === "nr" ? [3] : [7]);
        assert.deepEqual(after.nrBands, edit === "lte" ? [78] : []);
        assert.ok(!after.bandReadback?.unconfirmed);
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const first of ["lte", "nr", "both"] as const) for (const restart of [false, true]) {
    for (const route of ["undo", "unlock", "all"] as const) {
      if (first === "both" && route !== "undo") continue;
      it(`preserves a zWRT manual change or refuses to confirm a short recovery (${first}, ${route}, restart ${restart})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const reported = { lte: first === "nr" ? everyBand.lte : "3", nr: first === "lte" ? everyBand.nr : "78" };
        const opts = { everyBand: reported, bandDefaults: route === "undo" ? reported : everyBand };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = route === "undo" ? "" : "1";
        z.netinfo["nr5g_sa_band_lock"] = route === "undo" ? "" : "41";
        const dir = tempDir("fengsui-reset-");
        const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        let fx = setup();
        const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        let heal = net();
        try {
          if (route === "undo") await fx.core.controls.lockBands({ lteBands: [1], nrBands: [41] });
          let lock = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
          if (route !== "undo") {
            lock = route === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
            assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
            z.netinfo[first === "lte" ? "nr5g_sa_band_lock" : "lte_band"] = "";
          }
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = setup();
            await fx.core.monitor.refreshTelemetry();
            heal = net();
            heal.start();
          }
          await heal.downAfter(lock, 4);
          assert.equal(heal.rolledBack(), "");
          if (route === "undo") {
            assert.notEqual(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
            assert.notEqual(fx.core.controls.getPersistedLockState().mode, "unlocked");
          } else {
            assert.equal(z.netinfo[first === "lte" ? "nr5g_sa_band_lock" : "lte_band"], "");
            assert.equal(z.netinfo[first === "lte" ? "lte_band" : "nr5g_sa_band_lock"], first === "lte" ? "3" : "78");
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const route of ["unlock", "all"] as const) for (const side of ["lte", "nr", "both"] as const) {
    it(`does not accept a zWRT reset table missing a band seen immediately before the first change (${route}, ${side})`, async () => {
      const reported = { lte: side === "nr" ? "1,3,7" : "3", nr: side === "lte" ? "41,78" : "78" };
      const z = zwrtRouter({ everyBand: reported, bandDefaults: reported });
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        const lock = route === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
        assert.equal(lock.mode, "band_lock");
        if (side !== "nr") assert.deepEqual(lock.lteBands, [3]);
        if (side !== "lte") assert.deepEqual(lock.nrBands, [78]);
      } finally { await fx.cleanup(); }
    });
  }

  for (const failed of ["lte", "nr"] as const) for (const restart of [false, true]) {
    for (const form of ["all", "listed"] as const) for (const reply of ["complete", "late", "owner"] as const) {
      it(`preserves the successful zWRT half when ${failed} stays locked (${form}, ${reply}, restart ${restart})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        delete z.netinfo["lte_band_lock"];
        const dir = tempDir("fengsui-half-");
        const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        let fx = setup();
        const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        let heal = net();
        try {
          await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
          // A reset also fills the legacy LTE field. Keep both readings
          // absent while simulating a device that has not answered yet.
          Object.defineProperty(z.netinfo, "lte_band_lock", { get: () => undefined, set: () => {} });
          const unchanged = failed === "lte" ? "lte_band" : "nr5g_sa_band_lock";
          const other = failed === "lte" ? "nr5g_sa_band_lock" : "lte_band";
          const held = z.netinfo[unchanged];
          const prior = z.netinfo[other];
          let opened: string | undefined;
          Object.defineProperty(z.netinfo, unchanged, { configurable: true, get: () => held, set: () => {} });
          Object.defineProperty(z.netinfo, other, {
            configurable: true, get: () => !opened ? prior : reply === "complete" ? opened : undefined,
            set: (value: string) => { opened = value; },
          });
          const lock = await fx.core.controls.lockBands(form === "all" ? { lteBands: "all", nrBands: "all" }
            : { lteBands: [1, 3, 7], nrBands: [41, 78] });
          assert.equal(opened, failed === "lte" ? everyBand.nr : everyBand.lte);
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
          Object.defineProperty(z.netinfo, unchanged, { value: held, writable: true });
          Object.defineProperty(z.netinfo, other, { value: reply === "owner" ? "" : opened, writable: true });
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = setup();
            await fx.core.monitor.refreshTelemetry();
            heal = net();
            heal.start();
          }
          await heal.downAfter(lock, 4);
          assert.equal(z.netinfo[other], reply === "owner" ? "" : opened);
          if (reply !== "owner") assert.equal(z.netinfo[unchanged], failed === "lte" ? "1" : "41");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr", "both"] as const) for (const route of ["all", "unlock"] as const) {
    for (const settled of [false, true]) {
      it(`shows the narrowed zWRT reading after a partial release (${side}, ${route}, settled ${settled})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,77,78" };
        const reported = { lte: side === "nr" ? everyBand.lte : "3", nr: side === "lte" ? everyBand.nr : "78" };
        const z = zwrtRouter({ everyBand: reported, bandDefaults: everyBand });
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        try {
          const prior = await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [41, 78] });
          if (settled) await heal.upAfter(prior, 211);
          assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled === true, settled);
          const lock = route === "all" ? await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" }) : await fx.core.controls.unlockAllLocks();
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
          for (const state of [lock, fx.core.controls.getPersistedLockState()]) {
            assert.equal(state.mode, "band_lock");
            if (side !== "nr") assert.deepEqual(state.lteBands, [3]);
            if (side !== "lte") assert.deepEqual(state.nrBands, [78]);
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const failed of ["lte", "nr"] as const) for (const route of ["unlock", "all"] as const) {
    for (const when of ["first", "later", "both"] as const) for (const other of ["short", "full"] as const) {
      it(`waits for the expanded zWRT half when ${failed} stays locked (${route}, ${when}, ${other})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const short = { lte: "3", nr: "78" };
        const reported = { ...everyBand, [failed]: short[failed] };
        const partial = { ...short, ...(other === "full" ? { [failed]: everyBand[failed] } : {}) };
        const opts = { everyBand: reported, bandDefaults: when === "later" ? everyBand : partial };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        try {
          const previous = await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
          opts.bandDefaults = when === "first" ? everyBand : partial;
          if (route === "all" && when === "later") {
            // The general band form refuses a newly shortened table
            // before sending either selection. The old watch stays intact.
            await assert.rejects(fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" }), /supported bands could not be checked/);
            assert.deepEqual([z.netinfo["lte_band"], z.netinfo["nr5g_sa_band_lock"]], ["3", "78"]);
            opts.bandDefaults = opts.everyBand = everyBand;
            await heal.downAfter(previous, 4);
            assert.deepEqual([z.netinfo["lte_band"], z.netinfo["nr5g_sa_band_lock"]], ["1", "41"]);
            return;
          }
          const lock = route === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
          assert.notEqual(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
          assert.notEqual(fx.stateStore.getState().selfHealLockWatch?.settled, true);
          opts.bandDefaults = opts.everyBand = everyBand;
          await heal.downAfter(lock, 4);
          assert.deepEqual([z.netinfo["lte_band"], z.netinfo["nr5g_sa_band_lock"]],
            failed === "lte" ? ["1", everyBand.nr] : [everyBand.lte, "41"]);
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr"] as const) for (const form of ["full", "subset"] as const) {
    for (const earlier of ["none", "active", "settled"] as const) for (const together of [false, true]) {
      it(`shows the actual zWRT ${side} selection on a numeric mismatch (${form}, ${earlier}, both ${together})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,77,78" };
        const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
        z.netinfo["lte_band"] = "1,3";
        z.netinfo["nr5g_sa_band_lock"] = "41,78";
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx);
        try {
          if (earlier !== "none") {
            z.netinfo["lte_band"] = "1";
            z.netinfo["nr5g_sa_band_lock"] = "41";
            const old = await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [41, 78] });
            if (earlier === "settled") await heal.upAfter(old, 211);
          }
          const key = side === "lte" ? "lte_band" : "nr5g_sa_band_lock";
          const narrow = side === "lte" ? "3" : "78";
          let current = z.netinfo[key];
          Object.defineProperty(z.netinfo, key, { get: () => current, set: () => { current = narrow; } });
          const lock = await fx.core.controls.lockBands({
            ...(together || side === "lte" ? { lteBands: form === "full" ? [1, 3, 7] : [3, 7] } : {}),
            ...(together || side === "nr" ? { nrBands: form === "full" ? [41, 77, 78] : [77, 78] } : {}),
          });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
          for (const state of [lock, fx.core.controls.getPersistedLockState()]) {
            assert.equal(state.mode, "band_lock");
            assert.deepEqual(state.lteBands, z.netinfo["lte_band"]!.split(",").map(Number));
            assert.deepEqual(state.nrBands, z.netinfo["nr5g_sa_band_lock"]!.split(",").map(Number));
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr"] as const) for (const route of ["all", "unlock", "manual"] as const) {
    it(`marks a missing zWRT ${side} reply on the first partial mismatch (${route})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
      for (const [field, band, silent] of [["lte_band", "1", side === "lte"], ["nr5g_sa_band_lock", "41", side === "nr"]] as const) {
        let written = false;
        Object.defineProperty(z.netinfo, field, { enumerable: true, get: () => written && silent ? undefined : band, set: () => { written = true; } });
      }
      Object.defineProperty(z.netinfo, "lte_band_lock", { get: () => undefined, set: () => {} });
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      try {
        const lock = route === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands(
          route === "all" ? { lteBands: "all", nrBands: "all" } : { lteBands: [3], nrBands: [78] });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
        for (const state of [lock, fx.core.controls.getPersistedLockState()]) {
          const pending = state.bandReadback?.unconfirmed;
          const missing = side === "lte" ? "lteBands" : "nrBands";
          const answered = side === "lte" ? "nrBands" : "lteBands";
          assert.deepEqual(pending?.[missing], route === "manual" ? [side === "lte" ? 3 : 78] : "all");
          assert.deepEqual(state[answered], [side === "lte" ? 41 : 1]);
          assert.equal(pending?.[answered], undefined);
          assert.equal(pending?.nrNsaBands, undefined);
        }
      } finally { await fx.cleanup(); }
    });
  }

  for (const prior of ["none", "active", "settled"] as const) for (const side of ["lte", "nr"] as const) {
    for (const form of ["all", "unlock", "full", "list"] as const) {
      it(`shows both an unexpected zWRT selection and the missing ${side} reading (${form}, ${prior})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,77,78" };
        const z = zwrtRouter({ everyBand, bandDefaults: everyBand });
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx);
        try {
          if (prior !== "none") {
            z.netinfo["lte_band"] = "7";
            z.netinfo["nr5g_sa_band_lock"] = "77";
            const initial = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [41] });
            if (prior === "settled") await heal.upAfter(initial, 211);
          }
          for (const [field, key, band] of [["lte", "lte_band", "3"], ["nr", "nr5g_sa_band_lock", "78"]] as const) {
            let value = z.netinfo[key];
            Object.defineProperty(z.netinfo, key, { get: () => value, set: () => { value = side === field ? undefined : band; } });
          }
          Object.defineProperty(z.netinfo, "lte_band_lock", { get: () => undefined, set: () => {} });
          const lteBands = form === "full" ? [1, 3, 7] : [3, 7];
          const nrBands = form === "full" ? [41, 77, 78] : [77, 78];
          const automatic = form === "all" || form === "unlock";
          const lock = form === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands(
            automatic ? { lteBands: "all", nrBands: "all" } : { lteBands, nrBands });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
          await heal.upAfter(lock, 211);
          for (const state of [lock, fx.core.controls.getPersistedLockState()]) {
            const pending = state.bandReadback?.unconfirmed;
            const missing = side === "lte" ? "lteBands" : "nrBands";
            const answered = side === "lte" ? "nrBands" : "lteBands";
            assert.deepEqual(state[answered], [side === "lte" ? 78 : 3]);
            assert.deepEqual(pending?.[missing], automatic ? "all" : side === "lte" ? lteBands : nrBands);
            assert.equal(pending?.[answered], undefined);
            assert.equal(pending?.nrNsaBands, undefined);
          }
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const route of ["unlock", "all"] as const) {
    for (const start of ["restricted", "automatic", "missing LTE", "missing NR", "missing both", "active", "repeat"] as const) for (const side of ["lte", "nr", "both"] as const) {
      it(`retains earlier zWRT support after AUTO and a shorter table (${route}, ${start}, ${side})`, async () => {
        const opts = { everyBand: { lte: "", nr: "" }, bandDefaults: { lte: "1,3,7", nr: "41,78" } };
        const z = zwrtRouter(opts);
        let incomplete = false;
        for (const [field, band, radio] of [["lte_band", "1", "LTE"], ["nr5g_sa_band_lock", "41", "NR"]] as const) {
          let current: string = start === "automatic" || start === "active" ? "" : band;
          let written = false;
          Object.defineProperty(z.netinfo, field, {
            enumerable: true,
            get: () => incomplete && written && (start === "missing both" || start.endsWith(radio) || (radio === "NR" && !start.startsWith("missing"))) ? undefined : current,
            set: (value: string) => { current = value; written = incomplete; },
          });
        }
        Object.defineProperty(z.netinfo, "lte_band_lock", { get: () => undefined, set: () => {} });
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        heal.start();
        try {
          const controls = fx.core.controls;
          if (start === "active") opts.bandDefaults = { lte: "3", nr: "78" };
          if (start === "automatic" || start === "active") await controls.lockBands({ lteBands: [3], nrBands: [78] });
          if (start === "repeat") await controls.unlockAllLocks();
          opts.bandDefaults = { lte: "1,3,7", nr: "41,78" };
          incomplete = start !== "restricted" && start !== "automatic";
          const reset = route === "unlock" ? await controls.unlockAllLocks() : await controls.lockBands({ lteBands: "all", nrBands: "all" });
          if (incomplete) assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
          else assert.equal(reset.mode, "unlocked");
          incomplete = false;
          assert.equal(z.netinfo["lte_band"], "");
          assert.equal(z.netinfo["nr5g_sa_band_lock"], "");
          opts.bandDefaults = { lte: "3", nr: "78" };
          const lock = await controls.lockBands(side === "both" ? { lteBands: [3], nrBands: [78] } : side === "lte" ? { lteBands: [3] } : { nrBands: [78] });
          assert.equal(lock.mode, "band_lock");
          await heal.downAfter(lock, 4.5);
          assert.equal(z.netinfo["lte_band"], "");
          assert.equal(z.netinfo["nr5g_sa_band_lock"], "");
          assert.ok(heal.rolledBack());
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
    for (const follow of ["both", "nr"] as const) {
      it(`keeps a confirmed zWRT expansion when requesting all again (${route}, ${follow})`, async () => {
        const all = { lte: "1,3,7", nr: "41,78" };
        const z = zwrtRouter({ everyBand: all, bandDefaults: all });
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        try {
          const controls = fx.core.controls;
          const reset = route === "unlock" ? await controls.unlockAllLocks() : await controls.lockBands({ lteBands: "all", nrBands: "all" });
          assert.equal(reset.mode, "unlocked");
          const next = await controls.lockBands(follow === "both" ? { lteBands: "all", nrBands: "all" } : { nrBands: "all" });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
          assert.equal(next.mode, "unlocked");
          assert.equal(next.bandReadback?.unconfirmed, undefined);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const restart of [false, true]) {
    it(`retains an independently confirmed zWRT release after a delayed unlock (restart ${restart})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand, bandDefaults: { lte: "", nr: "" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = "1";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const dir = tempDir("fengsui-delayed-");
      const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let fx = setup();
      try {
        await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
        const pending = await fx.core.controls.unlockAllLocks();
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
        assert.ok(pending.bandReadback?.unconfirmed?.fullReset);
        if (restart) {
          await fx.cleanup(true);
          fx = setup();
          await fx.core.monitor.refreshTelemetry();
        }
        opts.bandDefaults = everyBand;
        const next = await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        assert.equal(next.mode, "unlocked");
        assert.equal(next.bandReadback?.unconfirmed, undefined);
      } finally { await fx.cleanup(); }
    });
  }

  for (const route of ["unlock", "all"] as const) {
    for (const initial of ["first", "active", "repeat"] as const) {
      it(`keeps prior support on a partially applied zWRT reset (${route}, ${initial})`, async () => {
        const opts = { everyBand: { lte: "3", nr: "" }, bandDefaults: { lte: "1,3,7", nr: "41,78" } };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        heal.start();
        try {
          const controls = fx.core.controls;
          if (initial === "repeat") {
            opts.everyBand.lte = "";
            await controls.unlockAllLocks();
            opts.everyBand.lte = "3";
            z.netinfo["lte_band"] = "1";
            z.netinfo["nr5g_sa_band_lock"] = "41";
          }
          if (initial === "active") await controls.lockBands({ lteBands: [1], nrBands: [78] });
          const reset = route === "unlock" ? await controls.unlockAllLocks() : await controls.lockBands({ lteBands: "all", nrBands: "all" });
          assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
          assert.equal(reset.mode, "band_lock");
          assert.ok(reset.bandReadback?.observedBands?.lte.includes(1));
          assert.ok(reset.bandReadback?.observedBands?.nr.includes(41));
          // The owner returned to AUTO. The next lock still needs protection.
          opts.everyBand.lte = z.netinfo["lte_band"] = "";
          opts.bandDefaults = { lte: "3", nr: "78" };
          const lock = await controls.lockBands({ lteBands: [3], nrBands: [78] });
          await heal.downAfter(lock, 4.5);
          assert.equal(z.netinfo["lte_band"], "");
          assert.equal(z.netinfo["nr5g_sa_band_lock"], "");
          assert.ok(heal.rolledBack());
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const owner of ["lte", "nr"] as const) for (const route of ["all", "unlock"] as const) {
    for (const table of ["short", "empty"] as const) for (const peer of ["free", "ignored"] as const) for (const restart of [false, true]) {
      it(`preserves a zWRT owner reselecting ${owner} after expansion (${route}, ${table}, ${peer}, restart ${restart})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const target = { lte: "3", nr: "78" };
        const other = owner === "lte" ? "nr" : "lte";
        const opts = {
          everyBand: { ...everyBand, [other]: peer === "free" ? everyBand[other] : target[other] },
          bandDefaults: { ...everyBand, [owner]: table === "short" ? target[owner] : "" },
        };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        const dir = tempDir("fengsui-reselect-");
        const setup = () => runtimeFixture({ dir, family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        let fx = setup();
        const net = () => safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        let heal = net();
        try {
          await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
          const lock = route === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
          const field = owner === "lte" ? "lte_band" : "nr5g_sa_band_lock";
          assert.equal(z.netinfo[field], everyBand[owner]);
          assert.notEqual(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
          z.netinfo[field] = target[owner];
          opts.bandDefaults = everyBand;
          if (restart) {
            await heal.stop();
            await fx.cleanup(true);
            fx = setup();
            await fx.core.monitor.refreshTelemetry();
            heal = net();
            heal.start();
          }
          await heal.downAfter(lock, 4);
          assert.equal(z.netinfo[field], target[owner]);
          assert.equal(heal.rolledBack(), "");
          assert.deepEqual(lock.bandReadback?.[owner === "lte" ? "lteBands" : "nrBands"], everyBand[owner].split(",").map(Number));
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const route of ["unlock", "all"] as const) for (const ignored of ["lte", "nr", "both"] as const) {
    for (const table of ["short", "full", "empty"] as const) {
      it(`keeps a zWRT watch for an ignored reset and restores only that radio (${route}, ${ignored}, ${table})`, async () => {
        const everyBand = { lte: "1,3,7", nr: "41,78" };
        const reported = { lte: ignored === "nr" ? everyBand.lte : "3", nr: ignored === "lte" ? everyBand.nr : "78" };
        const opts = { everyBand: reported, bandDefaults: table === "short" ? reported : table === "full" ? everyBand : { lte: "", nr: "" } };
        const z = zwrtRouter(opts);
        z.netinfo["lte_band"] = "1";
        z.netinfo["nr5g_sa_band_lock"] = "41";
        const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
        const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
        try {
          await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
          const lock = route === "unlock" ? await fx.core.controls.unlockAllLocks() : await fx.core.controls.lockBands({ lteBands: "all", nrBands: "all" });
          assert.notEqual(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
          assert.equal(lock.mode, "band_lock");
          assert.notEqual(fx.stateStore.getState().selfHealLockWatch?.settled, true);
          opts.bandDefaults = opts.everyBand = everyBand;
          await heal.downAfter(lock, 3);
          assert.equal(z.netinfo["lte_band"], ignored === "nr" ? everyBand.lte : "1");
          assert.equal(z.netinfo["nr5g_sa_band_lock"], ignored === "lte" ? everyBand.nr : "41");
        } finally { await heal.stop(); await fx.cleanup(); }
      });
    }
  }

  for (const side of ["lte", "nr"] as const) {
    it(`does not confirm a zWRT ignored automatic selection from a shortened ${side} table`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const opts = { everyBand: { lte: "3", nr: "" }, bandDefaults: { lte: "3", nr: "78" } };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = side === "lte" ? "1" : "";
      z.netinfo["nr5g_sa_band_lock"] = side === "nr" ? "41" : "";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        const first = await fx.core.controls.lockBands(side === "lte" ? { lteBands: [3] } : { nrBands: [78] });
        let lock = first;
        if (side === "nr") {
          await assert.rejects(fx.core.controls.lockBands({ nrBands: "all" }), /incomplete/);
        } else {
          lock = await fx.core.controls.lockBands({ lteBands: "all" });
          assert.notEqual(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
        }
        assert.equal(lock.mode, "band_lock");
        opts.bandDefaults = opts.everyBand = everyBand;
        await heal.downAfter(lock, 3);
        assert.equal(z.netinfo[side === "lte" ? "lte_band" : "nr5g_sa_band_lock"], side === "lte" ? "1" : "41");
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const side of ["lte", "nr", "both"] as const) for (const short of [true, false]) {
    it(`shows existing zWRT bands after an ignored first selection (${side}, short ${short})`, async () => {
      const z = zwrtRouter({ bandDefaults: short ? { lte: "1", nr: "41" } : { lte: "1,3,7", nr: "41,78" } });
      Object.defineProperty(z.netinfo, "lte_band", { enumerable: true, get: () => "1", set: () => {} });
      Object.defineProperty(z.netinfo, "nr5g_sa_band_lock", { enumerable: true, get: () => "41", set: () => {} });
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      let guards = 0;
      fx.core.controls.onExperimentalLock = () => { guards++; };
      try {
        const state = await fx.core.controls.lockBands({ ...(side === "nr" ? {} : { lteBands: [3] }), ...(side === "lte" ? {} : { nrBands: [78] }) });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
        assert.equal(guards, 0);
        assert.equal(state.mode, "band_lock");
        assert.deepEqual(state.lteBands, [1]);
        assert.deepEqual(state.nrBands, [41]);
        assert.deepEqual(fx.core.controls.getPersistedLockState(), state);
      } finally { await fx.cleanup(); }
    });
  }

  for (const skip of ["lte", "nr"] as const) for (const both of [true, false]) for (const full of [true, false]) {
    it(`requires proof for a zWRT numeric release with missing ${skip} (both ${both}, complete ${full})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const bandDefaults = full ? everyBand : { lte: "3", nr: "78" };
      const z = zwrtRouter({ everyBand, bandDefaults });
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        await fx.core.controls.lockBands({ ...(both || skip === "nr" ? { lteBands: [3] } : {}), ...(both || skip === "lte" ? { nrBands: [78] } : {}) });
        const key = skip === "lte" ? "lte_band" : "nr5g_sa_band_lock";
        delete z.netinfo["lte_band_lock"];
        let current = z.netinfo[key];
        let silent = false;
        Object.defineProperty(z.netinfo, key, {
          configurable: true, get: () => silent ? undefined : current, set: (item: string) => { current = item; silent = true; },
        });
        const lock = await fx.core.controls.lockBands({
          ...(both || skip === "lte" ? { lteBands: full ? [1, 3, 7] : [3] } : {}),
          ...(both || skip === "nr" ? { nrBands: full ? [41, 78] : [78] } : {}),
        });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
        silent = false;
        Object.defineProperty(z.netinfo, key, { value: current, writable: true });
        await heal.downAfter(lock, 4);
        assert.deepEqual([z.netinfo["lte_band"], z.netinfo["nr5g_sa_band_lock"]],
          [full && (both || skip === "lte") ? everyBand.lte : "1,3", full && (both || skip === "nr") ? everyBand.nr : "41"]);
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const earlier of ["lte", "nr"] as const) for (const next of ["lte", "nr"] as const) {
    it(`discards a zWRT opening after the watch settles (${earlier} then ${next})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78" };
      const bandDefaults = { lte: "1,3", nr: "41" };
      const z = zwrtRouter({ everyBand, bandDefaults });
      z.netinfo["lte_band"] = "1,3";
      z.netinfo["nr5g_sa_band_lock"] = "41";
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      try {
        await fx.core.controls.lockBands(earlier === "lte" ? { lteBands: [1, 3, 7] } : { nrBands: [41, 78] });
        const old = await fx.core.controls.lockBands(earlier === "lte" ? { lteBands: [3] } : { nrBands: [78] });
        await heal.upAfter(old, 211);
        assert.equal(fx.stateStore.getState().selfHealLockWatch?.settled, true);
        Object.assign(bandDefaults, everyBand);
        const lock = await fx.core.controls.lockBands(next === "lte" ? { lteBands: [1] } : { nrBands: [earlier === "nr" ? 41 : 78] });
        await heal.downAfter(lock, 4);
        assert.deepEqual([z.netinfo["lte_band"], z.netinfo["nr5g_sa_band_lock"]], earlier === "lte" ? ["3", "41"] : ["1,3", "78"]);
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const field of ["lteBand", "nrBand", "nsaBand", "lock4g", "lock5g"] as const) {
    it(`leaves a missing Quectel unlock pending (${field})`, async () => {
      const query = { lteBand: 'AT+QNWPREFCFG="lte_band"', nrBand: 'AT+QNWPREFCFG="nr5g_band"', nsaBand: 'AT+QNWPREFCFG="nsa_nr5g_band"',
        lock4g: 'AT+QNWLOCK="common/4g"', lock5g: 'AT+QNWLOCK="common/5g"' }[field];
      let missing = false;
      const fx = runtimeFixture({ refuseCommand: (cmd: string) => missing && cmd === query });
      try {
        const old = { lteBand: "3", nrBand: "41", nsaBand: "41", lock4g: "1,1850,211", lock5g: "142,650000,30,78" }[field];
        Object.defineProperty(fx.state, field, { get: () => old, set: () => { /* accepted but ignored */ } });
        if (field.startsWith("lock")) {
          const locked = await fx.core.controls.lockBands({ lteBands: [3] });
          assert.ok(locked.bandReadback?.cellFields?.[field === "lock4g" ? "lteCell" : "nrCell"]?.length);
        }
        missing = true;
        const state = await fx.core.controls.unlockAllLocks();
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "unknown");
        assert.notEqual(state.mode, "unlocked");
        assert.ok(state.bandReadback?.unconfirmed?.fullReset);
        assert.deepEqual(fx.core.controls.getPersistedLockState(), state);
      } finally { await fx.cleanup(); }
    });
  }

  for (const defaults of ["match", "other"] as const) for (const changes of ["nr", "both", "later lte", "later nr"] as const) {
    for (const open of ["lte", "nr"] as const) it(`preserves zWRT prior bands through shorter ${open} defaults (${changes}, ${defaults})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: everyBand };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = open === "lte" ? "" : "1,3";
      z.netinfo["nr5g_sa_band_lock"] = open === "nr" ? "" : "41";
      const nsa = undefined;
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      const controls = fx.core.controls;
      try {
        const lte = { lteBands: [3] };
        const nr = { nrBands: [78] };
        if (changes === "later nr") await controls.lockBands(lte);
        if (changes === "later lte") await controls.lockBands(nr);
        const lock = await controls.lockBands(changes === "both" ? { ...lte, ...nr } :
          changes === "later lte" || (changes === "nr" && open === "lte") ? lte : nr);
        opts.bandDefaults = { ...everyBand, [open]: open === "nr" ? (defaults === "match" ? "78" : "41") : (defaults === "match" ? "3" : "1,3") };
        await heal.downAfter(lock, 3);
        assert.equal(heal.rolledBack(), "");
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 5);
        assert.equal(z.netinfo["lte_band"], open === "lte" ? everyBand.lte : "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], open === "nr" ? everyBand.nr : "41");
        assert.equal(z.netinfo["nr5g_nsa_band_lock"], nsa);
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  for (const nsa of [undefined, "41", "41,78"]) for (const changes of ["nr", "both", "later lte", "later nr"] as const) {
    for (const open of ["lte", "nr"] as const) it(`preserves zWRT prior bands through missing ${open} defaults (${changes}, NSA ${nsa ?? "absent"})`, async () => {
      const everyBand = { lte: "1,3,7", nr: "41,78", nsa: "41,78" };
      const opts = { everyBand, bandDefaults: everyBand };
      const z = zwrtRouter(opts);
      z.netinfo["lte_band"] = open === "lte" ? "" : "1,3";
      z.netinfo["nr5g_sa_band_lock"] = open === "nr" ? "" : "41";
      if (nsa) z.netinfo["nr5g_nsa_band_lock"] = nsa;
      const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: z.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
      const heal = safetyNet(fx, () => { z.state.wwan["connect_status"] = "disconnected"; });
      const controls = fx.core.controls;
      try {
        const lte = { lteBands: [3] };
        const nr = { nrBands: [78] };
        if (changes === "later nr") await controls.lockBands(lte);
        if (changes === "later lte") await controls.lockBands(nr);
        const lock = await controls.lockBands(changes === "both" ? { ...lte, ...nr } :
          changes === "later lte" || (changes === "nr" && open === "lte") ? lte : nr);
        opts.bandDefaults = { ...everyBand, [open]: "" };
        await heal.downAfter(lock, 3);
        assert.equal(heal.rolledBack(), "");
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        opts.bandDefaults = everyBand;
        await heal.downAfter(lock, 5);
        assert.equal(z.netinfo["lte_band"], open === "lte" ? everyBand.lte : "1,3");
        assert.equal(z.netinfo["nr5g_sa_band_lock"], open === "nr" ? everyBand.nr : "41");
        assert.equal(z.netinfo["nr5g_nsa_band_lock"], nsa);
        assert.ok(!z.calls.some(c => c.method === "nwinfo_reset_band_cell_setting"));
        assert.ok(heal.rolledBack());
      } finally { await heal.stop(); await fx.cleanup(); }
    });
  }

  it("does not erase a saved LTE restriction when the module cannot supply its NR list", async () => {
    const zwrt = zwrtRouter();
    const fx = runtimeFixture({ family: "zte-zwrt", fetchImpl: zwrt.mock.fetchImpl, url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD });
    const net = safetyNet(fx, () => {
      zwrt.state.wwan["connect_status"] = "disconnected";
    });
    try {
      zwrt.netinfo["lte_band_lock"] = "1,3";
      const lock = await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] });
      assert.equal(zwrt.netinfo["nr5g_sa_band_lock"], "78");
      await net.downAfter(lock, 3);
      assert.deepEqual([zwrt.netinfo["lte_band_lock"], zwrt.netinfo["nr5g_sa_band_lock"]], ["1,3", "78"]);
      assert.ok(!zwrt.calls.some(call => call.method === "nwinfo_reset_band_cell_setting"));
      assert.equal(net.rolledBack(), "");
      assert.equal(fx.core.controls.getPersistedLockState().mode, "band_lock");
    } finally {
      await fx.cleanup();
    }
  });

  it("takes every lock off when what the lock changed could not be read before it", async () => {
    const fx = runtimeFixture();
    const net = safetyNet(fx);
    try {
      // The module answers its NR band setting in a form nobody can read: there is nothing to write back
      fx.state.lteBand = "1:3";
      fx.state.nrBand = "n78";
      const lock = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      await net.downAfter(lock, 3);
      assert.deepEqual([fx.state.lteBand, fx.state.nrBand, fx.state.modePref], ["1:3:5:7:8:20:28:38:40:41", MODULE_NR_BANDS, "AUTO"], "every band on, as an unlock leaves it");
      assert.match(net.rolledBack(), /the locks FengSui supports on this router were cleared/);

      // A saved setting with a part that names no band is not half written back either
      const relocked = await fx.core.controls.lockBands({ lteBands: [1], nrBands: [78] });
      const cleared = await fx.core.controls.rollBackLocks(relocked.updatedAtIso, { lteMask: "5", nrMask: "0" });
      assert.equal(cleared.applied && cleared.lockState?.mode, "unlocked");
      assert.deepEqual([fx.state.lteBand, fx.state.nrBand], ["1:3:5:7:8:20:28:38:40:41", MODULE_NR_BANDS]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("driver runtime: the connection's family", () => {
  it("reports a login it cannot settle as that, in a connection test and in a poll: no password went out, the router is there", async () => {
    // A login nonce FengSui has no record of: nothing carrying the password may be sent
    const zte = zteRouter({ ld: "0123456789abcdef0123456789abcdef" });
    const daemon = daemonOn("zte-goform", zte.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    try {
      const result = await daemon.core.scheduler.testConnection({ url: "http://192.168.0.1", username: "", password: ZTE_PASSWORD, family: "zte-goform" });
      assert.deepEqual(result.ok ? null : [result.reason, result.code], ["unsupported_login", null], "not \"unreachable\": the router answered");
      assert.match(result.ok ? "" : result.message, /no password was sent/);
      await assert.rejects(daemon.core.monitor.refreshTelemetry(), /no password was sent/);
      const status = daemon.core.scheduler.getStatus();
      assert.deepEqual([status.mode, status.circuitBreaker.tripped], ["idle", false]);
      assert.ok(!zte.mock.requests.some((r) => r.method === "POST"), "nothing was posted");
    } finally {
      await daemon.cleanup();
    }
  });

  it("remembers the strongest way a ZTE router logged in, keeps it over a restart, and sends no password by a weaker one", async () => {
    const strong = zteRouter();
    // The same address answering as someone in the middle would: no nonce, a page that asks for one unsalted SHA-256
    const weaker = zteRouter({ ld: null, configJs: "WEB_ATTR_IF_SUPPORT_SHA256:1" });
    let answering = strong.mock.fetchImpl;
    const fetchImpl: typeof fetch = (input, init) => answering(input, init);
    const daemon = daemonOn("zte-goform", fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    try {
      const tested = await daemon.core.scheduler.testConnectionDetailed({ url: "http://192.168.0.1", username: "", password: ZTE_PASSWORD, family: "zte-goform" });
      assert.deepEqual(tested.result.ok ? [tested.result.loginScheme, tested.probe?.identity.loginScheme] : null, ["sha256", "sha256"], "a test reports how it logged in");
      assert.equal(daemon.core.scheduler.knownLogin.loginScheme, null, "an unsaved test teaches the live connection nothing");
      assert.ok(await daemon.core.monitor.refreshTelemetry());
      assert.equal(daemon.core.scheduler.knownLogin.loginScheme, "sha256");
      assert.equal(daemon.core.stateStore.getState().knownLoginScheme, "sha256", "kept in state.json");
      answering = weaker.mock.fetchImpl;
      await assert.rejects(daemon.core.monitor.refreshTelemetry(), /weaker than the sha256 it logged in with before/);
      const result = await daemon.core.scheduler.testConnection({ url: "http://192.168.0.1", username: "", password: ZTE_PASSWORD, family: "zte-goform" });
      assert.deepEqual(result.ok ? null : result.reason, "unsupported_login", "a test of the same brand keeps to it as well");
      assert.ok(!weaker.mock.requests.some((r) => r.method === "POST"), "no password went out");
      assert.equal(daemon.core.scheduler.getStatus().circuitBreaker.tripped, false);
    } finally {
      await daemon.cleanup();
    }
  });

  it("cancels a connection test of another brand when the scheduler stops, and logs out the session its login opened", async () => {
    const router = openwrtRouter();
    let hold = false;
    // After the router hands out the session, every call but the session's own hangs until its signal
    // aborts: OpenWrt's login reads the modem next, so the stop cuts the login itself short
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (hold && !body.includes('"session"')) {
        // As fetch does: an aborted signal rejects at once, a later abort ends the wait
        if (init?.signal?.aborted) throw init.signal.reason;
        return await new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
      }
      if (body.includes('"login"')) hold = true;
      return await router.mock.fetchImpl(input, init);
    };
    const dir = tempDir("fengsui-driver-stop-");
    const core = createFengSuiCore({
      connection: mockConnection({ password: OPENWRT_PASSWORD, fetchImpl }, { cpeUrl: "http://192.168.1.1", cpeUsername: "root", requestTimeoutMs: 60_000 }),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "driver_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
      family: "openwrt",
      pollIntervalMs: 600_000,
      neighborScanIntervalMs: 600_000,
      stopGraceMs: 50,
    });
    try {
      core.monitor.init();
      const test = core.scheduler.testConnectionDetailed({ url: "http://192.168.1.1", username: "root", password: OPENWRT_PASSWORD, family: "openwrt" }).then(
        (outcome) => outcome,
        (err: unknown) => err
      );
      const logins = (): number => router.calls.filter((c) => c.object === "session" && c.method === "login").length;
      for (let i = 0; i < 200 && logins() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(logins(), 1, "the router handed out a session and the login's next request hangs");
      const startedAt = performance.now();
      await core.scheduler.stop();
      assert.ok(performance.now() - startedAt < 1500, "stop() does not wait out a hung test");
      assert.equal(router.calls.filter((c) => c.object === "session" && c.method === "destroy").length, 1, "the test's session logged out before stop() returned");
      await test;
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });

  it("derives rates from a family's counters over two polls, and switches the family with the connection", async () => {
    const nradio = nradioRouter();
    const fx = runtimeFixture({ family: "nradio", url: "http://192.168.66.1", password: "test-password", fetchImpl: nradio.mock.fetchImpl });
    try {
      let speedTicks = 0;
      fx.core.monitor.on("speed", () => speedTicks++);
      const first = await fx.core.monitor.refreshTelemetry();
      assert.ok(first);
      assert.equal(first.device.deviceName, "C2000 MAX");
      assert.equal(first.rf.pccBand, "N78");
      assert.ok(first.unavailable?.includes("traffic"), "one sample of the counters gives no rate yet");
      assert.equal(speedTicks, 0);
      nradio.advance(5_000_000n);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const second = await fx.core.monitor.refreshTelemetry();
      assert.ok(second);
      assert.ok(!second.unavailable?.includes("traffic"));
      assert.ok(second.traffic.downloadBytesPerSec > 0, "the difference over the time between the polls");
      assert.ok(second.traffic.uploadBytesPerSec > 0);
      assert.equal(speedTicks, 1, "charted once there is a rate");

      // The console saves a Huawei connection at the same address: the HiLink client takes over (no session here)
      const toHuawei = await fx.core.scheduler.applyConnection({ url: "http://192.168.66.1", username: "root", password: "test-password", family: "huawei" });
      assert.equal(toHuawei.tripped, false);
      assert.equal(fx.core.scheduler.driver.family, "huawei", "HiLink's driver speaks to it from the next verb on");
      assert.equal(fx.core.scheduler.getFamily(), "huawei");
      assert.equal(fx.core.scheduler.device.family, "huawei");

      // And back: the driver is rebuilt on the saved connection, the rate starts over with it
      const requests = nradio.mock.requests.length;
      await fx.core.scheduler.applyConnection({ url: "http://192.168.66.1", username: "root", password: "test-password", family: "nradio" });
      assert.equal(fx.core.scheduler.driver.family, "nradio");
      assert.equal(fx.core.scheduler.getStatus().device.confirmed, false, "another connection: the model is confirmed again");
      nradio.advance(5_000_000n);
      const third = await fx.core.monitor.refreshTelemetry();
      assert.ok(third?.unavailable?.includes("traffic"), "the counters' first sample again");
      nradio.advance(1_000n);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const fourth = await fx.core.monitor.refreshTelemetry();
      assert.ok(fourth && !fourth.unavailable?.includes("traffic"));
      assert.ok(nradio.mock.requests.length > requests);

      // Reloading the credentials may name the family too
      const reloaded = await fx.core.scheduler.reloadCredentialsAndResetBreaker("test-password", "root", "nradio");
      assert.equal(reloaded.tripped, false);
      assert.equal(fx.core.scheduler.getFamily(), "nradio");
      await fx.core.scheduler.reloadCredentialsAndResetBreaker("test-password", "root", "huawei");
      assert.equal(fx.core.scheduler.driver.family, "huawei");
      assert.ok(nradio.mock.requests.every((r) => r.path.startsWith("/cgi-bin/luci")), "no HiLink request reached the router");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("write gate on a driver family", () => {
  it("opens the driver's writes once the model is seen, nothing else, and only the family's documented reads", () => {
    const access = new DeviceAccess({ family: "zte-goform" });
    assert.equal(access.driverFamily, true);
    assert.equal(access.writeState("bandLock"), "unknown");
    assert.deepEqual(access.readState("sms"), { state: "unknown", code: null }, "this family's SMS interface is on record");
    assert.deepEqual(access.readState("settings"), { state: "unavailable", code: null });
    assert.deepEqual(access.readState("telemetry"), { state: "unknown", code: null });

    access.see("MC888", "1.0");
    assert.equal(access.writes, "experimental");
    assert.equal(access.generic, true);
    assert.deepEqual(
      (["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "accessControl"] as const).map((f) => access.writeState(f)),
      ["enabled", "enabled", "enabled", "enabled", "enabled", "enabled", "not_implemented"]
    );
    assert.equal(access.writeAccess("cellLock"), "experimental", "open by default: the driver implements it");
    access.setDisabledWrites([{ model: "MC888", feature: "cellLock" }]);
    assert.equal(access.writeState("cellLock"), "disabled");
    assert.equal(access.writeAccess("cellLock"), "disabled");
    assert.equal(access.writeAccess("bandLock"), "experimental");
    assert.equal(access.writeAccess("accessControl"), "unavailable");
    access.setDisabledWrites([{ model: "OTHER", feature: "cellLock" }]);
    assert.equal(access.writeState("cellLock"), "enabled", "a switch-off names the model");
    assert.equal(access.snapshot().reads.settings.state, "unavailable");
    assert.equal(access.skips("settings"), true);
    assert.equal(access.skips("sms"), false);
    assert.equal(access.skips("neighbors"), false);

    // Back on a Huawei connection the HiLink rules apply (a cell lock only where the probe found lock-freq)
    access.setFamily("huawei");
    assert.equal(access.driverFamily, false);
    assert.equal(access.writeState("cellLock"), "unknown", "not identified on this connection yet");
    access.noteEvidence("MC888", {}, null);
    assert.equal(access.writeState("cellLock"), "unsupported");
    assert.deepEqual(access.readState("sms"), { state: "unknown", code: null });

    // A family that documents telemetry only
    const pinsu = new DeviceAccess({ family: "pinsu" });
    assert.deepEqual(pinsu.readState("neighbors"), { state: "unavailable", code: null });
    assert.equal(pinsu.skips("neighbors"), true);
    // No SMS interface on record: nothing to read, and the write stays closed
    assert.equal(pinsu.skips("sms"), true);
    pinsu.see("R200", "1.0");
    assert.equal(pinsu.writeState("smsWrite"), "not_implemented");
  });
});

describe("write gate: another form of a family's interface", () => {
  it("goes by what the form the driver reported has, else by the form the model is on record with", () => {
    const pro = ROUTER_FAMILY_FACTS.fiberhome.variants?.["pro"];
    assert.ok(pro);
    const features = ["bandLock", "cellLock", "reboot", "smsWrite"] as const;
    // Before the driver says: the model on record with the Pro series counts as speaking it
    const access = new DeviceAccess({ family: "fiberhome" });
    access.see("LG6851F", "RP0301");
    assert.equal(access.variant, "pro");
    assert.deepEqual(features.map((f) => access.writeState(f)), ["enabled", "enabled", "enabled", "enabled"]);
    assert.equal(access.writeState("ussd"), "not_implemented");
    assert.deepEqual([access.readState("neighbors").state, access.readState("sms").state], ["unavailable", "unknown"]);
    assert.equal(access.skips("neighbors"), true);
    // Taking a lock off needs one of the locks: the Pro series has one, TP-Link's Deco line none
    assert.equal(access.actionAccess("unlock_rf_locks"), "experimental");
    const deco = new DeviceAccess({ family: "tplink" });
    deco.noteVariant("Deco X50-5G", "deco");
    deco.see("Deco X50-5G", "1.0");
    assert.equal(deco.actionAccess("unlock_rf_locks"), "unavailable");
    // The driver found the family's own form on it after all: the family's writes
    access.noteVariant("LG6851F", null);
    assert.equal(access.variant, null);
    assert.deepEqual(features.map((f) => access.writeState(f)), ["enabled", "enabled", "enabled", "enabled"]);
    assert.equal(access.skips("neighbors"), false);
    // A model the list lacks, reported as Pro by its driver; a report for another model says nothing of this one
    const other = new DeviceAccess({ family: "fiberhome" });
    other.noteVariant("LG9999", "pro");
    other.see("LG6121F", "1.0");
    assert.equal(other.variant, null);
    other.see("LG9999", "1.0");
    assert.equal(other.variant, "pro");
    assert.equal(other.snapshot().features.reboot, "enabled");
    assert.equal(other.snapshot().reads.neighbors.state, "unavailable");
    // A form the family does not have, or a brand with no forms: the family's own
    other.noteVariant("LG9999", "elsewhere");
    assert.equal(other.variant, null);
    // (ZTE's reqproc spelling is reported, but no facts of its own are recorded: ZTE's apply)
    const zte = new DeviceAccess({ family: "zte-goform" });
    zte.noteVariant("MC888", "reqproc");
    zte.see("MC888", "1.0");
    assert.equal(zte.variant, null);
    assert.equal(zte.writeState("bandLock"), "enabled");
    // Without a model, nothing is noted
    other.noteVariant(null, "pro");
    assert.equal(other.variant, null);
  });
});

describe("write gate: taking a lock off", () => {
  it("is open wherever a lock may be put on, so no lock is left that nobody may undo", async () => {
    const access = new DeviceAccess({ family: "zte-goform" });
    access.see("MC888", null);
    assert.equal(access.actionAccess("unlock_rf_locks"), "experimental");
    // The band lock turned off, the cell lock left on
    access.setDisabledWrites([{ model: "MC888", feature: "bandLock" }]);
    assert.equal(access.actionAccess("lock_cell"), "experimental");
    assert.equal(access.actionAccess("unlock_rf_locks"), "experimental");
    assert.equal(access.actionAccess("auto_unlock_rf_locks"), "experimental");
    assert.equal(access.actionAccess("lock_band"), "disabled", "the band lock stays a switch of its own");
    assert.equal(access.actionAccess("reboot_cpe"), "experimental");
    // Both turned off: nothing can be locked, so there is no unlock either
    access.setDisabledWrites([
      { model: "MC888", feature: "bandLock" },
      { model: "MC888", feature: "cellLock" },
    ]);
    assert.equal(access.actionAccess("unlock_rf_locks"), "disabled");
    // A HiLink model nobody verified has no cell lock to go by: nothing changes there
    const hilink = new DeviceAccess();
    hilink.see("B535-232", null);
    assert.equal(hilink.actionAccess("unlock_rf_locks"), "unknown", "not identified yet");
    hilink.noteEvidence("B535-232", {}, null);
    assert.equal(hilink.actionAccess("unlock_rf_locks"), "unavailable", "identified: no sign that it has a band lock to take off");
    // The verified router writes everything, as before
    const verified = new DeviceAccess();
    verified.see("H168-383", "4.4.0.1");
    assert.equal(verified.actionAccess("unlock_rf_locks"), "allowed");

    // In the running daemon: the band lock turned off, a cell locked, and unlocked again
    const fx = runtimeFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      fx.core.scheduler.device.setDisabledWrites([{ model: "RM520N-GL", feature: "bandLock" }]);
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 627264, pci: 142 });
      assert.equal(fx.state.lock5g, "142,627264,30,78");
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [3] }), DeviceWriteDisabledError);
      const unlocked = await fx.core.controls.unlockAllLocks();
      assert.equal(unlocked.mode, "unlocked");
      assert.equal(fx.state.lock5g, "0");
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.feature, "bandLock", "the record keeps the feature the action is filed under");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("driver lock input", () => {
  it("reads a band lock against the family's facts", () => {
    const openwrt = ROUTER_FAMILY_FACTS.openwrt;
    assert.deepEqual(readDriverBandLockTarget({ lteBands: ["B3", 1, 3], nrBands: "all", networkMode: "03" }, openwrt), { lte: [1, 3], nr: "all", networkMode: "lte" });
    assert.deepEqual(readDriverBandLockTarget({ nrBands: [78], networkMode: "00" }, openwrt), { lte: null, nr: [78], networkMode: "auto" });
    assert.deepEqual(readDriverBandLockTarget({ lteBands: "all" }, openwrt), { lte: "all", nr: null, networkMode: null });
    assert.throws(() => readDriverBandLockTarget({}, openwrt), (err: unknown) => err instanceof CpeControlValidationError && /lteBands or nrBands/.test(err.message));
    assert.throws(() => readDriverBandLockTarget({ lteBands: [] }, openwrt), /At least one LTE band/);
    assert.throws(() => readDriverBandLockTarget({ nrBands: [] }, openwrt), /At least one NR band/);
    assert.throws(() => readDriverBandLockTarget({ lteBands: ["x"] }, openwrt), CpeControlValidationError);
    assert.throws(() => readDriverBandLockTarget({ lteBands: [1], networkMode: "99" }, openwrt), /networkMode/);
    // A family that locks LTE bands only and offers no 5G-only mode
    const lteOnly = { nrBandLock: false, networkModes: ["auto", "lte"] } as const;
    assert.throws(() => readDriverBandLockTarget({ nrBands: [78] }, lteOnly), /LTE bands only/);
    assert.throws(() => readDriverBandLockTarget({ lteBands: [1], networkMode: "08" }, lteOnly), /offers no/);
    assert.deepEqual(readDriverBandLockTarget({ lteBands: [1], networkMode: "03" }, lteOnly), { lte: [1], nr: null, networkMode: "lte" });
    // NRadio's bridge takes an NR mask and the 5G modes as well
    assert.deepEqual(readDriverBandLockTarget({ nrBands: [78], networkMode: "08" }, ROUTER_FAMILY_FACTS.nradio), { lte: null, nr: [78], networkMode: "nr_sa" });
    // A mode is one of the codes, never a name every object answers to
    for (const mode of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      assert.throws(() => readDriverBandLockTarget({ lteBands: [1], networkMode: mode }, ROUTER_FAMILY_FACTS.openwrt), (err: unknown) => err instanceof CpeControlValidationError && err.message.startsWith(`Invalid networkMode "${mode}"`), mode);
    }
    // Bands are a list (of a size a band table could hold) or "all"
    assert.throws(() => readDriverBandLockTarget({ lteBands: 3 as unknown as number[] }, ROUTER_FAMILY_FACTS.openwrt), /list of band numbers/);
    assert.throws(() => readDriverBandLockTarget({ nrBands: Array.from({ length: 129 }, () => 78) }, ROUTER_FAMILY_FACTS.openwrt), /At most 128/);
  });

  it("reads a cell lock with its PCI", () => {
    assert.deepEqual(readDriverCellLockTarget({ rat: "LTE", band: "B3", arfcn: 1650, pci: 211 }), { rat: "LTE", band: 3, arfcn: 1650, pci: 211, scsKhz: null });
    assert.deepEqual(readDriverCellLockTarget({ rat: "NR", band: 78, arfcn: 627264, pci: 142 }), { rat: "NR", band: 78, arfcn: 627264, pci: 142, scsKhz: null });
    assert.throws(() => readDriverCellLockTarget({ rat: "LTE", band: 3, arfcn: 1650 }), /pci is required/);
    assert.throws(() => readDriverCellLockTarget({ rat: "LTE", band: 3, arfcn: -1, pci: 1 }), /arfcn/);
    assert.throws(() => readDriverCellLockTarget({ rat: "LTE", band: 3, arfcn: 1650, pci: 1.5 }), /pci must/);
    assert.throws(() => readDriverCellLockTarget({ rat: "WCDMA" as "LTE", band: 1, arfcn: 1, pci: 1 }), /rat/);
    assert.throws(() => readDriverCellLockTarget({ rat: "LTE", band: "zz", arfcn: 1650, pci: 1 }), CpeControlValidationError);
  });
});
