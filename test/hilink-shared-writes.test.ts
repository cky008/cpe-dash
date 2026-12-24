import assert from "node:assert/strict";
import { type TestContext, after, before, describe, it } from "node:test";
import { EphemeralCpeSession, HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { CpeControlValidationError } from "../src/cpe-domain.ts";
import { mergeWriteChecks, newWriteCheck, settleCheck } from "../src/device-access.ts";
import { validateGenericBandLock } from "../src/control-input.ts";
import { H168_383_LOCK_BANDS, buildLteCellLockXml, buildNrBandLockXml, buildNrCellLockXml, buildUnlockAllLocksXml, parseLockFreq } from "../src/drivers/huawei/band-lock.ts";
import {
  checkedAntennaMode,
  checkedCellLock,
  checkedLockFreqUnlock,
  checkedNrBandLock,
  checkedSecuritySwitches,
  hilinkLockBands,
  savedNrMask,
} from "../src/drivers/huawei/shared-writes.ts";
import { updateWifi7Mlo } from "../src/drivers/huawei/requests.ts";
import { CpeAnswerFormatError, CpeApiError } from "../src/session-errors.ts";
import { applyTimeRuleChange, applyWifiAccessChange } from "../src/drivers/huawei/access-control.ts";
import { type CpeFamilyOptions, type FamilyWrites, blockNetwork, createCpeFamily } from "./helpers/cpe-family.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";

/**
 * The H168-383's lock, switch and antenna requests on another model of the same HiLink web interface
 * (`src/drivers/huawei/shared-writes.ts`): the same payloads, the bands a lock names checked against
 * the 3GPP tables and the LTE bands the router advertises, every write read first, sent once and read
 * back in its own session, the switches written back whole. The mock router answers only the
 * H168-383's forms (`FamilyWrites.shared`). Placeholders only, no network.
 */

/** B1/B3/B7/B8/B20/B32 and B66 (a band the H168-383 does not have). */
const ADVERTISED = [1, 3, 7, 8, 20, 32, 66];
const BANDS = hilinkLockBands(ADVERTISED);
const strip = (xml: string): string => xml.replace(/^<\?xml[^>]*\?>/, "");

function router(writes: FamilyWrites = { shared: {} }, extra: Partial<CpeFamilyOptions> = {}) {
  const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", firmware: "4.4.0.1(H1600SP1C983)", writes, ...extra });
  const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl, requestTimeoutMs: 2000 });
  /** One session; the requests it sent between login and logout. */
  const session = async <T>(fn: (s: EphemeralCpeSession) => Promise<T>): Promise<{ value: T; inside: string[] }> => {
    const start = cpe.stats.requests.length;
    const value = await client.withSession(fn);
    const sent = cpe.stats.requests.slice(start).map((r) => `${r.method} ${r.path}`);
    const from = sent.findIndex((r) => r === "POST /api/user/login") + 1;
    const to = sent.lastIndexOf("POST /api/user/logout");
    return { value: value as T, inside: sent.slice(from, to).filter((r) => r !== "GET /api/webserver/token") };
  };
  const posts = (): Array<{ path: string; body: string }> => cpe.stats.writes.map((w) => ({ path: w.path, body: strip(w.body) }));
  return { cpe, session, posts };
}

let restore: () => void;
before(() => {
  restore = blockNetwork();
});
after(() => restore());

describe("HiLink shared writes: the bands a lock may name", () => {
  it("checks a band against the 3GPP tables and, for LTE, the bands the router advertises", () => {
    assert.equal(BANDS.lte("B66"), 66);
    assert.throws(() => BANDS.lte(28), /not among the LTE bands this router advertises/);
    assert.throws(() => BANDS.lte(200), /not a 3GPP band/);
    assert.equal(hilinkLockBands(null).lte(28), 28, "with none advertised, any 3GPP band");
    assert.equal(BANDS.nr("n41"), 41);
    assert.throws(() => BANDS.nr(200), /not a 3GPP band/);
    // A channel inside the band's 3GPP downlink range: B66 DL 66436..67335, which the H168-383's list does not have
    assert.equal(BANDS.arfcn("LTE", 66, 66500), 66500);
    assert.throws(() => BANDS.arfcn("LTE", 66, 300), /3GPP DL 66436\.\.67335/);
    assert.throws(() => BANDS.arfcn("NR", 78, 1.5), /Invalid ARFCN/);
    assert.throws(() => BANDS.arfcn("LTE", 252, 300), /Invalid ARFCN 300 for B252$/);
    assert.throws(() => H168_383_LOCK_BANDS.lte(66), "the H168-383 keeps its own list");
  });

  it("builds the H168-383's payloads byte for byte with its own checks, and the same payloads with another router's", () => {
    const cell = { band: 1, earfcn: 300, pci: 211 };
    assert.equal(buildLteCellLockXml(cell), buildLteCellLockXml(cell, H168_383_LOCK_BANDS));
    assert.equal(buildLteCellLockXml(cell, BANDS), buildLteCellLockXml(cell));
    assert.equal(buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 142 }, BANDS), buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 142 }));
    assert.equal(buildNrBandLockXml([78, 28], BANDS), buildNrBandLockXml([78, 28]));
    assert.match(buildLteCellLockXml({ band: 66, earfcn: 66500, pci: 211 }, BANDS), /<band>66<\/band><freq>66500<\/freq><pci>211<\/pci>/);
  });

  it("reads both sides of lock-freq, and an answer with one side or none", () => {
    const both = parseLockFreq(
      "<response><lte_info><lock_mode>2</lock_mode><freq_infos><freq_info><band>1</band><freq>300</freq><pci>211</pci></freq_info></freq_infos><all_bands>1</all_bands></lte_info><nr_info><lock_mode>3</lock_mode><freq_infos><freq_info><band>78</band></freq_info><freq_info><band>x</band></freq_info></freq_infos><all_bands>78</all_bands></nr_info></response>"
    );
    assert.deepEqual(both.lte, { mode: 2, entries: [{ band: 1, freq: 300, pci: 211 }], allBands: "1" });
    assert.deepEqual(both.nr, { mode: 3, entries: [{ band: 78, freq: null, pci: null }, { band: null, freq: null, pci: null }], allBands: "78" });
    assert.deepEqual(parseLockFreq("<response><lte_info><lock_mode></lock_mode><freq_infos></freq_infos></lte_info></response>"), { lte: { mode: null, entries: [], allBands: null }, nr: null });
    assert.deepEqual(parseLockFreq("<response></response>"), { lte: null, nr: null });
  });

  it("keeps the 5G setting from before for the rollback: a band lock's mask, else every band (no lock, or a cell lock no band setting writes back)", () => {
    const side = (mode: number, bands: number[]) => ({ mode, entries: bands.map((band) => ({ band, freq: null, pci: null })), allBands: null });
    assert.equal(savedNrMask({ lte: side(0, []), nr: null }), "all");
    assert.equal(savedNrMask({ lte: null, nr: side(0, []) }), "all");
    assert.equal(savedNrMask({ lte: null, nr: side(3, [78, 28]) }), "20000000000008000000");
    assert.equal(savedNrMask({ lte: null, nr: side(2, [78]) }), "all");
    assert.equal(savedNrMask({ lte: null, nr: { mode: 3, entries: [{ band: null, freq: null, pci: null }], allBands: null } }), "all");
  });
});

describe("HiLink shared writes: locks on net/lock-freq", () => {
  it("locks 5G bands with the H168-383's payload, after reading the lock, and reads it back", async () => {
    const { cpe, session, posts } = router();
    const check = newWriteCheck();
    const { value, inside } = await session((s) => checkedNrBandLock(s, check, [78, 28], BANDS));
    assert.deepEqual(inside, ["GET /api/net/lock-freq", "POST /api/net/lock-freq", "GET /api/net/lock-freq"]);
    assert.deepEqual(posts(), [{ path: "/api/net/lock-freq", body: strip(buildNrBandLockXml([78, 28])) }]);
    assert.deepEqual(check, { endpoints: ["/api/net/lock-freq"], readback: "match", reason: null });
    assert.equal(savedNrMask(value), "all", "nothing was locked before");
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 3, entries: [{ band: 28 }, { band: 78 }] });

    // Every 5G band again: every lock on lock-freq off, as the H168-383's 5G unlock
    const off = newWriteCheck();
    await session((s) => checkedNrBandLock(s, off, "all", BANDS));
    assert.equal(posts().at(-1)?.body, strip(buildUnlockAllLocksXml()));
    assert.equal(off.readback, "match");
  });

  it("writes nothing to a router whose lock-freq has no 5G part, and calls a lock the router ignored a mismatch", async () => {
    const lteOnly = router({ shared: { lockFreq: "lte" } });
    await assert.rejects(
      lteOnly.session((s) => checkedNrBandLock(s, newWriteCheck(), [78], BANDS)),
      (err) => err instanceof CpeControlValidationError && /no 5G part/.test(err.message)
    );
    assert.deepEqual(lteOnly.posts(), []);

    const ignoring = router({ shared: {}, ignore: true });
    const check = newWriteCheck();
    await ignoring.session((s) => checkedNrBandLock(s, check, [78], BANDS));
    assert.deepEqual(check, { endpoints: ["/api/net/lock-freq"], readback: "mismatch", reason: "differs" });
    assert.equal(ignoring.posts().length, 1, "sent once, never again");
  });

  it("locks a cell or a channel with the H168-383's payload and reads back exactly that cell", async () => {
    const { cpe, session, posts } = router();
    const check = newWriteCheck();
    const { value: state } = await session((s) => checkedCellLock(s, check, { rat: "LTE", band: "B66", arfcn: 66500, pci: 211 }, BANDS));
    assert.deepEqual(posts(), [{ path: "/api/net/lock-freq", body: strip(buildLteCellLockXml({ band: 66, earfcn: 66500, pci: 211 }, BANDS)) }]);
    assert.deepEqual(check, { endpoints: ["/api/net/lock-freq"], readback: "match", reason: null });
    assert.deepEqual([state.mode, state.cellLock?.band, state.cellLock?.arfcn, state.cellLock?.pci], ["cell_lock", 66, 66500, 211]);

    const channel = newWriteCheck();
    await session((s) => checkedCellLock(s, channel, { rat: "NR", band: 78, arfcn: 650000 }, BANDS));
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 1, entries: [{ band: 78, freq: 650000 }] });
    assert.equal(channel.readback, "match");
    assert.equal(cpe.settings.lockFreq.lte.mode, 0, "the H168-383's 5G payload takes the 4G lock off");

    // Refused before any write: a band it does not advertise, a channel outside the band
    await assert.rejects(session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 28, arfcn: 9300, pci: 1 }, BANDS)));
    await assert.rejects(session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 1850, pci: 1 }, BANDS)));
    assert.equal(posts().length, 2);
  });

  it("calls a cell lock the router ignored a mismatch, and one it cannot read back unknown", async () => {
    const ignoring = router({ shared: {}, ignore: true });
    const check = newWriteCheck();
    await ignoring.session((s) => checkedCellLock(s, check, { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, BANDS));
    assert.equal(check.readback, "mismatch");

    // The read before answers, the one after does not
    let reads = 0;
    const flaky = router({ shared: {} }, {});
    const original = flaky.cpe.fetchImpl;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/net/lock-freq") && (init?.method ?? "GET") === "GET" && ++reads === 2) throw new Error("no answer");
      return await original(input, init);
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: flaky.cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    const unknown = newWriteCheck();
    await client.withSession((s) => checkedCellLock(s, unknown, { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, BANDS));
    assert.deepEqual(unknown, { endpoints: ["/api/net/lock-freq"], readback: "unknown", reason: "unreadable" });
  });

  it("reads all_bands back too: the mask written or the same bands as a list agree, other bands do not", async () => {
    /** The family router, its lock-freq read-back reporting `allBands` for the 5G side once a write went out. */
    const reporting = (allBands: string) => {
      const { cpe, posts } = router();
      let written = false;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? "GET";
        if (method === "POST" && url.endsWith("/api/net/lock-freq")) written = true;
        const res = await cpe.fetchImpl(input, init);
        if (method !== "GET" || !written || !url.endsWith("/api/net/lock-freq")) return res;
        const text = (await res.text()).replace(/(<nr_info>.*<all_bands>)[^<]*(<\/all_bands>)/, `$1${allBands}$2`);
        return new Response(text, { headers: res.headers });
      };
      return { client: new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 2000 }), posts };
    };
    const hexOf78And28 = buildNrBandLockXml([28, 78], BANDS).match(/<nr_info>.*<all_bands>([0-9a-f]+)<\/all_bands>/)?.[1] ?? "";
    for (const [allBands, readback] of [
      [hexOf78And28, "match"],
      [hexOf78And28.toUpperCase(), "match"],
      ["78,28", "match"],
      ["", "match"],
      ["78", "mismatch"],
      ["4000000", "mismatch"],
      ["n78", "mismatch"],
    ] as const) {
      const { client, posts } = reporting(allBands);
      const check = newWriteCheck();
      await client.withSession((s) => checkedNrBandLock(s, check, [78, 28], BANDS));
      assert.equal(check.readback, readback, `all_bands ${JSON.stringify(allBands)}`);
      assert.equal(posts().length, 1, "one write either way");
    }
    // A cell lock: all_bands names its one band
    for (const [allBands, readback] of [["78", "match"], ["1", "mismatch"]] as const) {
      const { client } = reporting(allBands);
      const check = newWriteCheck();
      await client.withSession((s) => checkedCellLock(s, check, { rat: "NR", band: 78, arfcn: 650000, pci: 142 }, BANDS));
      assert.equal(check.readback, readback, `cell lock, all_bands ${allBands}`);
    }
  });

  it("takes every lock on lock-freq off and reads both sides back", async () => {
    const { cpe, session, posts } = router();
    await session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 1, arfcn: 300, pci: 211 }, BANDS));
    const check = newWriteCheck();
    await session((s) => checkedLockFreqUnlock(s, check));
    assert.equal(posts().at(-1)?.body, strip(buildUnlockAllLocksXml()));
    assert.deepEqual([cpe.settings.lockFreq.lte.mode, cpe.settings.lockFreq.nr?.mode, check.readback], [0, 0, "match"]);
  });
});

describe("HiLink shared writes: router switches", () => {
  it("writes UPnP, the DMZ and the firewall back whole, changing only what was asked, reading all of them first", async () => {
    const { cpe, session, posts } = router();
    const check = newWriteCheck();
    const { inside } = await session((s) =>
      checkedSecuritySwitches(s, check, { upnpEnabled: false, dmz: { enabled: true, ipAddress: "192.168.8.20" }, firewall: { wanPortPingSwitch: false } })
    );
    assert.deepEqual(inside, [
      "GET /api/security/upnp",
      "GET /api/security/dmz",
      "GET /api/security/firewall-switch",
      "POST /api/security/upnp",
      "POST /api/security/dmz",
      "POST /api/security/firewall-switch",
      "GET /api/security/upnp",
      "GET /api/security/dmz",
      "GET /api/security/firewall-switch",
    ]);
    assert.deepEqual(posts(), [
      { path: "/api/security/upnp", body: "<request><UpnpStatus>0</UpnpStatus></request>" },
      { path: "/api/security/dmz", body: "<request><DmzStatus>1</DmzStatus><DmzIPAddress>192.168.8.20</DmzIPAddress></request>" },
      {
        path: "/api/security/firewall-switch",
        body: "<request><FirewallMainSwitch>1</FirewallMainSwitch><FirewallIPFilterSwitch>0</FirewallIPFilterSwitch><FirewallWanPortPingSwitch>0</FirewallWanPortPingSwitch><firewallmacfilterswitch>0</firewallmacfilterswitch><firewallurlfilterswitch>0</firewallurlfilterswitch><firewallportfilterswitch>0</firewallportfilterswitch><FirewallVirtualServiceSwitch>1</FirewallVirtualServiceSwitch></request>",
      },
    ]);
    assert.deepEqual(check, { endpoints: ["/api/security/upnp", "/api/security/dmz", "/api/security/firewall-switch"], readback: "match", reason: null });
    assert.equal(cpe.settings.switches.firewall["FirewallVirtualServiceSwitch"], "1", "a setting FengSui does not know kept");

    // The DMZ on keeps the host it had; a router that ignores the write is a mismatch
    const ignoring = router({ shared: {}, ignore: true });
    const differs = newWriteCheck();
    await ignoring.session((s) => checkedSecuritySwitches(s, differs, { dmz: { enabled: true } }));
    assert.deepEqual(ignoring.posts(), [{ path: "/api/security/dmz", body: "<request><DmzStatus>1</DmzStatus><DmzIPAddress>192.168.8.100</DmzIPAddress></request>" }]);
    assert.equal(differs.readback, "mismatch");
  });

  it("writes nothing when a switch's answer lacks a setting or has one it would not write back", async () => {
    const missing = router({ shared: {} }, { endpoints: {} });
    // UPnP without its switch: nothing at all is written, not even the DMZ read before it
    const original = missing.cpe.fetchImpl;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/security/upnp") && (init?.method ?? "GET") === "GET") {
        const res = await original(input, init);
        return new Response((await res.text()).replace(/<UpnpStatus>.*<\/UpnpStatus>/, "<UpnpEnable>1</UpnpEnable>"), { headers: res.headers });
      }
      if (url.endsWith("/api/security/dmz") && (init?.method ?? "GET") === "GET") {
        const res = await original(input, init);
        return new Response((await res.text()).replace("</response>", "<DmzNote>a b</DmzNote></response>"), { headers: res.headers });
      }
      return await original(input, init);
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: missing.cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    await assert.rejects(
      client.withSession((s) => checkedSecuritySwitches(s, newWriteCheck(), { upnpEnabled: true, dmz: { enabled: false } })),
      (err) => err instanceof CpeControlValidationError && /did not report UpnpStatus/.test(err.message)
    );
    await assert.rejects(
      client.withSession((s) => checkedSecuritySwitches(s, newWriteCheck(), { dmz: { enabled: false } })),
      // The setting's name, never its value, so an owner can say which one it was
      (err) => err instanceof CpeControlValidationError && /would not write back \(DmzNote\); nothing was written/.test(err.message) && !err.message.includes("a b")
    );
    await assert.rejects(client.withSession((s) => checkedSecuritySwitches(s, newWriteCheck(), {})), CpeControlValidationError);
    assert.deepEqual(missing.posts(), []);

    // A nested setting, an odd tag name or an attribute: a flat write-back would drop or reshape it
    for (const extra of ["<DmzHostList><Host><Ip>192.168.8.11</Ip></Host></DmzHostList>", "<Dmz.Extra>1</Dmz.Extra>", '<DmzMode kind="a">1</DmzMode>']) {
      const odd = router();
      const real = odd.cpe.fetchImpl;
      const oddFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const res = await real(input, init);
        if (url.endsWith("/api/security/dmz") && (init?.method ?? "GET") === "GET") return new Response((await res.text()).replace("</response>", `${extra}</response>`), { headers: res.headers });
        return res;
      };
      const oddClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: odd.cpe.password, fetchImpl: oddFetch, requestTimeoutMs: 2000 });
      await assert.rejects(oddClient.withSession((s) => checkedSecuritySwitches(s, newWriteCheck(), { dmz: { enabled: true } })), /would not write back/, extra);
      assert.deepEqual(odd.posts(), [], extra);
    }

    // A DMZ with no host to point at is refused before any write
    const { session, posts } = router();
    const noHost = router();
    noHost.cpe.settings.switches.dmz["DmzIPAddress"] = "";
    await assert.rejects(noHost.session((s) => checkedSecuritySwitches(s, newWriteCheck(), { dmz: { enabled: true } })), /Invalid DMZ host/);
    assert.deepEqual(noHost.posts(), []);
    await session((s) => checkedSecuritySwitches(s, newWriteCheck(), { dmz: { enabled: false, ipAddress: "" } }));
    assert.equal(posts()[0]?.body, "<request><DmzStatus>0</DmzStatus><DmzIPAddress></DmzIPAddress></request>");
  });

  it("sets the antenna with the H168-383's codes and reads back the setting and the antenna in use", async (t) => {
    const waits: number[] = [];
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => { waits.push(ms); });
    const { cpe, session, posts } = router();
    const check = newWriteCheck();
    const { inside } = await session((s) => checkedAntennaMode(s, check, "internal"));
    assert.deepEqual(inside, ["GET /api/device/antenna_set_type", "POST /api/device/antenna_set_type", "GET /api/device/antenna_set_type", "GET /api/device/antenna_type"]);
    assert.deepEqual(posts(), [{ path: "/api/device/antenna_set_type", body: "<request><antennasettype>1</antennasettype></request>" }]);
    assert.deepEqual([check.readback, cpe.settings.antenna()], ["match", "1"]);

    const auto = newWriteCheck();
    const { inside: autoInside } = await session((s) => checkedAntennaMode(s, auto, "auto"));
    assert.deepEqual(autoInside, ["GET /api/device/antenna_set_type", "POST /api/device/antenna_set_type", "GET /api/device/antenna_set_type"], "auto: no antenna to expect");
    assert.equal(auto.readback, "match");

    await assert.rejects(session((s) => checkedAntennaMode(s, newWriteCheck(), "hybrid")), /no "hybrid" mode/);
    assert.equal(posts().length, 2);

    // The setting took, but the router still uses its internal antennas: a mismatch
    const stuck = router();
    const original = stuck.cpe.fetchImpl;
    let autoReads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/device/antenna_type")) return new Response("<response><antenna1type>0</antenna1type><antenna2type>0</antenna2type></response>");
      // After the auto write (the setting back at 0) its read-back does not come
      if (url.endsWith("/api/device/antenna_set_type") && (init?.method ?? "GET") === "GET" && stuck.cpe.settings.antenna() === "0" && ++autoReads === 2) throw new Error("no answer");
      return await original(input, init);
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: stuck.cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    const differs = newWriteCheck();
    assert.deepEqual(waits, [], "ports that agree at once are not waited for");
    await client.withSession((s) => checkedAntennaMode(s, differs, "external"));
    assert.equal(differs.readback, "mismatch");
    assert.deepEqual(waits, [3000, 3000, 3000, 3000, 3000], "the ports are given a quarter of a minute to follow, then it is a mismatch");
    const unread = newWriteCheck();
    await client.withSession((s) => checkedAntennaMode(s, unread, "auto"));
    assert.deepEqual([unread.readback, unread.reason], ["unknown", "unreadable"]);

    // A setting that reads as another code (a fourth mode, say) gets nothing
    const other = router();
    const otherFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/device/antenna_set_type") && (init?.method ?? "GET") === "GET") return new Response("<response><antennasettype>3</antennasettype></response>");
      return await other.cpe.fetchImpl(input, init);
    };
    const otherClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: other.cpe.password, fetchImpl: otherFetch, requestTimeoutMs: 2000 });
    await assert.rejects(otherClient.withSession((s) => checkedAntennaMode(s, newWriteCheck(), "auto")), /not one of the three/);
    assert.deepEqual(other.posts(), []);
  });

  it("gives the ports a moment to follow the setting, without writing again (H165-383, #71)", async (t) => {
    const waits: number[] = [];
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => { waits.push(ms); });
    // The setting reads back at once; the ports report the earlier antenna for the first two reads, as the report saw
    const slow = router();
    const seen: string[] = [];
    let portReads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url).pathname;
      if (path.startsWith("/api/device/antenna")) seen.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/device/antenna_type") {
        const port = ++portReads <= 2 ? "1" : "0";
        return new Response(`<response><antenna1type>${port}</antenna1type><antenna2type>${port}</antenna2type></response>`);
      }
      return await slow.cpe.fetchImpl(input, init);
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: slow.cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    const check = newWriteCheck();
    await client.withSession((s) => checkedAntennaMode(s, check, "internal"));
    assert.deepEqual([check.readback, check.reason], ["match", null]);
    assert.deepEqual(waits, [3000, 3000]);
    assert.deepEqual(seen, [
      "GET /api/device/antenna_set_type", "POST /api/device/antenna_set_type", "GET /api/device/antenna_set_type",
      "GET /api/device/antenna_type", "GET /api/device/antenna_type", "GET /api/device/antenna_type",
    ]);
    assert.equal(slow.posts().length, 1, "the write went out once");

    // A port read that fails while waiting does not turn a known mismatch into a pass, nor into unknown
    const failing = router();
    let reads = 0;
    const failingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/api/device/antenna_type") {
        if (++reads > 1) throw new Error("no answer");
        return new Response("<response><antenna1type>1</antenna1type><antenna2type>1</antenna2type></response>");
      }
      return await failing.cpe.fetchImpl(input, init);
    };
    const failingClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: failing.cpe.password, fetchImpl: failingFetch, requestTimeoutMs: 2000 });
    const stillOff = newWriteCheck();
    waits.length = 0;
    await failingClient.withSession((s) => checkedAntennaMode(s, stillOff, "internal"));
    assert.equal(stillOff.readback, "mismatch");
    assert.equal(waits.length, 5);

    // A setting that did not take is a mismatch at once: there is nothing for the ports to follow
    const ignoring = router({ shared: {}, ignore: true });
    const refused = newWriteCheck();
    waits.length = 0;
    await ignoring.session((s) => checkedAntennaMode(s, refused, "internal"));
    assert.deepEqual([refused.readback, waits], ["mismatch", []]);
  });

  it("judges by the ports read last when every later read of them hangs, well inside the session's deadline (#71)", async (t) => {
    // Time as the session would spend it: the waits, and the timeout of each read that hangs. Nothing really waits here
    let spentMs = 0;
    let timeout = { ms: 0, cut: new AbortController() };
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => { spentMs += ms; });
    t.mock.method(AbortSignal, "timeout", (ms: number) => { timeout = { ms, cut: new AbortController() }; return timeout.cut.signal; });
    const { cpe, posts } = router();
    let reads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname !== "/api/device/antenna_type") return await cpe.fetchImpl(input, init);
      if (++reads === 1) return new Response("<response><antenna1type>1</antenna1type><antenna2type>1</antenna2type></response>");
      spentMs += timeout.ms;
      timeout.cut.abort(new DOMException("The operation timed out", "TimeoutError"));
      throw init?.signal?.reason;
    };
    // The request timeout FengSui runs with by default
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 15_000 });
    const check = newWriteCheck();
    await client.withSession((s) => checkedAntennaMode(s, check, "internal"));
    assert.deepEqual([check.readback, check.reason], ["mismatch", "differs"]);
    assert.equal(reads, 6);
    assert.equal(posts().length, 1, "the write went out once");
    assert.ok(spentMs <= 30_000, `the ports took ${spentMs} ms of the session's 90 s`);
  });
});

describe("the Wi-Fi 7 switches, written as the H168-383's own page does", () => {
  const PATH = "/api/wlan/wlandbho";
  /**
   * A router whose `wlandbho` a test can bend: the answer to a POST (`answer`, instead of `errcode` 0),
   * and what a GET after the first POST reads (`read`: a body, or `null` for no answer).
   */
  function wifi7(t: TestContext, bend: { answer?: string; read?: (nth: number) => string | null | undefined; ignore?: boolean } = {}) {
    const waits: number[] = [];
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => { waits.push(ms); });
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", firmware: "4.4.0.1(H1600SP1C983)", writes: { shared: {}, ignore: bend.ignore === true } });
    const seen: string[] = [];
    let reads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname !== PATH) return await cpe.fetchImpl(input, init);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      seen.push(method === "GET" ? "GET" : `POST ${String(init?.body)} | ${headers.get("content-type")} | ${headers.get("_responseformat")}`);
      const answer = await cpe.fetchImpl(input, init);
      if (method === "POST") return bend.answer === undefined ? answer : new Response(bend.answer, { headers: answer.headers });
      const bent = seen.some((r) => r.startsWith("POST")) ? bend.read?.(++reads) : undefined;
      if (bent === null) throw new Error("no answer");
      return bent === undefined ? answer : new Response(bent);
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    const check = newWriteCheck();
    const write = (input: { mloEnable?: boolean; dbhoEnable?: boolean }, recheck?: () => void) => client.withSession((s) => updateWifi7Mlo(s, { check, ...(recheck ? { recheck } : {}) }, input));
    return { cpe, seen, waits, check, write };
  }
  const post = (field: string, on: boolean): string => `POST {"data":{"${field}":${on}}} | application/json;charset=UTF-8 | JSON`;
  const both = (mlo: boolean, dbho: boolean): string => JSON.stringify({ MloEnable: mlo, DbhoEnable: dbho });

  it("sends only the switch asked for, inside data and with the page's two headers, and reads it back", async (t) => {
    const mlo = wifi7(t);
    assert.deepEqual(await mlo.write({ mloEnable: true }), {
      mloEnable: true, dbhoEnable: true, sent: ["mloEnable"], before: { mloEnable: false, dbhoEnable: true }, observed: { mloEnable: true, dbhoEnable: true },
    });
    assert.deepEqual(mlo.seen, ["GET", post("MloEnable", true), "GET"]);
    assert.deepEqual([mlo.check, mlo.waits], [{ endpoints: [PATH], readback: "match", reason: null }, []]);

    const dbho = wifi7(t);
    await dbho.write({ dbhoEnable: false });
    assert.deepEqual(dbho.seen, ["GET", post("DbhoEnable", false), "GET"]);
    assert.deepEqual(dbho.cpe.settings.wifi7, { MloEnable: false, DbhoEnable: false });

    const none = wifi7(t);
    await assert.rejects(none.write({}), CpeControlValidationError);
    assert.deepEqual(none.seen, []);
  });

  it("sends two switches one after the other, the second once the first reads back as asked", async (t) => {
    // The first switch takes two more reads to show
    const { cpe, seen, waits, check, write } = wifi7(t, { read: (nth) => (nth <= 2 ? both(false, true) : undefined) });
    let rechecks = 0;
    const done = await write({ mloEnable: true, dbhoEnable: false }, () => { rechecks += 1; });
    assert.deepEqual(seen, ["GET", post("MloEnable", true), "GET", "GET", "GET", post("DbhoEnable", false), "GET"]);
    assert.deepEqual([waits, rechecks], [[1000, 1000], 1], "the write gate is asked again before the second");
    assert.deepEqual([done?.sent, done?.observed], [["mloEnable", "dbhoEnable"], { mloEnable: true, dbhoEnable: false }]);
    assert.deepEqual(check, { endpoints: [PATH], readback: "match", reason: null });
    assert.deepEqual(cpe.settings.wifi7, { MloEnable: true, DbhoEnable: false });

    // Turned off meanwhile: the second stays behind
    const stopped = wifi7(t);
    await assert.rejects(stopped.write({ mloEnable: true, dbhoEnable: false }, () => { throw new Error("turned off"); }), /turned off/);
    assert.deepEqual(stopped.seen, ["GET", post("MloEnable", true), "GET"]);
  });

  it("holds the second switch back when the first does not read back as asked, or cannot be read", async (t) => {
    const ignored = wifi7(t, { ignore: true });
    const done = await ignored.write({ mloEnable: true, dbhoEnable: false });
    assert.deepEqual(ignored.seen, ["GET", post("MloEnable", true), ...Array<string>(6).fill("GET")]);
    assert.deepEqual(ignored.waits, [1000, 1000, 1000, 1000, 1000]);
    assert.deepEqual([ignored.check.readback, ignored.check.reason], ["mismatch", "differs"]);
    assert.deepEqual([done?.sent, done?.mloEnable, done?.dbhoEnable], [["mloEnable"], true, true], "the one not sent has the router's value");

    // An old value read once, then nothing: judged by what was read last
    const lost = wifi7(t, { read: (nth) => (nth === 1 ? both(false, true) : null) });
    await lost.write({ mloEnable: true });
    assert.equal(lost.check.readback, "mismatch");

    const unread = wifi7(t, { read: () => null });
    assert.equal((await unread.write({ mloEnable: true, dbhoEnable: false }))?.observed, null);
    assert.equal(unread.seen.filter((r) => r.startsWith("POST")).length, 1);
    assert.deepEqual([unread.check.readback, unread.check.reason], ["unknown", "unreadable"]);
  });

  it("calls it a mismatch when the write also moved the other switch", async (t) => {
    const { check, write } = wifi7(t, { read: () => both(true, false) });
    await write({ mloEnable: true });
    assert.equal(check.readback, "mismatch");
  });

  it("fails on an errcode other than 0, a number or text, and on an XML error, without a read-back or a second POST", async (t) => {
    for (const [answer, code] of [
      ['{"errcode":100005}', "100005"],
      ['{"errcode":"-1"}', "-1"],
      ["<error><code>125002</code><message></message></error>", "125002"],
    ] as const) {
      const { seen, check, write } = wifi7(t, { answer });
      await assert.rejects(write({ mloEnable: true, dbhoEnable: false }), (err) => err instanceof CpeApiError && err.code === code, answer);
      assert.deepEqual(seen, ["GET", post("MloEnable", true)], answer);
      assert.deepEqual(check, { endpoints: [PATH], readback: "none", reason: null });
    }
    // Text 0 is as good as the number
    const text = wifi7(t, { answer: '{"errcode":"0"}' });
    await text.write({ mloEnable: true });
    assert.equal(text.check.readback, "match");
  });

  it("goes by the read-back alone when the answer has no errcode it can read", async (t) => {
    for (const answer of ["", "<html>page</html>", "{}", "[]", "null", '{"errcode":null}', '{"errcode":"busy"}', "<response>OK</response>"]) {
      const took = wifi7(t, { answer });
      await took.write({ mloEnable: true });
      assert.equal(took.check.readback, "match", answer);

      const not = wifi7(t, { answer, ignore: true });
      await assert.rejects(not.write({ mloEnable: true, dbhoEnable: false }), CpeAnswerFormatError, answer);
      assert.equal(not.seen.filter((r) => r.startsWith("POST")).length, 1, answer);
    }
  });

  it("gives up on read-backs that hang well inside the session's deadline", async (t) => {
    let spentMs = 0;
    let timeout = { ms: 0, cut: new AbortController() };
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => { spentMs += ms; });
    t.mock.method(AbortSignal, "timeout", (ms: number) => { timeout = { ms, cut: new AbortController() }; return timeout.cut.signal; });
    const { cpe } = router();
    let written = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === PATH) {
        if (init?.method === "POST") written = true;
        else if (written) {
          spentMs += timeout.ms;
          timeout.cut.abort(new DOMException("The operation timed out", "TimeoutError"));
          throw init?.signal?.reason;
        }
      }
      return await cpe.fetchImpl(input, init);
    };
    // The request timeout FengSui runs with by default
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 15_000 });
    const check = newWriteCheck();
    await client.withSession((s) => updateWifi7Mlo(s, { check }, { mloEnable: true }));
    assert.equal(check.readback, "unknown");
    assert.equal(spentMs, 23_000);
  });
});

describe("HiLink shared writes: access control and the checks of a write in parts", () => {
  const ctx = { requesterIp: null };
  /** The machine running FengSui (`IsLocalDevice`) and a phone. */
  const HOSTS = JSON.stringify([
    { MACAddress: "00:00:5E:00:53:01", HostName: "nas", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", IsLocalDevice: true },
    { MACAddress: "00:00:5E:00:53:03", HostName: "phone", IPAddress: "192.168.8.30", Active: true, InterfaceType: "Wireless", Frequency: "5GHz" },
  ]);
  const hostList = (path: string, method: string) => (method === "GET" && path === "/api/system/HostInfo" ? { body: HOSTS } : undefined);

  it("records the access control's read-back on another model instead of failing a write the router took", async () => {
    const cpe = createStrictCpe({
      // The router takes the block and the rule but keeps neither
      fault: (path, method) => hostList(path, method) ?? (method === "POST" && (path === "/api/wlan/multi-macfilter-settings" || path === "/api/timerule/timerule") ? { body: "<response>OK</response>" } : undefined),
    });
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl, requestTimeoutMs: 2000 });
    const check = newWriteCheck();
    await client.withSession((s) => applyWifiAccessChange(s, { kind: "block", macAddress: "00:00:5E:00:53:03", name: "phone" }, ctx, check));
    assert.deepEqual(check, { endpoints: ["/api/wlan/multi-macfilter-settings"], readback: "mismatch", reason: "differs" });
    const rule = newWriteCheck();
    await client.withSession((s) =>
      applyTimeRuleChange(s, { kind: "create", rule: { macAddress: "00:00:5E:00:53:03", name: "phone", weekMask: "1111100", startTime: "07:00", endTime: "21:00" } }, ctx, rule)
    );
    assert.deepEqual(rule, { endpoints: ["/api/timerule/timerule"], readback: "mismatch", reason: "differs" });

    // The H168-383 (no check): the same read-back still fails the write, as it always did
    await assert.rejects(client.withSession((s) => applyWifiAccessChange(s, { kind: "block", macAddress: "00:00:5E:00:53:03", name: "phone" }, ctx)), /read-back differs/);
  });

  it("calls an access read-back that did not come unknown", async () => {
    let posted = false;
    const cpe = createStrictCpe({
      fault: (path, method) => {
        if (hostList(path, method)) return hostList(path, method);
        if (method === "POST" && path === "/api/wlan/multi-macfilter-settings") posted = true;
        if (method === "POST" && path === "/api/timerule/timerule") posted = true;
        return posted && method === "GET" && (path === "/api/wlan/multi-macfilter-settings-ex" || path === "/api/timerule/timerule") ? "transport" : undefined;
      },
    });
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl, requestTimeoutMs: 2000 });
    const check = newWriteCheck();
    const blocked = await client.withSession((s) => applyWifiAccessChange(s, { kind: "block", macAddress: "00:00:5E:00:53:03", name: "phone" }, ctx, check));
    assert.deepEqual([check.readback, check.reason, blocked?.wifiMacFilter.enabled], ["unknown", "unreadable", false]);
    posted = false;
    const rule = newWriteCheck();
    const rules = await client.withSession((s) =>
      applyTimeRuleChange(s, { kind: "create", rule: { macAddress: "00:00:5E:00:53:03", name: "phone", weekMask: "1111100", startTime: "07:00", endTime: "21:00" } }, ctx, rule)
    );
    assert.deepEqual([rule.readback, rules?.rules.length], ["unknown", 0]);
  });

  it("joins the checks of a write in parts: every endpoint, and the worst read-back", () => {
    const part = (readback: "match" | "mismatch" | "unknown", path: string) => {
      const check = newWriteCheck();
      check.endpoints.push(path);
      settleCheck(check, readback === "match" ? true : readback === "mismatch" ? false : null);
      return check;
    };
    const joined = (...parts: ReturnType<typeof part>[]) => {
      const check = newWriteCheck();
      mergeWriteChecks(check, parts);
      return check;
    };
    assert.deepEqual(joined(part("match", "/a"), part("match", "/b")), { endpoints: ["/a", "/b"], readback: "match", reason: null });
    assert.deepEqual(joined(part("unknown", "/a"), part("mismatch", "/b")), { endpoints: ["/a", "/b"], readback: "mismatch", reason: "differs" });
    assert.deepEqual(joined(part("match", "/a"), part("unknown", "/b")), { endpoints: ["/a", "/b"], readback: "unknown", reason: "unreadable" });
    assert.deepEqual(joined(part("match", "/a"), newWriteCheck()), { endpoints: ["/a"], readback: "unknown", reason: "unreadable" }, "a part that never got its read-back");
    assert.deepEqual(joined(), newWriteCheck());
  });
});

describe("HiLink shared writes: the band lock's input on another model", () => {
  it("takes NR bands of the 3GPP table only where lock-freq has a 5G part, and at least one of the two", () => {
    assert.deepEqual(validateGenericBandLock({ nrBands: ["n78", 41] }, ADVERTISED, true), { nr: [41, 78] });
    assert.deepEqual(validateGenericBandLock({ lteBands: [3, 1], nrBands: "all" }, ADVERTISED, true), { lte: [1, 3], nr: "all" });
    assert.throws(() => validateGenericBandLock({ nrBands: [78] }, ADVERTISED, false), /no 5G band lock/);
    assert.throws(() => validateGenericBandLock({}, ADVERTISED, true), /lteBands and\/or nrBands/);
    assert.throws(() => validateGenericBandLock({ nrBands: [] }, ADVERTISED, true), /At least one 5G NR band/);
    assert.throws(() => validateGenericBandLock({ nrBands: [201, 200] }, ADVERTISED, true), /N200, N201 are not 3GPP NR bands/);
    assert.throws(() => validateGenericBandLock({ nrBands: [200] }, ADVERTISED, true), /N200 is not a 3GPP NR band/);
    assert.throws(() => validateGenericBandLock({ nrBands: ["x"] }, ADVERTISED, true), CpeControlValidationError);
    assert.deepEqual(validateGenericBandLock({ nrBands: [78] }, null, true), { nr: [78] }, "5G bands alone need no advertised LTE band");
  });
});

describe("HiLink shared writes: each write sent once, a read-back that fails never fails it", () => {
  /**
   * A client on the family mock whose router refuses the POST to `refuse` with `code`, and stops
   * answering the GET of `unread` once a write went out. Placeholders only.
   */
  function faulty(opts: { refuse?: { path: string; code: string }; unread?: string }) {
    const { cpe, posts } = router();
    let written = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      if (method === "POST" && opts.refuse && url.endsWith(opts.refuse.path)) {
        // The refusal still counts as a write the router got (`stats.writes`): the mock logs it first
        await cpe.fetchImpl(input, init);
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><error><code>${opts.refuse.code}</code><message></message></error>`);
      }
      // A write to one of the shared endpoints, not the session's own requests (login, logout)
      if (method === "POST" && /\/api\/(net|security|wlan|device)\//.test(url)) written = true;
      if (method === "GET" && written && opts.unread && url.endsWith(opts.unread)) throw new Error("no answer");
      return await cpe.fetchImpl(input, init);
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 2000 });
    return { cpe, posts, client };
  }

  it("sends a refused lock-freq write once: a 5G band lock, a cell lock and the unlock each fail without a second try", async () => {
    const { client, posts } = faulty({ refuse: { path: "/api/net/lock-freq", code: "100006" } });
    const band = newWriteCheck();
    await assert.rejects(client.withSession((s) => checkedNrBandLock(s, band, [78], BANDS)), /100006/);
    const cell = newWriteCheck();
    await assert.rejects(client.withSession((s) => checkedCellLock(s, cell, { rat: "NR", band: 78, arfcn: 650000, pci: 142 }, BANDS)), /100006/);
    const off = newWriteCheck();
    await assert.rejects(client.withSession((s) => checkedLockFreqUnlock(s, off)), /100006/);
    assert.deepEqual(posts().map((p) => p.path), ["/api/net/lock-freq", "/api/net/lock-freq", "/api/net/lock-freq"], "one POST per write");
    // Each check names the endpoint it sent to, and was never settled as a match
    for (const check of [band, cell, off]) assert.deepEqual([check.endpoints, check.readback], [["/api/net/lock-freq"], "none"]);
  });

  it("sends a refused switch, Wi-Fi 7 or antenna write once", async () => {
    for (const [path, run] of [
      ["/api/security/upnp", (s: EphemeralCpeSession): Promise<unknown> => checkedSecuritySwitches(s, newWriteCheck(), { upnpEnabled: false })],
      ["/api/wlan/wlandbho", (s: EphemeralCpeSession): Promise<unknown> => updateWifi7Mlo(s, { check: newWriteCheck() }, { mloEnable: true })],
      ["/api/device/antenna_set_type", (s: EphemeralCpeSession): Promise<unknown> => checkedAntennaMode(s, newWriteCheck(), "external")],
    ] as const) {
      const { client, posts } = faulty({ refuse: { path, code: "100005" } });
      await assert.rejects(client.withSession(run), /100005/, path);
      assert.deepEqual(posts().map((p) => p.path), [path], `${path}: one POST`);
    }
  });

  it("records the switches and Wi-Fi 7 as unknown when their read-back does not come, and sends nothing more", async (t) => {
    const switches = faulty({ unread: "/api/security/dmz" });
    const check = newWriteCheck();
    await switches.client.withSession((s) => checkedSecuritySwitches(s, check, { upnpEnabled: false, dmz: { enabled: false } }));
    assert.deepEqual(switches.posts().map((p) => p.path), ["/api/security/upnp", "/api/security/dmz"]);
    // UPnP read back as written, the DMZ not read back: unknown, not a failure and not a match
    assert.deepEqual(check, { endpoints: ["/api/security/upnp", "/api/security/dmz"], readback: "unknown", reason: "unreadable" });
    assert.equal(switches.cpe.settings.switches.upnp["UpnpStatus"], "0");

    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async () => undefined);
    const wifi = faulty({ unread: "/api/wlan/wlandbho" });
    const wifiCheck = newWriteCheck();
    const written = await wifi.client.withSession((s) => updateWifi7Mlo(s, { check: wifiCheck }, { mloEnable: true }));
    assert.equal(written?.mloEnable, true, "the write the router took is reported as written");
    assert.deepEqual(wifiCheck, { endpoints: ["/api/wlan/wlandbho"], readback: "unknown", reason: "unreadable" });
    assert.equal(wifi.posts().length, 1);
  });
});
