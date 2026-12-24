import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answersOf, fieldsOf, reportOf } from "./helpers/answer-shapes.ts";
import { passRadioWaits } from "./helpers/radio-waits.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { createCpeFamily } from "./helpers/cpe-family.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { FIBERHOME_BASE_SA, FIBERHOME_PASSWORD, FIBERHOME_URL, fiberhomeRouter } from "./helpers/fiberhome-router.ts";
import { OPENWRT_PASSWORD, openwrtRouter } from "./helpers/openwrt-router.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "./helpers/nradio-router.ts";
import { DLINK_PASSWORD, DLINK_URL, dlinkRouter } from "./helpers/dlink-router.ts";
import { TOZED_PASSWORD, TOZED_URL, tozedRouter } from "./helpers/tozed-router.ts";
import { decoRouter } from "./helpers/tplink-deco-router.ts";
import { TPLINK_PASSWORD, TPLINK_URL, tplinkRouter } from "./helpers/tplink-router.ts";
import { ZTE_PASSWORD, zteRouter } from "./helpers/zte-goform-router.ts";
import { ZWRT_PASSWORD, zwrtRouter } from "./helpers/zte-zwrt-router.ts";
import { PINSU_PASSWORD, PINSU_URL, pinsuRouter } from "./helpers/pinsu-router.ts";

/**
 * Each brand's `answers` after its poll, its lock state and its cellular settings were read, against
 * its mock router. `answersOf` also proves, for every brand, that recording changes no request and that
 * nothing the router answered is in the report.
 */

describe("the report's answers: Pinsu", () => {
  it("shows the signal, the locks and the cellular settings, with their nesting and layouts", async () => {
    const answers = await answersOf(() => {
      const router = pinsuRouter({ wrapped: true, cellLayout: "module", hosts: [{ rt_hosts_hostname: "Phone", rt_hosts_mac: "02:00:5E:10:00:01", rt_hosts_ip: "192.168.0.2", rt_hosts_type: "wifi" }] });
      Object.assign(router.values, { mnet_operator_name: "Test Operator", mnet_sinr: "-3.5", rt_wwan_conn_info: "connected,198.51.100.42" });
      return { fetchImpl: router.mock.fetchImpl, daemon: (fetchImpl) => daemonOn("pinsu", fetchImpl, PINSU_URL, PINSU_PASSWORD, "admin") };
    }, { work: async (core) => { await core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 }); } });
    assert.deepEqual(answers.map((a) => [a.request, a.format, a.truncated]), [
      ["pinsu get_mgdb_params (signal)", "json", false],
      ["pinsu get_mgdb_params (cellular settings)", "json", false],
      ["pinsu get_mgdb_params (locks)", "json", false],
    ]);
    const shapes = fieldsOf(answers);
    for (const field of ["retcode int(1)", "data.mnet_rsrp int(2)", "data.mnet_sysmode text(3)", "data.mnet_sinr decimal(-1.1)", "data.rt_wwan_conn_info text(9),ipv4"])
      assert.ok(shapes["pinsu get_mgdb_params (signal)"]?.includes(field), field);
    assert.ok(shapes["pinsu get_mgdb_params (locks)"]?.includes("data.mnet_cell_lock_info text(3),int(1);text(4),int(1),int(1),int(6),int(3),int(2),int(2)"));
    assert.deepEqual(shapes["pinsu get_mgdb_params (cellular settings)"], ["retcode int(1)", "data.mnet_acqorder text(4)"]);
  });
});

describe("the report's answers: FiberHome", () => {
  const start = (opts: Parameters<typeof fiberhomeRouter>[0]) => () => ({
    fetchImpl: fiberhomeRouter(opts).mock.fetchImpl,
    daemon: (fetchImpl: typeof fetch) => daemonOn("fiberhome", fetchImpl, FIBERHOME_URL, FIBERHOME_PASSWORD, "admin"),
  });

  it("shows the readings, the locks, the mode and the carriers, the encrypted ones as they were read", async () => {
    const scc = [{ child_node_idx: "1", BAND: "3", DLFreq: "1850", PCI: "142" }];
    const answers = await answersOf(start({ lock: ["nodes", "single"], scc, base: { SSID: "Example Wi-Fi", IMEI: "860000000000000" } }), { known: [...Object.values(FIBERHOME_BASE_SA), "1850"] });
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), [
      "fiberhome app_get_airplane",
      "fiberhome app_get_base_info",
      "fiberhome app_get_cell_list",
      "fiberhome app_get_lockband",
      "fiberhome app_get_lockcell",
      "fiberhome app_get_network_info",
      "fiberhome get_header_info",
      "fiberhome get_value_by_xmlnode (cell lock)",
      "fiberhome get_xml_childnode_value (carriers)",
      "fiberhome get_xml_childnode_value (cell lock)",
    ]);
    for (const field of ["SSB_RSRP int(-2)", "NCGI text(20)", "DlBandWidth int(3)+unit", "PCI_NBR int(3),int(3),int(1)", "SSID private", "IMEI int(15)"])
      assert.ok(shapes["fiberhome app_get_base_info"]?.includes(field), field);
    assert.deepEqual(shapes["fiberhome app_get_network_info"], ["networkMode int(1)", "ENDC int(1)"]);
    assert.ok(shapes["fiberhome get_xml_childnode_value (carriers)"]?.includes("data[].DLFreq int(4)"));
  });

  it("shows the list of cells of a model that locks through it", async () => {
    const answers = await answersOf(start({ model: "LG6151M" }), {
      work: async (core) => {
        await core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      },
    });
    const list = fieldsOf(answers)["fiberhome app_get_cell_list"];
    assert.ok(list?.includes("enable int(1)") && list.some((field) => field.startsWith("lock_cell[].")), JSON.stringify(list));
  });
});

describe("the report's answers: NRadio", () => {
  const RUNTIME = "nradio /cgi-bin/luci/nradio/status/runtime/wan,cpe_4";
  const SCAN = "nradio /cgi-bin/luci/nradioadv/cellular/cpestatus/scaninfo";
  const OVERVIEW = "nradio /cgi-bin/luci/nradio/system/overview_status";
  const start = (opts: () => Parameters<typeof nradioRouter>[0]) => () => ({
    fetchImpl: nradioRouter(opts()).mock.fetchImpl,
    daemon: (fetchImpl: typeof fetch) => daemonOn("nradio", fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root"),
  });

  it("shows the status, the neighbours and the module's bridge, not the devices", async () => {
    const answers = await answersOf(start(() => ({})), {
      work: async (core) => {
        await core.controls.setMobileData(true);
        await core.controls.setAntennaMode("external");
      },
    });
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), ["nradio /api/device/antenna_set_type", "nradio /api/device/information", "nradio /api/dialup/mobile-dataswitch", "nradio /api/net/net-mode", RUNTIME, OVERVIEW, SCAN]);
    assert.deepEqual(shapes["nradio /api/net/net-mode"], ["NetworkMode int(2)", "NetworkBand hex(8)", "LTEBand hex(16)", "NR5GBand hex(16)"]);
    for (const field of ["cpe_4.rsrp int(-2)+unit", "cpe_4.pci 0x(2)", "cpe_4.ipaddr ipv4"]) assert.ok(shapes[RUNTIME]?.includes(field), field);
    assert.ok(shapes[SCAN]?.includes("result.neighbour[][].PCI int(3)|0x(2)"));
  });

  it("shows the cells a router with settings pages reports, not the pages", async () => {
    const answers = await answersOf(start(() => ({ pages: new NradioPages() })));
    const shapes = fieldsOf(answers);
    const cells = "nradio /cgi-bin/luci/nradio/cellular/cpestatus/info";
    assert.deepEqual(Object.keys(shapes).sort(), ["nradio /api/device/information", "nradio /api/net/net-mode", cells, RUNTIME, OVERVIEW]);
    assert.ok(shapes[cells]?.includes("result.status.EARFCN int(6)"));
  });
});

describe("the report's answers: ZTE zWRT", () => {
  it("shows the network answer with its lists, the neighbours and the counters, not the SIM card, the profiles or the devices", async () => {
    const answers = await answersOf(() => {
      const router = zwrtRouter({
        model: "MC8512",
        bandDefaults: { lte: "1,3,7,8,20,28", nr: "1,3,28,78", nsa: "78" },
        neighborResults: { lte: [{ pci: 211, earfcn: 1850, rsrp: -101 }], nr: [{ pci: 211, nr_arfcn: 650000, rsrp: "-95.5" }] },
        sim: { current_sim_slot: "1", sim_states: "sim ready", imsi: "272010000000000", pinnumber: "3" },
        apn: { mode: 1, profiles: [{ profile_id: 1, profilename: "Example", apn: "example.apn", username: "example-user", password: "example-pass", isEnable: 1 }] },
        monthLimit: { enable: 0, type: 2, value: "10737418240", ratio: 90 },
        hosts: { lan: [{ hostname: "Example-PC", mac_address: "02:00:5E:10:00:01", ip_address: "192.168.0.2" }], wifi: [] },
        operators: { rows: [{ plmn: "27201" }] },
        cpuTemp: "41",
        uptimeSec: 86425,
        sms: [],
      });
      Object.assign(router.netinfo, { lte_band_lock: "0x5,0,0", nr5g_sa_band_lock: "78" });
      return { fetchImpl: router.mock.fetchImpl, daemon: (fetchImpl) => daemonOn("zte-zwrt", fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD) };
    }, {
      // The key of the messages is made new for every session
      same: (request) => request.replace(/web_enstr\W+[\w+/=]+/, "web_enstr <key>"),
    });
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), [
      "zte-zwrt system.info",
      "zte-zwrt uci.get zwrt_common_info",
      "zte-zwrt uci.get zwrt_zte_nwinfo",
      "zte-zwrt zte_nwinfo_api.nwinfo_get_lte_nbr_contents",
      "zte-zwrt zte_nwinfo_api.nwinfo_get_netinfo",
      "zte-zwrt zte_nwinfo_api.nwinfo_get_nr5g_nbr_contents",
      "zte-zwrt zwrt_bsp.thermal.get_cpu_temp",
      "zte-zwrt zwrt_data.get_wwandst",
      "zte-zwrt zwrt_data.get_wwandst_monthlimit",
      "zte-zwrt zwrt_data.get_wwaniface",
      "zte-zwrt zwrt_mc.device.manager.get_device_info",
    ]);
    assert.ok(shapes["zte-zwrt zte_nwinfo_api.nwinfo_get_netinfo"]?.includes("lock_nr_cell int(1),int(1),int(1)"));
    assert.deepEqual(shapes["zte-zwrt zte_nwinfo_api.nwinfo_get_nr5g_nbr_contents"], ["[].pci int(3)", "[].nr_arfcn int(6)", "[].rsrp decimal(-2.1)"]);
  });
});

describe("the report's answers: OpenWrt", () => {
  const start = (opts: Parameters<typeof openwrtRouter>[0]) => () => ({
    fetchImpl: openwrtRouter(opts).mock.fetchImpl,
    daemon: (fetchImpl: typeof fetch) => daemonOn("openwrt", fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root"),
  });

  const lockKeys = (shapes: Record<string, string[]>) => Object.keys(shapes).filter((key) => /QNW(?:PREFCFG|LOCK)|QCFG|GTACT|GTCELLLOCK/.test(key)).sort();

  it("shows a Quectel module's answers by their commands, not the SIM card, the access points or the devices", async () => {
    const leases = { dhcp_leases: [{ macaddr: "02:00:5E:10:00:01", hostname: "Example-PC", ipaddr: "192.168.1.2", expires: 3600 }] };
    const shapes = fieldsOf(await answersOf(start({ qmodem: true, systemInfo: { uptime: 86425, memory: { total: 1000, free: 400 } }, leases })));
    assert.deepEqual(Object.keys(shapes).filter((key) => !lockKeys(shapes).includes(key)).sort(), [
      "openwrt AT+CFUN?",
      "openwrt AT+COPS?",
      "openwrt AT+QCAINFO",
      'openwrt AT+QENG="neighbourcell"',
      'openwrt AT+QENG="servingcell"',
      "openwrt AT+QGDNRCNT?",
      'openwrt AT+QNWCFG="nr5g_csi"',
      "openwrt AT+QRSRP",
      "openwrt AT+QTEMP",
      "openwrt system.info",
    ]);
    assert.deepEqual(shapes['openwrt AT+QENG="servingcell"'], ["+QENG text(11),text(6),text(7),text(3),int(3),int(2),hex(7),int(3),hex(4),int(6),int(2),int(2),int(-2),int(-2),int(2),int(1),int(1)", "OK empty"]);
    assert.ok(shapes['openwrt AT+QNWPREFCFG="lte_band"']?.some((field) => /^\+QNWPREFCFG text\(8\),list\(\d+\)$/.test(field)));
  });

  it("shows which settings a module of another line has", async () => {
    const unisoc = fieldsOf(await answersOf(start({ ati: "Quectel\r\nRM500U-CN\r\nRevision: 1\r\nOK", quectelLine: "unisoc", unisocOptions: { lte: "1:3:7", nr: "1:28:78" } })));
    assert.deepEqual(lockKeys(unisoc), ["common/5g", "common/lte"].map((cell) => `openwrt AT+QNWLOCK="${cell}"`).concat(['"lte_band"', '"mode_pref"', '"nr5g_band"', "?"].map((set) => `openwrt AT+QNWPREFCFG=${set}`)));
    assert.deepEqual(unisoc['openwrt AT+QNWPREFCFG="nr5g_band"'], ["+QNWPREFCFG text(9),list(3)", "OK empty"]);
    const lte = fieldsOf(await answersOf(start({ ati: "Quectel\r\nEC25\r\nRevision: 1\r\nOK", quectelLine: "lte" })));
    assert.deepEqual(lockKeys(lte), ['openwrt AT+QCFG="band"', 'openwrt AT+QCFG="nwscanmode"', 'openwrt AT+QNWLOCK="common/lte"']);
    assert.deepEqual(lte['openwrt AT+QCFG="band"'], ["+QCFG text(4),0x(3),0x(11),0x(1)", "OK empty"]);
  });

  it("shows a Fibocom module's cells, carriers and settings, one row for each layout of a line", async () => {
    const shapes = fieldsOf(await answersOf(start({ brand: "fibocom", fibocomSupported: "(17,14),(1,3),(28,78)" })));
    assert.deepEqual(Object.keys(shapes).sort(), ["openwrt AT+CFUN?", "openwrt AT+COPS?", "openwrt AT+GTACT=?", "openwrt AT+GTACT?", "openwrt AT+GTCAINFO?", "openwrt AT+GTCCINFO?", "openwrt AT+GTCELLLOCK?", "openwrt AT+MTSM=1"]);
    assert.equal(shapes["openwrt AT+GTCCINFO?"]?.filter((field) => field.startsWith("+GTCCINFO ")).length, 2);
  });
});

describe("the report's answers: Huawei", () => {
  /** Nonces, proofs, tokens, session ids and encrypted bodies are new in every session. */
  const same = (request: string) => request.replace(/[0-9A-Za-z+/=_-]{32,}/g, "<random>");
  const daemonAt = (password: string) => (fetchImpl: typeof fetch) => daemonOn("huawei", fetchImpl, "http://192.168.8.1", password);

  it("shows the H168-383's readings and settings by their paths, and not one request changes", async () => {
    const answers = await answersOf(() => {
      const cpe = createStrictCpe({ cellular: true, lan: true });
      return { fetchImpl: cpe.fetchImpl, daemon: daemonAt(cpe.password) };
    }, { same });
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), [
      "/api/device/antenna_set_type",
      "/api/device/antenna_type",
      "/api/device/basic_information",
      "/api/device/information",
      "/api/device/nbrcellinfo",
      "/api/device/ri",
      "/api/device/seccellinfo",
      "/api/device/signal",
      "/api/dialup/mobile-dataswitch",
      "/api/monitoring/month_statistics",
      "/api/monitoring/start_date",
      "/api/monitoring/status",
      "/api/monitoring/traffic-statistics",
      "/api/net/cell-info",
      "/api/net/current-plmn",
      "/api/net/net-mode",
      "/api/net/register",
      "/config/network/net-mode.xml",
    ]);
    for (const field of ["rsrq decimal(-1.1)+unit", "nrrsrp int(-2)+unit", "nrearfcn int(6)"]) assert.ok(shapes["/api/device/signal"]?.includes(field), field);
    assert.ok(shapes["/api/net/net-mode"]?.includes("LTEBand hex(18)"));
  });

  it("keeps the login's own read and an agent's look at an endpoint out", async () => {
    const cpe = createStrictCpe();
    const refused = daemonAt("not_the_router_password")(cpe.fetchImpl);
    const looked = daemonAt(cpe.password)(cpe.fetchImpl);
    try {
      await assert.rejects(refused.core.monitor.refreshTelemetry());
      assert.deepEqual(reportOf(refused.core).answers, []);
      await looked.core.monitor.probeEndpoints(["/api/net/ca-scell-info", "/api/device/signal"]);
      assert.deepEqual(reportOf(looked.core).answers, []);
    } finally {
      await refused.cleanup();
      await looked.cleanup();
    }
  });

  it("shows another HiLink model's locks as it writes them", async (t) => {
    t.after(passRadioWaits().restore);
    const answers = await answersOf(() => {
      const cpe = createCpeFamily({ login: "scram-ecc", tokenFlow: "token", model: "H165-383", endpoints: { "/api/device/signal": "<response><rsrp>-95dBm</rsrp><nrearfcn>650000</nrearfcn></response>", "/api/net/net-mode-list": "<response><LTEBandList><LTEBand><Name>LTE</Name><Value>800800C5</Value></LTEBand></LTEBandList></response>" }, sms: [], writes: { shared: { allBands: "decimal" }, cellular: { connection: { RoamAutoConnectEnable: "0" } } } });
      return { fetchImpl: cpe.fetchImpl, daemon: daemonAt(cpe.password) };
    }, { same, work: async (core) => { await core.controls.lockBands({ lteBands: [1, 3], nrBands: [28, 78] }); } });
    const shapes = fieldsOf(answers);
    assert.deepEqual(shapes["/api/net/lock-freq"]?.filter((field) => field.startsWith("nr_info.")), ["nr_info.lock_mode int(1)", "nr_info.freq_infos.freq_info.band int(2)", "nr_info.all_bands int(2),int(2)"]);
    assert.ok(shapes["/api/net/net-mode-list"]?.includes("LTEBandList.LTEBand.Value hex(8)"));
  });
});

describe("the report's answers: ZTE goform", () => {
  const start = (opts: Parameters<typeof zteRouter>[0]) => () => ({
    fetchImpl: zteRouter(opts).mock.fetchImpl,
    daemon: (fetchImpl: typeof fetch) => daemonOn("zte-goform", fetchImpl, "http://192.168.0.1", ZTE_PASSWORD),
  });

  it("shows the status, the neighbours and the locks, not the PIN, the access points, the devices or the messages", async () => {
    const answers = await answersOf(start({
      sim: true,
      sms: [],
      stations: { lan: [{ hostname: "Example-PC", mac_addr: "02:00:5E:10:00:01", ip_addr: "192.168.0.2" }], wifi: [] },
      apn: { profiles: ["Example($)example.apn($)auto"] },
      values: { lte_multi_ca_scell_info: "0,211,0,3,1850,20;", lte_multi_ca_scell_sig_info: "-95.5,-10.5,12.0,-70.0,0,0;", neighbor_cell_info: "1850,211,-10,-95,-70;", ppp_username: "example-user" },
    }));
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), ["locks", "locks (NSA)", "lte_multi_ca_scell_sig_info", "neighbours", "status", "telemetry"].map((read) => `zte-goform ${read}`));
    assert.ok(shapes["zte-goform telemetry"]?.includes("lte_multi_ca_scell_info int(1),int(3),int(1),int(1),int(4),int(2);empty"));
    assert.ok(shapes["zte-goform neighbours"]?.includes("neighbor_cell_info int(4),int(3),int(-2),int(-2),int(-2);empty"));
    assert.ok(shapes["zte-goform locks"]?.includes("lte_band_lock 0x(12)"));
    for (const field of ["pin_status private", "pinnumber private", "m_ssid_enable private"]) assert.ok(shapes["zte-goform status"]?.includes(field), field);
  });

  it("shows an F50-type router's own block, also when it comes as text", async () => {
    const answers = await answersOf(start({ model: "MU300", hw: "MU300HW1.0", values: { network_information: '{"rsrp":"-95","pci":"142"}' } }));
    const shapes = fieldsOf(answers);
    assert.deepEqual(shapes["zte-goform network_information"], ["network_information{}.rsrp int(-2)", "network_information{}.pci int(3)"]);
    assert.ok(shapes["zte-goform telemetry"] && shapes["zte-goform locked_cell_info"]);
  });
});

describe("the report's answers: Tozed", () => {
  it("shows the readings, the locks and the mode by their commands, not the tokens, the messages or a USSD answer", async () => {
    const answers = await answersOf(() => ({
      fetchImpl: tozedRouter({ nrBandField: true, ussd: { answer: "Balance ready" } }).mock.fetchImpl,
      daemon: (fetchImpl) => daemonOn("tozed", fetchImpl, TOZED_URL, TOZED_PASSWORD, "admin"),
    }), {
      work: async (core) => {
        await core.controls.sendUssd({ kind: "send", code: "*100#" }, { confirm: true });
      },
    });
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), [113, 160, 161, 205, 207, 218, 282].map((cmd) => `tozed cmd ${cmd}`));
    assert.ok(shapes["tozed cmd 282"]?.includes("nr_info int(6),int(3),int(-2),int(-2),int(2);text(3)"));
    for (const field of ["RSRP_5G int(-2)", "bandwidth_5g int(3)+unit"]) assert.ok(shapes["tozed cmd 205"]?.includes(field), field);
  });
});

describe("the report's answers: D-Link", () => {
  it("shows the page's panels, not the devices, the access point or the messages", async () => {
    const answers = await answersOf(() => ({
      fetchImpl: dlinkRouter().mock.fetchImpl,
      daemon: (fetchImpl) => daemonOn("dlink", fetchImpl, DLINK_URL, DLINK_PASSWORD, "admin"),
    }));
    const shapes = fieldsOf(answers);
    assert.deepEqual(Object.keys(shapes).sort(), ["about_sys", "get_networkserviceinfo", "nw_usage", "up_5s"].map((panel) => `dlink DynUpdate=${panel}`));
    for (const field of ["bm_currentBand int(3)", "earfcn int(3)", "rsrp int(-2)"]) assert.ok(shapes["dlink DynUpdate=get_networkserviceinfo"]?.includes(field), field);
  });
});

describe("the report's answers: TP-Link", () => {
  const start = (router: () => { mock: { fetchImpl: typeof fetch } }) => () => ({
    fetchImpl: router().mock.fetchImpl,
    daemon: (fetchImpl: typeof fetch) => daemonOn("tplink", fetchImpl, TPLINK_URL, TPLINK_PASSWORD),
  });
  /** What the router answers is encrypted on the wire: what its stand-in holds, to look for in the report. */
  const known = ["860000000000000", "27201", "10001", "134217758", "300", "1850", "650000", "211", "142", "internet", "198.51.100.42", "02:00:5E:10:00:01", "Three", "DemoBank"];
  /** The session's key is new, and with it every encrypted body. */
  const same = (request: string) => request.replace(/[0-9A-Za-z+/=%_-]{32,}/g, "<random>");

  it("shows the MR form's decrypted objects, not the SIM lock, the access points, the devices or the messages", async () => {
    const shapes = fieldsOf(await answersOf(start(() => tplinkRouter({ form: "mr" })), { known, same }));
    assert.deepEqual(Object.keys(shapes).sort(), ["IGD_DEV_INFO", "LTE_CELL_LOCK", "LTE_NET_STATUS", "LTE_WAN_CFG", "WAN_LTE_INTF_CFG", "WAN_LTE_LINK_CFG"].map((oid) => `tplink ${oid}`));
    for (const field of ["rfInfoRsrp int(-2)", "rfInfoSnr int(3)"]) assert.ok(shapes["tplink LTE_NET_STATUS"]?.includes(field), field);
    // The settings whole, though the poll after it asks for one attribute of them
    assert.ok(shapes["tplink LTE_WAN_CFG"]?.includes("bandSelectedMaskL int(1)"));
  });

  it("shows the EX form's decrypted objects, a list's instances under one path", async () => {
    const shapes = fieldsOf(await answersOf(start(() => tplinkRouter({ form: "ex" })), { known, same, work: (core) => core.monitor.refreshTelemetry({ ignoreCooldown: true }).then(() => undefined) }));
    const objects = ["DEV_INFO", "LTE_4G_CELL_LOCK", "LTE_5G_CELL_LOCK", "LTE_BAND_SEARCH", "LTE_LINK_CFG", "LTE_NETWORK_SEARCH", "LTE_NET_STATUS", "LTE_SERVING_CELL_INFO", "LTE_WAN_CFG", "XTP_LTE_INTF_CFG"];
    assert.deepEqual(Object.keys(shapes).sort(), objects.map((oid) => `tplink DEV2_${oid}`));
    assert.ok(shapes["tplink DEV2_LTE_SERVING_CELL_INFO"]?.includes("[].ARFCN int(3)|int(4)|int(6)"));
    assert.ok(shapes["tplink DEV2_LTE_WAN_CFG"]?.includes("networkPreferredModeSelected text(12)"));
  });

  it("shows a Deco's modem readings alone", async () => {
    const shapes = fieldsOf(await answersOf(start(() => decoRouter()), { known, same }));
    assert.deepEqual(Object.keys(shapes), ["tplink deco network internet"]);
    for (const field of ["mobile_cpe.rsrp int(-2)", "mobile_cpe.snr decimal(1.1)"]) assert.ok(shapes["tplink deco network internet"]?.includes(field), field);
  });
});
