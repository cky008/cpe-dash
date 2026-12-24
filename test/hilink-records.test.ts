import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { type GlobalTelemetrySnapshot, isObservedCellTarget } from "../src/cpe-domain.ts";
import { type WriteCheck, newWriteCheck } from "../src/device-access.ts";
import { fetchGlobalTelemetry, fetchRouterSettings, hilinkRouterStatus } from "../src/drivers/huawei/requests.ts";
import { antennaCodes } from "../src/drivers/huawei/antenna-codes.ts";
import { parseLockFreq } from "../src/drivers/huawei/band-lock.ts";
import { unverifiedModeSettings, unverifiedNetworkMode } from "../src/drivers/huawei/mode-forms.ts";
import { checkedAntennaMode, checkedCellLock, checkedLockFreqUnlock, hilinkLockBands } from "../src/drivers/huawei/shared-writes.ts";
import { bindFormMemory } from "../src/drivers/write-forms.ts";
import { combinationOf, measuredCarrierCount, measuredMode } from "../src/history-period.ts";
import { type EphemeralCpeSession, HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { genericBandLock, genericNetworkMode } from "../src/protocols/hilink/generic-writes.ts";
import { parseNumberWithUnit, parseRfSignalSnapshot } from "../src/protocols/hilink/parsers.ts";
import { CPE_ERROR_DESCRIPTIONS } from "../src/session-errors.ts";
import { type CpeFamilyOptions, type FamilyWrites, blockNetwork, createCpeFamily } from "./helpers/cpe-family.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { passRadioWaits } from "./helpers/radio-waits.ts";

/**
 * How HiLink routers other than the H168-383 answer and take requests, after public records (none of it
 * tried by FengSui on a real router). The mocks answer in the forms on record; every value is a placeholder.
 */

const strip = (xml: string): string => xml.replace(/^<\?xml[^>]*\?>/, "");

function router(model: string, extra: Partial<CpeFamilyOptions> = {}) {
  const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, ...extra });
  const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl, requestTimeoutMs: 2000 });
  const session = async <T>(fn: (s: EphemeralCpeSession) => Promise<T>): Promise<T> => (await client.withSession(fn)) as T;
  const posts = (): Array<{ path: string; body: string }> => cpe.stats.writes.map((w) => ({ path: w.path, body: strip(w.body) }));
  return { cpe, session, posts };
}

let restore: () => void;
let radio: ReturnType<typeof passRadioWaits>;
before(() => {
  restore = blockNetwork();
  radio = passRadioWaits();
});
after(() => {
  radio.restore();
  restore();
});

const signal = (tags: Record<string, string>): string => `<response>${Object.entries(tags).map(([tag, value]) => `<${tag}>${value}</${tag}>`).join("")}</response>`;
const plmn = (rat: string): string => `<response><Rat>${rat}</Rat></response>`;
/** An H122-373 on NSA: a plain 4G band, a 5G channel and PCI, no 5G band anywhere. */
const NSA = {
  band: "3", earfcn: "DL:1850 UL:19850", pci: "211", rsrp: "-90dBm", rsrq: "-10dB", sinr: "12dB", dlbandwidth: "20MHz",
  nrearfcn: "DL:650000 UL:650000", scc_pci: "0x8E", nrrsrp: "-95dBm", nrrsrq: "-11dB", nrsinr: "15dB", nrdlbandwidth: "60MHz",
};

describe("HiLink records: the serving band as a plain number", () => {
  it("reads it as an LTE band, so the history names the cell and a lock on it is known", () => {
    const rf = parseRfSignalSnapshot({ signalXml: signal({ band: "3", earfcn: "DL:1850 UL:19850", pci: "211", rsrp: "-90dBm" }), plmnXml: plmn("7") });
    assert.equal(rf.pccBand, "B3");
    assert.deepEqual([measuredMode(rf), combinationOf(rf)], ["LTE", "B3@1850#211"]);
    const seen = { rf } as unknown as GlobalTelemetrySnapshot;
    assert.equal(isObservedCellTarget({ rat: "LTE", band: 3, arfcn: 1850, pci: 211 }, seen, null), true);
  });

  it("keeps bandInfo and the carrier text ahead of it", () => {
    assert.equal(parseRfSignalSnapshot({ signalXml: signal({ band: "3", bandInfo: "B1" }), plmnXml: plmn("7") }).pccBand, "B1");
    assert.equal(parseRfSignalSnapshot({ signalXml: signal({ band: "20MHz@300(B1)" }), plmnXml: plmn("7") }).pccBand, "B1");
  });

  it("leaves the band out where the number may not be an LTE band", () => {
    for (const [band, rat, earfcn] of [["78", "12", "DL:650000 UL:650000"], ["78", "SA", ""], ["1", "2", ""], ["0", "7", "DL:300 UL:18300"], ["", "7", ""], ["1234", "7", ""]] as const) {
      assert.equal(parseRfSignalSnapshot({ signalXml: signal({ band, earfcn }), plmnXml: plmn(rat) }).pccBand, "", `${band} on ${rat}`);
    }
    assert.equal(parseRfSignalSnapshot({ signalXml: signal({ band: "1", earfcn: "DL:300 UL:18300" }), plmnXml: plmn("12") }).pccBand, "B1", "the channel beside it settles it");
  });
});

describe("HiLink records: the 5G leg of an NSA link", () => {
  const read = (tags: Record<string, string>, extra: { secCellXml?: string; nrLegFromSignal?: boolean } = {}) =>
    parseRfSignalSnapshot({ signalXml: signal(tags), plmnXml: plmn("7"), nrLegFromSignal: true, ...extra });

  it("takes the PCI from scc_pci and the band from the channel, both bands where two share it", () => {
    const rf = read(NSA);
    assert.deepEqual(rf.nrScc, [{ rat: "NR", arfcn: 650000, band: "N77 / N78", bandwidthMhz: 60, pci: 142, rsrpDbm: -95, rsrqDb: -11, rssiDbm: null, sinrDb: 15 }]);
    assert.deepEqual([measuredMode(rf), measuredCarrierCount(rf, "NSA"), rf.totalAggregatedBandwidthMhz], ["NSA", 2, 80]);
    assert.equal(combinationOf(rf), null, "two possible bands name no cell in the history");
    assert.equal(read({ ...NSA, nrearfcn: "DL:670000 UL:670000" }).nrScc[0]?.band, "N77", "a channel only one band has");
  });

  it("reads scc_pci in decimal, and nothing from an empty or impossible one", () => {
    assert.equal(read({ ...NSA, scc_pci: "142" }).nrScc[0]?.pci, 142);
    for (const scc_pci of ["", "0xFFFF", "1008", "-1", "none"]) assert.equal(read({ ...NSA, scc_pci }).nrScc[0]?.pci, null, scc_pci);
  });

  it("does not take the PCI of a listed 4G carrier for the 5G one", () => {
    const secCellXml = "<response><lteseccell_list>300,B1,20MHz,142,-92dBm,-11dB,-60dBm,9dB;</lteseccell_list><nrseccell_list></nrseccell_list></response>";
    assert.equal(read(NSA, { secCellXml }).nrScc[0]?.pci, null);
  });

  it("adds nothing without 5G readings, on 4G's own channel, on SA, or when the router lists its 5G cells", () => {
    assert.deepEqual(read({ ...NSA, nrrsrp: "", nrrsrq: "", nrsinr: "" }).nrScc, []);
    assert.deepEqual(read({ ...NSA, nrearfcn: "DL:1850 UL:19850" }).nrScc, []);
    assert.deepEqual(read({ ...NSA, nrearfcn: "" }).nrScc, []);
    assert.deepEqual(parseRfSignalSnapshot({ signalXml: signal({ ...NSA, bandInfo: "N78" }), plmnXml: plmn("SA"), nrLegFromSignal: true }).nrScc, []);
    const secCellXml = "<response><lteseccell_list></lteseccell_list><nrseccell_list>650000,N78,100MHz,211,-92dBm,-11dB,-60dBm,9dB;</nrseccell_list></response>";
    assert.deepEqual(read(NSA, { secCellXml }).nrScc.map((c) => [c.band, c.pci]), [["N78", 211]]);
  });

  it("on a router with carrier text, uses scc_pci only when 5G is the one secondary carrier", () => {
    const text = { ...NSA, bandInfo: "B3", scc_pci: "142" };
    assert.deepEqual(read({ ...text, band: "20MHz@1850(B3) + 100MHz@650000(N78)" }).nrScc.map((c) => [c.band, c.arfcn, c.bandwidthMhz, c.pci]), [["N78", 650000, 100, 142]]);
    assert.deepEqual(read({ ...text, band: "20MHz@1850(B3) + 20MHz@300(B1) + 100MHz@650000(N78)" }).nrScc, []);
  });

  it("is read from an H122-373, never on the H165-383", async () => {
    const endpoints = { "/api/device/signal": signal(NSA), "/api/net/current-plmn": plmn("7"), "/api/monitoring/traffic-statistics": "<response></response>", "/api/monitoring/month_statistics": "<response></response>" };
    const legs = async (model: string, tolerant: boolean) => (await router(model, { endpoints }).session((s) => fetchGlobalTelemetry(s, { tolerant }))).rf.nrScc.map((c) => c.pci);
    assert.deepEqual(await legs("H122-373", true), [142]);
    assert.deepEqual(await legs("H165-383", true), []);
    assert.deepEqual(await legs("H168-383", false), []);
  });
});

describe("HiLink records: signal values", () => {
  it("leaves a CQI outside 0 to 15 empty", () => {
    const cqi = (cqi0: string, cqi1: string, nrcqi0: string, nrcqi1: string) => {
      const rf = parseRfSignalSnapshot({ signalXml: signal({ cqi0, cqi1, nrcqi0, nrcqi1 }) });
      return [rf.lteCqi0, rf.lteCqi1, rf.nrCqi0, rf.nrCqi1];
    };
    assert.deepEqual(cqi("11", "127", "32639", "32639"), [11, null, null, null]);
    assert.deepEqual(cqi("0", "15", "16", "-1"), [0, 15, null, null]);
  });

  it("reads the number behind >= and <=, also as the router escapes them", () => {
    assert.deepEqual([">=-51dBm", "<=-113dBm", "> 30dB", "<-20dB", "-88dBm", ">=", "--"].map(parseNumberWithUnit), [-51, -113, 30, -20, -88, null, null]);
    assert.equal(parseRfSignalSnapshot({ signalXml: signal({ rssi: "&gt;=-51dBm" }) }).lteRssiDbm, -51);
  });

  it("reads a bandwidth in KHz as MHz", () => {
    const rf = parseRfSignalSnapshot({
      signalXml: signal({ dlbandwidth: "1400KHz", ulbandwidth: "1400KHz" }),
      secCellXml: "<response><lteseccell_list>300,B1,1400KHz,142,-92dBm,-11dB,-60dBm,9dB;</lteseccell_list></response>",
    });
    assert.deepEqual([rf.lteDlBandwidthMhz, rf.lteUlBandwidthMhz, rf.lteScc[0]?.bandwidthMhz, rf.totalAggregatedBandwidthMhz], [1.4, 1.4, 1.4, 2.8]);
  });
});

describe("HiLink records: battery and error text", () => {
  it("prefers BatteryPercent from 1 to 100, else the bars", () => {
    const percent = (tags: Record<string, string>) => hilinkRouterStatus(signal({ BatteryStatus: "0", ...tags }))?.battery?.percent ?? null;
    assert.equal(percent({ BatteryLevel: "3", BatteryPercent: "62" }), 62);
    for (const BatteryPercent of ["", "0", "101", "x"]) assert.equal(percent({ BatteryLevel: "3", BatteryPercent }), 75, BatteryPercent);
    assert.equal(percent({ BatteryLevel: "", BatteryPercent: "40" }), 40);
    assert.equal(percent({ BatteryLevel: "0", BatteryPercent: "0" }), null);
  });

  it("explains 108005 as too many sessions", () => {
    assert.match(CPE_ERROR_DESCRIPTIONS["108005"] ?? "", /会话过多 \(Too many sessions/);
  });
});

describe("HiLink records: antenna numbers", () => {
  const SETTINGS = {
    "/api/security/upnp": "<response><UpnpStatus>1</UpnpStatus></response>",
    "/api/security/dmz": "<response><DmzStatus>0</DmzStatus><DmzIPAddress></DmzIPAddress></response>",
    "/api/security/nat": "<response><NATType>1</NATType></response>",
    "/api/security/bridgemode": "<response><bridgemode>0</bridgemode></response>",
    "/api/wlan/wlandbho": '{"MloEnable":false,"DbhoEnable":false}',
    "/api/dialup/mobile-dataswitch": "<response><dataswitch>1</dataswitch></response>",
  };
  const shown = async (model: string, code: string): Promise<string> => {
    const { session } = router(model, {
      writes: { shared: {} },
      endpoints: { ...SETTINGS, "/api/device/antenna_set_type": `<response><antennasettype>${code}</antennasettype></response>`, "/api/device/antenna_type": "<response></response>" },
    });
    // The shared mock answers the antenna itself: ask the reader with the code under test
    return await session(async (s) => {
      const get = s.get.bind(s);
      s.get = async (path, ...rest) => (path === "/api/device/antenna_set_type" ? `<response><antennasettype>${code}</antennasettype></response>` : await get(path, ...rest));
      return (await fetchRouterSettings(s, antennaCodes(model))).antenna.mode;
    });
  };

  it("shows 3 as mixed, and swaps internal and external on the four models that number them so", async () => {
    assert.equal(await shown("B535-232", "3"), "hybrid");
    assert.deepEqual([await shown("B535-232", "1"), await shown("B535-232", "2")], ["internal", "external"]);
    for (const model of ["B311-221", "B312-926", "B525s-65a", "B618s-22d"]) {
      assert.deepEqual([await shown(model, "0"), await shown(model, "1"), await shown(model, "2")], ["auto", "external", "internal"], model);
    }
    for (const model of ["B311-521", "B525s-23a", "B618s-65d", "H165-383", "H168-383", null]) assert.equal(antennaCodes(model).internal, "1", String(model));
  });

  it("writes and checks the number of the model", async () => {
    for (const [model, internal, external] of [["B311-221", "2", "1"], ["B535-232", "1", "2"]] as const) {
      const { session, posts, cpe } = router(model, { writes: { shared: {} } });
      const codes = antennaCodes(model);
      assert.equal((await session((s) => checkedAntennaMode(s, newWriteCheck(), "internal", codes))).rawCode, Number(internal));
      await session((s) => checkedAntennaMode(s, newWriteCheck(), "external", codes));
      assert.deepEqual(posts().map((p) => p.body), [internal, external].map((code) => `<request><antennasettype>${code}</antennasettype></request>`));
      assert.equal(cpe.settings.antenna(), external);
    }
  });
});

const NET_MODE = "/api/net/net-mode";
const LOCK_FREQ = "/api/net/lock-freq";
const bodiesOf = (posts: Array<{ path: string; body: string }>): string[] => posts.map((p) => p.body.replace(/^<request>|<\/request>$/g, ""));
const tried = (check: WriteCheck): string[] => (check.forms ?? []).map((a) => `${a.form}:${a.result}:${a.code ?? ""}`);
const ACCESS = "<response><AccessList><Access>00</Access><Access>03</Access><Access>08</Access></AccessList></response>";

describe("HiLink records: a net-mode write answered with an error code", () => {
  const CLASSIC = "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>800800C5</LTEBand></response>";
  /** Answers every net-mode write with `code`; the change shows after `slow` more reads (`null`: never). */
  const late = (code: string | true, slow: number | null, change: Record<string, string>) => {
    let left = -1;
    const cpe = createCpeFamily({
      login: "sha256", tokenFlow: "token", model: "H122-373",
      endpoints: { "/api/net/net-mode-list": ACCESS, [NET_MODE]: CLASSIC },
      writes: { modelWrite: (p) => (p === NET_MODE ? ((left = slow ?? -1), code) : undefined) },
    });
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, requestTimeoutMs: 2000, fetchImpl: async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === NET_MODE && (init?.method ?? "GET") === "GET" && cpe.stats.writes.length > 0 && left >= 0 && left-- === 0) Object.assign(cpe.settings.netMode, change);
      return await cpe.fetchImpl(input, init);
    } });
    return { cpe, session: async <T>(fn: (s: EphemeralCpeSession) => Promise<T>): Promise<T> => (await client.withSession(fn)) as T };
  };

  it("counts a lock that shows some seconds after -1 or 100006, and sends it once", async () => {
    for (const code of ["-1", "100006"]) {
      const { cpe, session } = late(code, 3, { LTEBand: "5" });
      const check = newWriteCheck();
      radio.waits.length = 0;
      assert.deepEqual((await session((s) => genericBandLock(s, check, [1, 3], [1, 3, 7]))).bands, [1, 3]);
      assert.deepEqual([check.readback, cpe.stats.writes.length, radio.waits], ["match", 1, [5000, 5000, 5000]], code);
    }
  });

  it("reads again when an accepted lock does not show at once", async () => {
    const { cpe, session } = late(true, 2, { LTEBand: "5" });
    const check = newWriteCheck();
    await session((s) => genericBandLock(s, check, [1, 3], [1, 3, 7]));
    assert.deepEqual([check.readback, cpe.stats.writes.length], ["match", 1]);
  });

  it("counts a network mode the same way", async () => {
    const { cpe, session } = late("100006", 1, { NetworkMode: "03" });
    const check = newWriteCheck();
    assert.equal(await session((s) => genericNetworkMode(s, check, "lte")), "auto");
    assert.deepEqual([check.readback, cpe.stats.writes.length], ["match", 1]);
  });

  it("throws the router's own code once the setting still reads as before, and any other code at once", async () => {
    const kept = late("-1", null, {});
    radio.waits.length = 0;
    await assert.rejects(kept.session((s) => genericBandLock(s, newWriteCheck(), [1, 3], [1, 3, 7])), /CPE -1/);
    await assert.rejects(kept.session((s) => genericNetworkMode(s, newWriteCheck(), "lte")), /CPE -1/);
    assert.deepEqual([kept.cpe.stats.writes.length, radio.waits.length], [2, 8]);
    radio.waits.length = 0;
    await assert.rejects(late("100003", null, {}).session((s) => genericBandLock(s, newWriteCheck(), [1, 3], [1, 3, 7])), /100003/);
    assert.deepEqual(radio.waits, []);
  });
});

describe("HiLink records: network mode forms on a router with networkOption", () => {
  const MODE = "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>800800C5</LTEBand><networkOption>2</networkOption><LTEBandOption>0</LTEBandOption></response>";
  const OPTION = "<NetworkMode>03</NetworkMode><LTEBandOption>0</LTEBandOption>";
  const BANDS = "<NetworkMode>03</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>800800C5</LTEBand>";
  const BOTH = `${BANDS}<networkOption>2</networkOption>`;
  const NONE = "<config></config>";
  /** A router that takes only the forms `takes` names, by their exact fields. */
  const picky = (takes: (body: string, netMode: Record<string, string>) => true | string, model = "H138-380", config = NONE) => {
    const writes: FamilyWrites = { modelWrite: (p, xml, netMode) => (p === NET_MODE ? takes(strip(xml).replace(/^<request>|<\/request>$/g, ""), netMode) : undefined) };
    return { model, endpoints: { "/api/net/net-mode-list": ACCESS, [NET_MODE]: MODE, "/config/network/net-mode.xml": config }, writes };
  };
  const only = (form: string, code = "-1") => (body: string, netMode: Record<string, string>): true | string => {
    if (body !== form) return code;
    netMode.NetworkMode = "03";
    return true;
  };
  const run = async (options: ReturnType<typeof picky>, mode: "lte" | "nr_sa" | "nr_nsa" | "gsm" = "lte", known?: string) => {
    const fx = router(options.model, options);
    const check = newWriteCheck();
    const took: string[] = [];
    bindFormMemory(check, { known: () => known ?? null, took: (kind, form) => took.push(`${kind}:${form}`) });
    const done = fx.session((s) => unverifiedNetworkMode(s, check, mode, options.model));
    return { ...fx, check, took, done };
  };

  it("offers what net-mode-list names where the page lists nothing, and keeps the page's list where it does", async () => {
    const read = async (config: string) => await router("H138-380", picky(() => true, "H138-380", config)).session((s) => unverifiedModeSettings(s));
    assert.deepEqual(await read(NONE), { current: "auto", options: ["auto", "nr_sa", "lte"] });
    assert.deepEqual(await read("<config><net_mode_list>1;2</net_mode_list></config>"), { current: "auto", options: ["nr_nsa", "auto"] });
  });

  it("sends one request to a router that takes the first form", async () => {
    const fx = await run(picky(only(OPTION)));
    assert.equal(await fx.done, "auto");
    assert.deepEqual([bodiesOf(fx.posts()), tried(fx.check), fx.check.readback, fx.took], [[OPTION], ["option:applied:"], "match", ["net-mode:option"]]);
  });

  it("follows a refused form with the next one, the bands sent back as read", async () => {
    const fx = await run(picky(only(BANDS)));
    await fx.done;
    assert.deepEqual([bodiesOf(fx.posts()), tried(fx.check), fx.check.endpoints], [[OPTION, BANDS], ["option:refused:-1", "bands:applied:"], [NET_MODE]]);
    const third = await run(picky(only(BOTH)));
    await third.done;
    assert.deepEqual(bodiesOf(third.posts()), [OPTION, BANDS, BOTH]);
  });

  it("starts with the band form on the H122-373, and with the form remembered for the model", async () => {
    const h122 = await run(picky(only(BANDS), "H122-373"));
    await h122.done;
    assert.deepEqual(bodiesOf(h122.posts()), [BANDS]);
    const known = await run(picky(only(BOTH)), "lte", "bands-option");
    await known.done;
    assert.deepEqual(bodiesOf(known.posts()), [BOTH]);
  });

  it("names the forms when every one was refused, and writes nothing back", async () => {
    const fx = await run(picky(() => "-1"));
    await assert.rejects(fx.done, /CPE -1.*forms tried: .*option.*bands.*bands-option/);
    assert.equal(fx.posts().length, 3);
  });

  it("puts the mode from before back once when a form left another one", async () => {
    let writes = 0;
    const fx = await run(picky((body, netMode) => {
      writes += 1;
      if (writes <= 3) netMode.networkOption = "0";
      else if (body === "<NetworkMode>00</NetworkMode><networkOption>2</networkOption>") netMode.networkOption = "2";
      return true;
    }));
    await fx.done;
    assert.deepEqual([fx.posts().length, fx.check.readback, tried(fx.check).at(-1), fx.cpe.settings.netMode.networkOption], [4, "mismatch", "restore:applied:", "2"]);
  });

  it("writes 5G only as 08 without the page's list, can go back to a mode read before, and refuses the rest unsent", async () => {
    const take = (body: string, netMode: Record<string, string>): true => {
      for (const [, tag, value] of body.matchAll(/<(\w+)>(\w+)</g)) netMode[tag ?? ""] = value ?? "";
      return true;
    };
    const sa = await run(picky(take), "nr_sa");
    await sa.done;
    assert.deepEqual(bodiesOf(sa.posts()), ["<NetworkMode>08</NetworkMode><networkOption>1</networkOption>"]);
    const nsa = await run(picky(take), "nr_nsa");
    await nsa.done;
    assert.deepEqual(bodiesOf(nsa.posts()), ["<NetworkMode>00</NetworkMode><networkOption>0</networkOption>"]);
    const gsm = await run(picky(take), "gsm");
    await assert.rejects(gsm.done, /offers no "gsm" network mode \(it offers auto, nr_sa, lte\)/);
    const listed = await run(picky(take, "H138-380", "<config><net_mode_list>2</net_mode_list></config>"));
    await assert.rejects(listed.done, /it offers auto\)/);
    assert.deepEqual([gsm.posts(), listed.posts()], [[], []]);
  });

  /** Stores every field a form carries, as a router that takes them all would. */
  const store = (body: string, netMode: Record<string, string>): void => {
    for (const [, tag, value] of body.matchAll(/<(\w+)>(\w+)</g)) if (tag !== undefined && value !== undefined) netMode[tag] = value;
  };

  it("writes nothing back on the way back from a mode that cut the connection", async () => {
    let stale = false;
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", ...picky((body, netMode) => {
      store(body, netMode);
      // On the way back the router takes the mode and keeps another option, whatever the form
      if (stale) netMode.networkOption = "0";
      return true;
    }) });
    const fx = daemonOn("huawei", cpe.fetchImpl, "http://192.168.8.1", cpe.password);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      const change = fx.linkChanges.at(-1)?.change;
      assert.ok(change);
      stale = true;
      cpe.setConnectionStatus("902");
      const sent = cpe.stats.writes.length;
      await fx.core.controls.revertLinkChange(change);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.forms?.map((a) => `${a.form}:${a.result}`), record?.readback], [["option:differs", "bands:differs", "bands-option:differs"], "mismatch"]);
      assert.deepEqual(cpe.stats.writes.slice(sent).map((w) => /<NetworkMode>(\d+)</.exec(w.body)?.[1]), ["00", "00", "00"], "4G only, which cut the connection, is not written again");
      assert.equal(cpe.settings.netMode.NetworkMode, "00");
    } finally {
      await fx.cleanup();
    }
  });

  it("sends no further form once the owner switched the write off", async () => {
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", ...picky((body, netMode) => {
      if (!body.includes("<NetworkBand>")) {
        fx.core.scheduler.device.setDisabledWrites([{ model: "H138-380", feature: "networkMode" }]);
        return "-1";
      }
      store(body, netMode);
      return true;
    }) });
    const fx = daemonOn("huawei", cpe.fetchImpl, "http://192.168.8.1", cpe.password);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true }), /Write permission changed/);
      assert.deepEqual([cpe.stats.writes.map((w) => strip(w.body)), cpe.settings.netMode.NetworkMode], [[`<request>${OPTION}</request>`], "00"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("stops while one more form and the write-back still fit the two minutes a mode write has", async () => {
    // Each request takes 15 s to be answered, on a clock the test turns; each form then waits its 15 s
    const realNow = Date.now;
    radio.waits.length = 0;
    let answered = 0;
    const waited = (): number => radio.waits.reduce((sum, ms) => sum + ms, 0);
    const clock = mock.method(Date, "now", () => realNow() + waited() + answered * 15_000);
    const check = newWriteCheck();
    try {
      const fx = router("H138-380", picky((_body, netMode) => {
        answered += 1;
        netMode.networkOption = "0";
        return true;
      }));
      await fx.session((s) => unverifiedNetworkMode(s, check, "lte", "H138-380"));
    } finally {
      clock.mock.restore();
    }
    // 30 s a form: a second one still fits; after two, a third and the write-back would end past 100 s
    assert.deepEqual(tried(check), ["option:differs:", "bands:differs:", "restore:differs:"]);
  });

  it("records the forms through the daemon and starts with the one that took; the H165-383 and H168-383 keep their own", async () => {
    const options = picky((body, netMode) => {
      const lte = body.startsWith(BANDS.slice(0, 31));
      if (!body.includes("<NetworkBand>") || body.includes("networkOption")) return "-1";
      netMode.NetworkMode = lte ? "03" : "00";
      return true;
    });
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", ...options });
    const fx = daemonOn("huawei", cpe.fetchImpl, "http://192.168.8.1", cpe.password);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((a) => `${a.form}:${a.result}`), ["option:refused", "bands:applied"]);
      await fx.core.controls.setNetworkMode("auto", { confirm: true });
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((a) => `${a.form}:${a.result}`), ["bands:applied"]);
      assert.equal(cpe.stats.writes.length, 3);
    } finally {
      await fx.cleanup();
    }
    const h165 = createCpeFamily({ login: "sha256", tokenFlow: "token", ...picky(() => "-1", "H165-383"), firmware: "4.4.0.1(H1600SP1C983)" });
    const own = daemonOn("huawei", h165.fetchImpl, "http://192.168.8.1", h165.password);
    try {
      assert.ok(await own.core.monitor.identifyDevice());
      await assert.rejects(own.core.controls.setNetworkMode("lte", { confirm: true }));
      assert.deepEqual(h165.stats.writes.map((w) => strip(w.body)), [`<request>${BOTH}</request>`], "its one verified form");
    } finally {
      await own.cleanup();
    }
  });
});

describe("HiLink records: a 4G cell lock with an idle 5G side", () => {
  const CELL = { rat: "LTE" as const, band: 3, arfcn: 1850, pci: 142 };
  const bands = hilinkLockBands([1, 3, 7], undefined, { forms: ["mask", "decimal"] });
  const needsBoth = (shared: { lockFreq?: "both" | "lte" } = {}): Partial<CpeFamilyOptions> => ({
    writes: { shared, modelWrite: (p, xml) => (p === LOCK_FREQ && !xml.includes("<nr_info>") ? "-1" : undefined) },
  });

  it("goes out last, after both forms of all_bands", async () => {
    const { session, posts, cpe } = router("H138-380", needsBoth());
    const check = newWriteCheck();
    await session((s) => checkedCellLock(s, check, CELL, bands));
    assert.deepEqual([tried(check), check.readback], [["mask:refused:-1", "decimal:refused:-1", "decimal-both:applied:"], "match"]);
    assert.match(posts().at(-1)?.body ?? "", /<all_bands>3<\/all_bands><\/lte_info><nr_info><lock_mode>0<\/lock_mode><freq_infos><\/freq_infos><all_bands><\/all_bands><\/nr_info>/);
    assert.deepEqual(cpe.settings.lockFreq.lte.entries, [{ band: 3, freq: 1850, pci: 142 }]);
  });

  it("still goes out when the first two forms each waited their full time", async () => {
    const { session, cpe } = router("H138-380", needsBoth());
    const realNow = Date.now;
    radio.waits.length = 0;
    const waited = (): number => radio.waits.reduce((sum, ms) => sum + ms, 0);
    const clock = mock.method(Date, "now", () => realNow() + waited());
    const check = newWriteCheck();
    try {
      await session((s) => checkedCellLock(s, check, CELL, bands));
    } finally {
      clock.mock.restore();
    }
    assert.deepEqual(tried(check), ["mask:refused:-1", "decimal:refused:-1", "decimal-both:applied:"]);
    assert.ok(waited() > 20_000, "two refused forms wait longer than the limit a lock with two forms has");
    assert.deepEqual(cpe.settings.lockFreq.lte.entries, [{ band: 3, freq: 1850, pci: 142 }]);
  });

  it("is remembered on its own, and is never sent where a 5G lock is on or the router has no 5G side", async () => {
    const first = router("H138-380", needsBoth());
    const check = newWriteCheck();
    bindFormMemory(check, { known: (kind) => (kind === "lte-cell-lock" ? "decimal-both" : null), took: () => undefined });
    await first.session((s) => checkedCellLock(s, check, CELL, bands));
    assert.equal(first.posts().length, 1);

    const held = router("H138-380", needsBoth());
    held.cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }] };
    await assert.rejects(held.session((s) => checkedCellLock(s, newWriteCheck(), CELL, bands)), /forms tried/);
    const alone = router("H138-380", needsBoth({ lockFreq: "lte" }));
    await assert.rejects(alone.session((s) => checkedCellLock(s, newWriteCheck(), CELL, bands)), /forms tried/);
    assert.deepEqual([held.posts().length, alone.posts().length], [2, 2]);
    assert.equal(held.cpe.settings.lockFreq.nr?.mode, 3);
  });
});

describe("HiLink records: the N5368X's plain lock-freq", () => {
  /** Holds one lock in five plain fields and refuses a new one while it is on, as recorded. */
  function flat(opts: { refuse?: string; start?: Record<string, string>; blindAfterRefusal?: boolean; blindAfterWrite?: boolean } = {}) {
    // Once set, the lock can no longer be read
    let blind = false;
    const lock: Record<string, string> = { Mode: "0", Enable: "0", Freq: "0", Band: "0", CellId: "0", ...opts.start };
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "N5368X", firmware: "10.0.5.2(H1SP8C1228)", endpoints: { "/api/net/net-mode-list": ACCESS.replace("</response>", "<LTEBandList><LTEBand><Name>LTE BC1/LTE BC3</Name><Value>5</Value></LTEBand></LTEBandList></response>"), [NET_MODE]: "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>5</LTEBand></response>" }, writes: {
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ) return undefined;
        const m = /^<request><Mode>0<\/Mode><Enable>([012])<\/Enable><Freq>(\d+)<\/Freq><Band>(\d+)<\/Band><CellId>(\d+)<\/CellId><\/request>$/.exec(strip(xml));
        if (!m) return "100005";
        if (m[1] !== "0" && lock.Enable !== "0") return "100003";
        if (opts.refuse && m[2] === "300") {
          blind = opts.blindAfterRefusal === true;
          return opts.refuse;
        }
        Object.assign(lock, { Enable: m[1], Freq: m[2], Band: m[3], CellId: m[4] });
        if (m[2] === "300") blind = opts.blindAfterWrite === true;
        return true;
      },
    } });
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      const answer = await cpe.fetchImpl(input, init);
      if (path !== LOCK_FREQ || (init?.method ?? "GET") !== "GET") return answer;
      if (blind) return new Response("<error><code>100002</code><message></message></error>", { headers: answer.headers });
      return new Response(signal(lock), { headers: answer.headers });
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    return { cpe, lock, fetchImpl, session: async <T>(fn: (s: EphemeralCpeSession) => Promise<T>): Promise<T> => (await client.withSession(fn)) as T, bodies: () => cpe.stats.writes.map((w) => (/<Enable>.*<\/CellId>/.exec(w.body)?.[0] ?? w.body).replace(/<[^>]+>/g, " ").trim().split(/\s+/).join("/")) };
  }
  const bands = hilinkLockBands([1, 3], undefined, { forms: ["mask", "decimal"] });
  const HELD = { Enable: "2", Freq: "1850", Band: "3", CellId: "142" };

  it("reads the plain fields as one 4G lock, and no lock from an answer without them", () => {
    assert.deepEqual(parseLockFreq(signal({ Mode: "0", ...HELD })), { lte: { mode: 2, entries: [{ band: 3, freq: 1850, pci: 142 }], allBands: null }, nr: null, flat: true });
    assert.equal(parseLockFreq(signal({ Mode: "1", ...HELD })).lte?.mode, null, "another Mode is not on record");
    assert.deepEqual(parseLockFreq(signal({ Enable: "0" })), { lte: null, nr: null });
  });

  it("locks a cell or a channel in one request, and takes a held lock off first", async () => {
    const free = flat();
    const check = newWriteCheck();
    await free.session((s) => checkedCellLock(s, check, { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, bands));
    assert.deepEqual([free.bodies(), check.readback, check.endpoints], [["2/300/1/211"], "match", [LOCK_FREQ]]);
    const held = flat({ start: HELD });
    await held.session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300 }, bands));
    assert.deepEqual(held.bodies(), ["0/0/0/0", "1/300/1/0"]);
  });

  it("puts the held lock back when the new one is refused", async () => {
    const { session, bodies, lock } = flat({ start: HELD, refuse: "112003" });
    await assert.rejects(session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, bands)), /112003/);
    assert.deepEqual([bodies(), lock.Enable, lock.Freq], [["0/0/0/0", "2/300/1/211", "2/1850/3/142"], "2", "1850"]);
  });

  it("puts the held lock back even when nothing can be read after the refusal", async () => {
    const { session, bodies, lock } = flat({ start: HELD, refuse: "112003", blindAfterRefusal: true });
    await assert.rejects(session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, bands)), /112003/);
    assert.deepEqual([bodies(), lock.Enable, lock.Freq], [["0/0/0/0", "2/300/1/211", "2/1850/3/142"], "2", "1850"]);
    // Not in a rollback, and not where the request was answered: that lock may have taken
    const rollingBack = hilinkLockBands([1, 3], undefined, { forms: ["mask", "decimal"], keepAsLeft: true });
    const undone = flat({ start: HELD, refuse: "112003", blindAfterRefusal: true });
    await assert.rejects(undone.session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, rollingBack)), /112003/);
    assert.deepEqual(undone.bodies(), ["0/0/0/0", "2/300/1/211"]);
    const taken = flat({ start: HELD, blindAfterWrite: true });
    const check = newWriteCheck();
    await taken.session((s) => checkedCellLock(s, check, { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, bands));
    assert.deepEqual([taken.bodies(), check.readback], [["0/0/0/0", "2/300/1/211"], "unknown"]);
  });

  it("never puts the held lock back in a rollback: it is the one that cut the connection", async () => {
    const rollingBack = hilinkLockBands([1, 3], undefined, { forms: ["mask", "decimal"], keepAsLeft: true });
    const { session, bodies, lock } = flat({ start: HELD, refuse: "112003" });
    await assert.rejects(session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, rollingBack)), /112003/);
    assert.deepEqual([bodies(), lock.Enable], [["0/0/0/0", "2/300/1/211"], "0"], "taken off, the refused lock sent once, nothing put back");
    // A held lock FengSui cannot read is still taken off there: a rollback has nothing to keep it for
    const odd = flat({ start: { ...HELD, Mode: "1" }, refuse: "112003" });
    await assert.rejects(odd.session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, rollingBack)), /112003/);
    assert.deepEqual([odd.bodies(), odd.lock.Enable], [["0/0/0/0", "2/300/1/211"], "0"]);
  });

  it("sends nothing for 5G, or over a lock it could not put back", async () => {
    const free = flat();
    await assert.rejects(free.session((s) => checkedCellLock(s, newWriteCheck(), { rat: "NR", band: 78, arfcn: 650000, pci: 211 }, bands)), /no 5G part/);
    const odd = flat({ start: { ...HELD, Mode: "1" } });
    await assert.rejects(odd.session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300 }, bands)), /could not put back/);
    assert.deepEqual([free.bodies(), odd.bodies()], [[], []]);
  });

  it("unlocks with the five fields at zero", async () => {
    const { session, bodies } = flat({ start: HELD });
    const check = newWriteCheck();
    await session((s) => checkedLockFreqUnlock(s, check, ["LTE"]));
    assert.deepEqual([bodies(), check.readback], [["0/0/0/0"], "match"]);
  });

  it("is offered by the daemon for 4G only, locks and unlocks through it", async () => {
    const { cpe, fetchImpl, lock } = flat();
    const fx = daemonOn("huawei", fetchImpl, "http://192.168.8.1", cpe.password);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      assert.deepEqual(fx.core.scheduler.device.experimentalLockRats, ["LTE"]);
      await fx.core.controls.lockCell({ rat: "LTE", band: 1, arfcn: 300, pci: 211 });
      assert.deepEqual([lock.Enable, lock.Freq, lock.CellId], ["2", "300", "211"]);
      await fx.core.controls.unlockAllLocks();
      assert.equal(lock.Enable, "0");
    } finally {
      await fx.cleanup();
    }
  });
});
