import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import { CpeControlValidationError } from "../src/control-error.ts";
import { deviceReportOf, stopFengSuiCore } from "../src/core.ts";
import { SectionUnavailableError } from "../src/cpe-domain.ts";
import { parsePinsuLockState, parsePinsuTelemetry, pinsuConnected } from "../src/drivers/pinsu.ts";
import { settleCellLock } from "../src/drivers/readback.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { SchedulerStoppedError } from "../src/scheduler.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { cellularOf, daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { PINSU_PASSWORD, PINSU_URL, pinsuRouter } from "./helpers/pinsu-router.ts";

/**
 * The Pinsu interface as public records of it and of its sister models show it: the values inside
 * `data`, NSA's own word, the connection state, and the settings each firmware may or may not have.
 */

// The moment a network mode is given to show passes at once; how long it is asked for is kept
const pauses: number[] = [];
const paused = mock.method(LanHttp.prototype, "sleep", async (ms: number) => {
  pauses.push(ms);
});
after(() => paused.mock.restore());

const MODE = "/action/mnet_set_prefer_net_mode";
const MODE_LABEL = "pinsu:mnet_set_prefer_net_mode";
const CELL = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: null } as const;

const daemon = (router: ReturnType<typeof pinsuRouter>) => daemonOn("pinsu", router.mock.fetchImpl, PINSU_URL, PINSU_PASSWORD, "admin");
const sentTo = (router: ReturnType<typeof pinsuRouter>, action: string) => router.actions.filter((a) => a.path === `/action/${action}`).map((a) => a.body);

describe("pinsu: the values inside `data`", () => {
  it("reads the signal, the counters and the locks there", async () => {
    const router = pinsuRouter({ wrapped: true });
    Object.assign(router.values, { statistics_rx_bytes: "2948105728", mnet_band_lock_type: "lock,unlock", mnet_band_lock_info: "lte:B1,B3" });
    const t = await router.client.withSession((s) => s.telemetry());
    assert.deepEqual([t?.mode, t?.lte?.rsrpDbm, t?.lte?.band, t?.lte?.pci, t?.traffic?.totalDownloadBytes], ["LTE", -82, 1, 211, 2948105728n]);
    const locks = await router.client.withSession((s) => s.lockState());
    assert.deepEqual([locks?.lteBands, locks?.nrBands, locks?.lteCell, locks?.networkMode], [[1, 3], "all", { locked: false }, "auto"]);
  });

  it("confirms a network mode change instead of reporting that it failed", async () => {
    const router = pinsuRouter({ wrapped: true });
    const check = newCheck();
    await router.client.withSession((s) => cellularOf(s).setNetworkMode("lte", check));
    assert.equal(check.readback, "match");
  });
});

describe("pinsu: the service state", () => {
  it("takes `nsa` for 5G next to a 4G anchor", () => {
    const t = parsePinsuTelemetry({ mnet_sysmode: "nsa", mnet_rsrp: "58", mnet_wnw_band: "1", mnet_wnw_psband: "78", mnet_endc_rsrp: "72" });
    assert.deepEqual([t.mode, t.lte?.rsrpDbm, t.nr?.band, t.nr?.rsrpDbm], ["NSA", -82, 78, -84]);
    assert.equal(parsePinsuTelemetry({ mnet_sysmode: "NSA", mnet_rsrp: "58" }).mode, "NSA", "also without the 5G readings");
    assert.equal(parsePinsuTelemetry({ mnet_sysmode: "no service" }).mode, "NONE");
  });
});

describe("pinsu: whether the router is connected", () => {
  it("reads the dial state, or the first item of the connection's details", () => {
    assert.equal(pinsuConnected({ dialup_dial_status: "connected" }), true);
    assert.equal(pinsuConnected({ dialup_dial_status: "disconnected" }), false);
    assert.equal(pinsuConnected({ rt_wwan_conn_info: "connected,120,02:00:5E:10:00:01,198.51.100.42" }), true);
    assert.equal(pinsuConnected({ rt_wwan_conn_info: "disconnected,,," }), false);
    assert.equal(pinsuConnected({ rt_internet_mode: "mobile_data", dialup_dial_status: "connected", rt_wwan_conn_info: "connected,1" }), true);
  });

  it("says nothing where the router does not, or where its answers disagree", () => {
    for (const raw of [{}, { dialup_dial_status: "" }, { dialup_dial_status: "dialing" }, { dialup_dial_status: "connected", rt_wwan_conn_info: "disconnected,," }]) assert.equal(pinsuConnected(raw), null);
    assert.equal(pinsuConnected({ rt_internet_mode: "ethernet", dialup_dial_status: "disconnected" }), null, "the internet comes over the cable");
  });

  it("shows it with the readings, in the one request of the poll", async () => {
    const router = pinsuRouter({ wrapped: true });
    router.values["dialup_dial_status"] = "disconnected";
    const t = await router.client.withSession((s) => s.telemetry());
    assert.equal(t?.wan.connected, false);
    assert.equal(router.reads.length, 1);
  });

  it("keeps the signal on a router that refuses the longer list", async () => {
    const router = pinsuRouter({ strictKeys: true });
    for (const key of ["statistics_tx_bytes", "statistics_rx_bytes", "mnet_operator_name", "mnet_rssi", "mnet_rsrq", "mnet_sinr", "mnet_snr", "mnet_rscp", "mnet_ecio", "mnet_wnw_pspci", "mnet_wnw_psband", "mnet_endc_rsrp", "mnet_endc_snr", "mnet_endc_rsrq"]) router.values[key] = "";
    const t = await router.client.withSession((s) => s.telemetry());
    assert.deepEqual([t?.lte?.rsrpDbm, t?.wan.connected], [-82, null]);
    assert.equal(router.reads.length, 3, "the names go first, then the status, and the signal is asked for alone");
    assert.deepEqual(await router.client.withSession((s) => cellularOf(s).read()), { networkMode: "auto" }, "and the network mode likewise");
  });
});

describe("pinsu: the product name and the firmware", () => {
  const NAMES = { device_product_name: "NC03", device_software_version: "NC03_1.0.0" };
  const shown = (raw: Record<string, unknown>) => {
    const { deviceName, marketingName, softwareVersion } = driverTelemetrySnapshot(parsePinsuTelemetry(raw)).device;
    return [deviceName, marketingName, softwareVersion];
  };

  it("come with the readings, in the one request of the poll", async () => {
    const router = pinsuRouter({ wrapped: true });
    Object.assign(router.values, NAMES);
    const t = await router.client.withSession((s) => s.telemetry());
    assert.deepEqual([t?.productName, t?.softwareVersion, t?.model], ["NC03", "NC03_1.0.0", null], "the model FengSui goes by stays its own");
    assert.equal(router.reads.length, 1);
    assert.deepEqual(shown(NAMES), ["", "NC03", "NC03_1.0.0"]);
  });

  it("are cleaned and bounded, and nothing where the router says nothing usable", () => {
    assert.deepEqual(shown({ device_product_name: " NC\u000003\u0007 ", device_software_version: "9".repeat(5_000) }), ["", "NC03", "9".repeat(64)]);
    for (const none of [undefined, null, "", "  ", "unknown", "--", "???", {}, ["NC03"], true]) assert.deepEqual(shown({ device_product_name: none, device_software_version: none }), ["", "", ""], JSON.stringify(none));
  });

  it("cost a router that refuses them nothing else it reports", async () => {
    const router = pinsuRouter({ strictKeys: true });
    for (const key of ["statistics_tx_bytes", "statistics_rx_bytes", "mnet_operator_name", "mnet_rssi", "mnet_rsrq", "mnet_sinr", "mnet_snr", "mnet_rscp", "mnet_ecio", "mnet_wnw_pspci", "mnet_wnw_psband", "mnet_endc_rsrp", "mnet_endc_snr", "mnet_endc_rsrq"]) router.values[key] = "";
    Object.assign(router.values, { rt_internet_mode: "", rt_wwan_conn_info: "", dialup_dial_status: "connected", device_battery_level_percent: "80", device_battery_percent: "", device_battery_charge_status: "", mnet_sim_slot: "1" });
    const t = await router.client.withSession((s) => s.telemetry());
    assert.deepEqual([t?.lte?.rsrpDbm, t?.wan.connected, t?.status?.battery?.percent, t?.productName, t?.softwareVersion], [-82, true, 80, null, null]);
    assert.equal(router.reads.length, 2);
  });

  it("show in the profile and the device report, while every record keeps the name Pinsu", async () => {
    const router = pinsuRouter({ wrapped: true });
    const fx = daemon(router);
    const { scheduler, monitor } = fx.core;
    try {
      scheduler.device.setDisabledWrites([{ model: "Pinsu", feature: "networkMode" }]);
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const before = monitor.getDeviceProbe()?.identity;
      assert.deepEqual([before?.model, before?.marketingName, before?.softwareVersion], ["Pinsu", null, null], "a router that names nothing: as before");
      // Even a router that calls itself a verified model on its verified firmware
      Object.assign(router.values, { device_product_name: "H168-383", device_software_version: "4.4.0.1(H1006SP19C00)" });
      await monitor.refreshTelemetry();
      const identity = monitor.getDeviceProbe()?.identity;
      assert.deepEqual([identity?.model, identity?.marketingName, identity?.softwareVersion], ["Pinsu", "H168-383", "4.4.0.1(H1006SP19C00)"]);
      const report = deviceReportOf(fx.core);
      assert.deepEqual([report.identity?.model, report.identity?.marketingName, report.identity?.softwareVersion, report.verification], ["Pinsu", "H168-383", "4.4.0.1(H1006SP19C00)", "unverified-model"]);
      const access = scheduler.device.snapshot();
      assert.deepEqual([access.model, access.verification, access.features.networkMode, access.features.bandLock], ["Pinsu", "unverified-model", "disabled", "enabled"]);
      await assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true }), { name: "DeviceWriteDisabledError" });
      assert.deepEqual(sentTo(router, "mnet_set_prefer_net_mode"), []);
      await fx.core.controls.lockBands({ lteBands: [1] });
      assert.equal(scheduler.genericWrites.at(-1)?.model, "Pinsu");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("pinsu: how 5G attaches", () => {
  it("is offered where the router names it, and written on its own", async () => {
    const router = pinsuRouter({ wrapped: true });
    router.values["mnet_nr5g_config_mode"] = "auto";
    const options = ["sa", "nsa", "sa_nsa"];
    assert.deepEqual((await router.client.withSession((s) => cellularOf(s).read()))?.fiveGMode, { current: "sa_nsa", options });
    const check = newCheck();
    await router.client.withSession((s) => cellularOf(s).setFiveGMode("nsa", check));
    assert.deepEqual(sentTo(router, "mnet_set_nr5g_config_mode"), [{ mnet_nr5g_config_mode: "nsa" }]);
    assert.deepEqual(check, { endpoints: ["pinsu:mnet_set_nr5g_config_mode"], readback: "match", reason: null });
    assert.equal(sentTo(router, "mnet_set_prefer_net_mode").length, 0, "the network mode is another setting");
    router.values["mnet_acqorder"] = "4g only";
    assert.deepEqual((await router.client.withSession((s) => cellularOf(s).read()))?.fiveGMode, { current: null, kept: "nsa", options });
  });

  it("is left out, and nothing sent, where the key is empty, missing or another word", async () => {
    for (const word of [undefined, "", "other"]) {
      const router = pinsuRouter();
      if (word !== undefined) router.values["mnet_nr5g_config_mode"] = word;
      assert.deepEqual(await router.client.withSession((s) => cellularOf(s).read()), { networkMode: "auto" });
      await assert.rejects(router.client.withSession((s) => cellularOf(s).setFiveGMode("sa", newCheck())), /does not show a 5G mode/);
      assert.equal(sentTo(router, "mnet_set_nr5g_config_mode").length, 0);
    }
  });
});

describe("pinsu: the 5G mode through the daemon", () => {
  const open = async (fiveG: string | null) => {
    const router = pinsuRouter({ wrapped: true });
    router.values["dialup_dial_status"] = "connected";
    if (fiveG !== null) router.values["mnet_nr5g_config_mode"] = fiveG;
    return { router, fx: daemon(router) };
  };

  it("is offered with the settings, written after the network mode, and put on the watch", async () => {
    const { router, fx } = await open("auto");
    try {
      router.values["mnet_acqorder"] = "4g only";
      const done = await fx.core.controls.setNetworkMode("auto", { confirm: true, fiveGMode: "nsa" });
      assert.deepEqual([done.readback, done.cellular?.networkMode?.fiveGMode], ["match", { current: "nsa", options: ["sa", "nsa", "sa_nsa"] }]);
      assert.deepEqual([router.values["mnet_acqorder"], router.values["mnet_nr5g_config_mode"]], ["auto", "nsa"]);
      assert.deepEqual(fx.linkChanges.map((n) => n.change), [{ kind: "network_mode", previous: "lte", previous5gOption: "2" }]);
    } finally {
      await fx.cleanup();
    }
  });

  it("alone sends the one write, and a change the internet did not survive goes back", async () => {
    const { router, fx } = await open("auto");
    try {
      await fx.core.controls.setNetworkMode("auto", { confirm: true, fiveGMode: "sa" });
      assert.deepEqual([sentTo(router, "mnet_set_prefer_net_mode").length, sentTo(router, "mnet_set_nr5g_config_mode")], [0, [{ mnet_nr5g_config_mode: "sa" }]]);
      router.values["dialup_dial_status"] = "disconnected";
      await fx.core.controls.revertLinkChange({ kind: "network_mode", previous: "auto", previous5gOption: "2" });
      assert.equal(router.values["mnet_nr5g_config_mode"], "auto");
    } finally {
      await fx.cleanup();
    }
  });

  it("is refused before anything goes out without the setting, or with another network mode", async () => {
    const { router, fx } = await open(null);
    try {
      await assert.rejects(fx.core.controls.setNetworkMode("auto", { confirm: true, fiveGMode: "sa" }), /does not show a 5G mode/);
      await assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true, fiveGMode: "sa" }), /only with the automatic network mode/);
      assert.deepEqual([sentTo(router, "mnet_set_prefer_net_mode"), sentTo(router, "mnet_set_nr5g_config_mode")], [[], []]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("pinsu: settings only some firmware has", () => {
  it("switches mobile data and reads it back", async () => {
    const router = pinsuRouter({ wrapped: true });
    Object.assign(router.values, { dialup_dataswitch: "on", dialup_dial_status: "connected" });
    assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), true);
    for (const enabled of [false, true]) {
      const check = newCheck();
      await router.client.withSession((s) => fullSession(s).data.set(enabled, check, noWait));
      assert.deepEqual(check, { endpoints: ["pinsu:dialup_set_dataswitch"], readback: "match", reason: null });
    }
    assert.deepEqual(sentTo(router, "dialup_set_dataswitch"), [{ dialup_dataswitch: "off" }, { dialup_dataswitch: "on" }]);
  });

  it("does not wait for a connection the router never reports", async () => {
    const router = pinsuRouter();
    router.values["dialup_dataswitch"] = "on";
    let waits = 0;
    await router.client.withSession((s) => fullSession(s).data.set(false, newCheck(), { sleep: () => Promise.resolve(void (waits += 1)) }));
    assert.equal(waits, 0);
  });

  it("switches data roaming and the SIM slot", async () => {
    const router = pinsuRouter({ wrapped: true });
    Object.assign(router.values, { dialup_roamswitch: "off", mnet_sim_slot: "1" });
    const roaming = newCheck();
    await router.client.withSession((s) => cellularOf(s).setRoaming(true, roaming));
    assert.deepEqual([sentTo(router, "dialup_set_roamswitch"), roaming.readback], [[{ dialup_roamswitch: "on" }], "match"]);
    const slot = newCheck();
    await router.client.withSession((s) => cellularOf(s).setSimSlot({ kind: "embedded", index: 1 }, slot));
    assert.deepEqual([sentTo(router, "mnet_set_sim_slot"), slot.readback], [[{ mnet_sim_slot: "2" }], "match"]);
    const state = await router.client.withSession((s) => cellularOf(s).read());
    assert.deepEqual([state?.dataRoaming, state?.simSlot, state?.simSlots], [true, { kind: "embedded", index: 1 }, [{ kind: "physical", index: 1 }, { kind: "embedded", index: 1 }]]);
    await assert.rejects(router.client.withSession((s) => cellularOf(s).setSimSlot({ kind: "physical", index: 2 }, newCheck())), CpeControlValidationError);
  });

  it("sends nothing where the firmware does not show the setting", async () => {
    const router = pinsuRouter();
    router.values["mnet_sim_slot"] = "0";
    assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), null);
    await assert.rejects(router.client.withSession((s) => fullSession(s).data.set(false, newCheck(), noWait)), /does not show a mobile data switch/);
    await assert.rejects(router.client.withSession((s) => cellularOf(s).setRoaming(true, newCheck())), /does not show a data roaming switch/);
    await assert.rejects(router.client.withSession((s) => cellularOf(s).setSimSlot({ kind: "physical", index: 1 }, newCheck())), /does not show its SIM slots/);
    assert.deepEqual(router.actions.filter((a) => a.path !== "/action/logout"), []);
  });

  it("lists the connected devices", async () => {
    const hosts = [
      { rt_hosts_mac: "02:00:5e:10:00:01", rt_hosts_hostname: "laptop", rt_hosts_ip: "192.168.0.20", rt_hosts_type: "eth", rt_hosts_uptime: 60 },
      { rt_hosts_mac: "02:00:5e:10:00:02", rt_hosts_hostname: "", rt_hosts_ip: "192.168.0.21", rt_hosts_type: "wifi", rt_hosts_uptime: "90" },
      { rt_hosts_mac: "02:00:5e:10:00:03", rt_hosts_ip: "192.168.0.22", rt_hosts_type: "usb" },
      "junk",
    ];
    const read = await pinsuRouter({ hosts: hosts as Array<Record<string, unknown>> }).client.withSession((s) => fullSession(s).hosts());
    assert.deepEqual(read?.map((h) => [h.name, h.ipv4, h.link, h.connectedSec]), [["laptop", "192.168.0.20", "lan", 60], [null, "192.168.0.21", "wifi", 90], [null, "192.168.0.22", null, null]]);
    await assert.rejects(pinsuRouter().client.withSession((s) => fullSession(s).hosts()), CpeApiError);
    await assert.rejects(pinsuRouter({ hosts: "none" }).client.withSession((s) => fullSession(s).hosts()), SectionUnavailableError);
    assert.deepEqual(await pinsuRouter({ hosts: [] }).client.withSession((s) => fullSession(s).hosts()), []);
  });

  it("reads the battery and the slot in use with the poll", () => {
    const status = (raw: Record<string, unknown>) => driverTelemetrySnapshot(parsePinsuTelemetry(raw)).status;
    assert.deepEqual([status({ device_battery_level_percent: "80", device_battery_charge_status: "charging" })?.battery?.percent, status({ device_battery_percent: 55 })?.battery?.percent], [80, 55]);
    assert.equal(status({ device_battery_percent: "80", device_battery_charge_status: "charging" })?.battery?.charging, true);
    assert.equal(status({ device_battery_percent: "80", device_battery_charge_status: "3" })?.battery?.charging, null, "a word nobody recorded");
    assert.deepEqual(status({ mnet_sim_slot: "1" })?.sim?.slot, { kind: "physical", index: 1 });
    assert.equal(status({}), null);
  });

  it("writes them through the daemon, and puts a slot change on the watch", async () => {
    const router = pinsuRouter({ wrapped: true, hosts: [] });
    Object.assign(router.values, { dialup_dataswitch: "on", dialup_roamswitch: "off", mnet_sim_slot: "1", dialup_dial_status: "connected" });
    const fx = daemon(router);
    try {
      await fx.core.controls.setMobileData(true);
      await fx.core.controls.setRoaming(true, { confirm: true });
      await fx.core.controls.setSimSlot({ kind: "embedded", index: 1 }, { confirm: true });
      assert.deepEqual([router.values["dialup_roamswitch"], router.values["mnet_sim_slot"]], ["on", "2"]);
      assert.deepEqual(fx.linkChanges.map((n) => n.change), [{ kind: "sim_slot", previous: { kind: "physical", index: 1 } }]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("pinsu: a redial", () => {
  const OFF = { dialup_dataswitch: "off" };
  const ON = { dialup_dataswitch: "on" };
  const connected = () => {
    const router = pinsuRouter({ wrapped: true });
    Object.assign(router.values, { dialup_dataswitch: "on", dialup_dial_status: "connected" });
    return router;
  };
  const switched = (router: ReturnType<typeof pinsuRouter>) => sentTo(router, "dialup_set_dataswitch");
  const between = (router: ReturnType<typeof pinsuRouter>) => switched(router).length === 1;

  it("switches mobile data off, then on, each once", async () => {
    const router = connected();
    const fx = daemon(router);
    try {
      assert.equal((await fx.core.controls.reconnectCellular()).reconnecting, true);
      assert.deepEqual([switched(router), router.values["dialup_dial_status"]], [[OFF, ON], "connected"]);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.model, record?.feature, record?.readback], ["Pinsu", "reconnect", "pending"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("switches it on again where the router refused to switch it off", async () => {
    const router = connected();
    const answer = router.mock.handler;
    router.mock.handler = (req) => {
      const out = answer(req);
      if (!req.body.includes('"dialup_dataswitch":"off"')) return out;
      Object.assign(router.values, { dialup_dataswitch: "on", dialup_dial_status: "connected" });
      return { json: { retcode: "5" } };
    };
    const fx = daemon(router);
    try {
      await assert.rejects(fx.core.controls.reconnectCellular(), CpeApiError);
      assert.deepEqual(switched(router), [OFF, ON]);
    } finally {
      await fx.cleanup();
    }
  });

  it("switches it on again where nothing can be read in between", async () => {
    const router = connected();
    const answer = router.mock.handler;
    router.mock.handler = (req) => (between(router) && req.path === "/action/get_mgdb_params" ? { json: { retcode: "7" } } : answer(req));
    const fx = daemon(router);
    try {
      await fx.core.controls.reconnectCellular();
      assert.deepEqual([switched(router), router.values["dialup_dataswitch"]], [[OFF, ON], "on"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("switches it on again before signing out when the session is cut between the two", async () => {
    const router = connected();
    const answer = router.mock.handler;
    // Once off, the router stops answering reads
    router.mock.handler = (req) => (between(router) && req.path === "/action/get_mgdb_params" ? new Promise(() => undefined) : answer(req));
    const fx = daemonOn("pinsu", router.mock.fetchImpl, PINSU_URL, PINSU_PASSWORD, "admin", { stopGraceMs: 30 });
    try {
      const redialing = assert.rejects(fx.core.controls.reconnectCellular(), SchedulerStoppedError);
      for (let i = 0; i < 400 && !between(router); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(switched(router), [OFF]);
      await stopFengSuiCore(fx.core);
      await redialing;
      assert.deepEqual(router.actions.map((a) => a.path.replace("/action/", "")), ["dialup_set_dataswitch", "dialup_set_dataswitch", "logout"]);
      assert.equal(router.values["dialup_dataswitch"], "on", "the router is not left offline");
    } finally {
      await fx.cleanup();
    }
  });

  it("is refused before any session once its owner switched it off, and sends nothing without the switch", async () => {
    const router = pinsuRouter({ wrapped: true });
    const fx = daemon(router);
    try {
      await assert.rejects(fx.core.controls.reconnectCellular(), /does not show a mobile data switch/);
      assert.deepEqual(switched(router), []);
      Object.assign(router.values, { dialup_dataswitch: "on" });
      fx.core.scheduler.device.setDisabledWrites([{ model: "Pinsu", feature: "reconnect" }]);
      const requests = router.mock.requests.length;
      await assert.rejects(fx.core.controls.reconnectCellular(), { name: "DeviceWriteDisabledError" });
      assert.equal(router.mock.requests.length, requests);
    } finally {
      await fx.cleanup();
    }
  });

  it("is what self-healing sends, only while the router says it is disconnected with its data switched on", async () => {
    const router = connected();
    const fx = daemon(router);
    try {
      assert.deepEqual(await fx.core.controls.reconnectWan(), { applied: false, skipped: "wan_up" });
      Object.assign(router.values, { dialup_dataswitch: "off", dialup_dial_status: "disconnected" });
      assert.deepEqual(await fx.core.controls.reconnectWan(), { applied: false, skipped: "mobile_data_off" });
      assert.deepEqual(switched(router), []);
      router.values["dialup_dataswitch"] = "on";
      assert.deepEqual(await fx.core.controls.reconnectWan(), { applied: true });
      assert.deepEqual([switched(router), router.values["dialup_dial_status"]], [[OFF, ON], "connected"]);
      assert.equal(fx.applied.at(-1)?.action, "auto_reconnect_cellular");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("pinsu: the two written forms of the network mode", () => {
  const WITH = { mnet_acqorder: "4g only", mnet_band: "auto", mnet_scan_mode: "auto" };
  const WITHOUT = { mnet_acqorder: "4g only", mnet_scan_mode: "auto" };
  const setLte = async (router: ReturnType<typeof pinsuRouter>) => {
    const check = newCheck();
    await router.client.withSession((s) => cellularOf(s).setNetworkMode("lte", check));
    return check;
  };
  const tried = (check: { forms?: ReadonlyArray<{ form: string; result: string; code: string | null }> }) => check.forms?.map((f) => [f.form, f.result, f.code]);

  it("sends one request to a router that takes the first", async () => {
    const router = pinsuRouter({ modeForms: { "no-band": "refuse" } });
    const check = await setLte(router);
    assert.deepEqual([sentTo(router, "mnet_set_prefer_net_mode"), check.readback, tried(check)], [[WITH], "match", [["with-band", "applied", null]]]);
  });

  it("goes on without the band where the first is refused or changes nothing", async () => {
    for (const [does, first] of [["refuse", ["with-band", "refused", "1005"]], ["ignore", ["with-band", "no_effect", null]]] as const) {
      const router = pinsuRouter({ wrapped: true, modeForms: { "with-band": does } });
      const check = await setLte(router);
      assert.deepEqual(sentTo(router, "mnet_set_prefer_net_mode"), [WITH, WITHOUT], does);
      assert.deepEqual([check.readback, check.endpoints, tried(check)], ["match", [MODE_LABEL], [first, ["no-band", "applied", null]]], does);
      assert.equal(router.values["mnet_acqorder"], "4g only");
    }
  });

  it("says what was tried when both are refused, and writes nothing back", async () => {
    const router = pinsuRouter({ modeForms: { "with-band": "refuse", "no-band": "refuse" } });
    await assert.rejects(setLte(router), (err: unknown) => err instanceof CpeApiError && err.code === "1005" && /with-band \(1005\), no-band \(1005\)/.test(err.message));
    assert.equal(sentTo(router, "mnet_set_prefer_net_mode").length, 2);
  });

  it("reports a mismatch when both are accepted and neither shows", async () => {
    const check = await setLte(pinsuRouter({ modeForms: { "with-band": "ignore", "no-band": "ignore" } }));
    assert.deepEqual([check.readback, tried(check)], ["mismatch", [["with-band", "no_effect", null], ["no-band", "no_effect", null]]]);
  });

  it("puts the earlier mode back, once, where a form left another", async () => {
    const router = pinsuRouter({ modeForms: { "no-band": "other", "with-band": "ignore" } });
    const check = await setLte(router);
    assert.deepEqual(sentTo(router, "mnet_set_prefer_net_mode"), [WITH, WITHOUT, { ...WITH, mnet_acqorder: "auto" }]);
    assert.deepEqual([check.readback, tried(check)?.at(-1)?.[0]], ["mismatch", "restore"]);
  });

  it("sends the one form where the mode cannot be read first", async () => {
    const router = pinsuRouter({ modeForms: { "with-band": "ignore" } });
    delete router.values["mnet_acqorder"];
    const check = await setLte(router);
    assert.deepEqual([sentTo(router, "mnet_set_prefer_net_mode"), check.readback, check.forms], [[WITH], "unknown", undefined]);
  });

  it("does the same for the mode of a band lock and of an unlock", async () => {
    const router = pinsuRouter({ modeForms: { "with-band": "ignore" } });
    const lock = newCheck();
    await router.client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: "lte" }, lock));
    assert.deepEqual([lock.readback, tried(lock)?.map((f) => f[0])], ["match", ["with-band", "no-band"]]);
    const unlock = newCheck();
    await router.client.withSession((s) => s.unlockAll(unlock));
    assert.deepEqual([unlock.readback, router.values["mnet_acqorder"], tried(unlock)?.map((f) => f[0])], ["match", "auto", ["with-band", "no-band"]]);
  });

  it("writes nothing back on the way back from a mode that cut the connection", async () => {
    const modeForms: NonNullable<Parameters<typeof pinsuRouter>[0]>["modeForms"] = {};
    const router = pinsuRouter({ wrapped: true, modeForms });
    const fx = daemon(router);
    try {
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      // The way back leaves a third mode under either form: 4G only cut the connection, so it is not written again
      Object.assign(modeForms, { "with-band": "other", "no-band": "other" });
      router.values["dialup_dial_status"] = "disconnected";
      const outcome = await fx.core.controls.revertLinkChange({ kind: "network_mode", previous: "auto" });
      assert.deepEqual(sentTo(router, "mnet_set_prefer_net_mode").slice(1), [{ ...WITH, mnet_acqorder: "auto" }, { ...WITHOUT, mnet_acqorder: "auto" }]);
      assert.deepEqual(outcome, { applied: true, readback: "mismatch" });
      assert.deepEqual([router.values["mnet_acqorder"], tried(fx.core.scheduler.genericWrites.at(-1) ?? {})?.map((f) => f[0])], ["3g only", ["with-band", "no-band"]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("sends no second form once the owner switched the write off", async () => {
    const router = pinsuRouter({ wrapped: true, modeForms: { "with-band": "refuse" } });
    const fx = daemon(router);
    try {
      const answer = router.mock.handler;
      router.mock.handler = (req) => {
        if (req.path === MODE) fx.core.scheduler.device.setDisabledWrites([{ model: "Pinsu", feature: "networkMode" }]);
        return answer(req);
      };
      await assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true }), /Write permission changed/);
      assert.deepEqual([sentTo(router, "mnet_set_prefer_net_mode"), router.values["mnet_acqorder"]], [[WITH], "auto"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("gives a form a second read before the next one goes out over it", async () => {
    const router = pinsuRouter({ wrapped: true });
    // The mode shows one read late
    const answer = router.mock.handler;
    let held: string | null = null;
    router.mock.handler = (req) => {
      const before = router.values["mnet_acqorder"] ?? "";
      const out = answer(req);
      if (req.path === MODE) {
        held = router.values["mnet_acqorder"] ?? "";
        router.values["mnet_acqorder"] = before;
      } else if (held !== null && req.path === "/action/get_mgdb_params") {
        router.values["mnet_acqorder"] = held;
        held = null;
      }
      return out;
    };
    const waited = pauses.length;
    const check = await setLte(router);
    assert.deepEqual([sentTo(router, "mnet_set_prefer_net_mode"), check.readback, tried(check)], [[WITH], "match", [["with-band", "applied", null]]]);
    assert.deepEqual(pauses.slice(waited), [1_000]);
  });

  it("starts the next write with the form that took, and the write's record names the forms", async () => {
    const router = pinsuRouter({ wrapped: true, modeForms: { "with-band": "refuse" } });
    const fx = daemon(router);
    try {
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      await fx.core.controls.setNetworkMode("auto", { confirm: true });
      const sent = router.actions.filter((a) => a.path === MODE).map((a) => ["mnet_band" in a.body ? "with-band" : "no-band", a.body["mnet_acqorder"]]);
      assert.deepEqual(sent, [["with-band", "4g only"], ["no-band", "4g only"], ["no-band", "auto"]]);
      const records = fx.core.scheduler.genericWrites.filter((w) => w.action === "set_network_mode");
      assert.deepEqual(records.map((w) => [w.model, w.readback, tried(w)?.map((f) => f[0])]).sort((a, b) => String(a[2]).length - String(b[2]).length), [["Pinsu", "match", ["no-band"]], ["Pinsu", "match", ["with-band", "no-band"]]]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("pinsu: a cell lock read back in the module's layout", () => {
  const info = (text: string) => parsePinsuLockState({ mnet_cell_lock_info: text });

  it("is confirmed on both radios", async () => {
    const router = pinsuRouter({ cellLayout: "module" });
    for (const target of [{ rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null }, CELL] as const) {
      const check = newCheck();
      await router.client.withSession((s) => s.setCellLock(target, check));
      assert.equal(check.readback, "match", target.rat);
    }
    assert.deepEqual(info("lte,0;nr5g,1,1,650000,142,30,78").nrCell, { locked: true, arfcn: 650000, pci: 142, band: 78, scsKhz: 30 });
  });

  it("keeps what the usual layout can mean as it was", () => {
    assert.deepEqual(info("lte,1,1;nr5g,,,,").lteCell, { locked: true, arfcn: 1, pci: 1, band: null }, "channel 1 is a real one on 4G");
    for (const off of ["lte,0;nr5g,0", "lte,0,0,0,0,0,0;nr5g,0,0,0,0,0,0", "lte,0,1,300,211;nr5g,0,1,650000,142,30,78"]) assert.deepEqual([info(off).lteCell, info(off).nrCell], [{ locked: false }, { locked: false }], off);
  });

  it("is unknown, neither locked nor refused, where it fits no layout", () => {
    for (const text of ["nr5g,1", "nr5g,1,1,78,30", "nr5g,1,1,,,,", "nr5g,1,7,650000,142,30,78", "nr5g,1,1,1,142,30,78"]) assert.equal(info(text).nrCell, null, text);
    for (const text of ["lte,1,7,300,211", "lte,1,1,x,211"]) assert.equal(info(text).lteCell, null, text);
    // The channel and the cell read, the last two items the other way round or missing
    for (const tail of ["78,30", "", "30"]) {
      const check = newCheck();
      settleCellLock(check, { ...CELL, scsKhz: 30 }, info(`nr5g,1,1,650000,142,${tail}`), "tuned");
      assert.equal(check.readback, "unknown", tail);
    }
  });
});
