import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { CpeControlValidationError } from "../src/control-error.ts";
import { bandListFor, multipartOf, parseBandGroups, parseFormPage, parseNradioCells, parseNradioLockPage } from "../src/drivers/nradio-pages.ts";
import { parseNradioNeighbours, parseNradioTelemetry } from "../src/drivers/nradio.ts";
import type { SavedBandSetting } from "../src/router-contract.ts";
import type { DriverTelemetry } from "../src/drivers/types.ts";
import { bindFormMemory } from "../src/drivers/write-forms.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";
import { CpeAnswerFormatError, CpeApiError } from "../src/session-errors.ts";
import { cellularOf, daemonOn, newCheck } from "./helpers/driver-daemon.ts";
import { CELL_INFO, CELL_LOCK, LOCK_PAGE, MODE_PAGE, NRADIO_PASSWORD, NRADIO_URL, NradioPages, formFields, nradioRouter, runtimeResult } from "./helpers/nradio-router.ts";

/**
 * What public records say of NRadio's own web interface (its settings pages, the runtime status, the
 * cellular status), against a mock router that behaves as they describe. Mock routers only.
 */

const NO_OVERVIEW = { model: null, version: null, token: null };
const NET_MODE = "/api/net/net-mode";
const LOCK_FREQ = "/api/net/lock-freq";
const NR_CELL = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 } as const;
const LTE_CELL = { rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null } as const;

/** The session's waits take no time; how many there were. */
function countWaits(t: TestContext): { waits: number } {
  const count = { waits: 0 };
  t.mock.method(LanHttp.prototype, "sleep", () => {
    count.waits += 1;
    return Promise.resolve();
  });
  return count;
}

/** A router with the settings pages; no module bridge unless asked. */
function routerWithPages(opts: { bridge?: boolean; overview?: string } = {}) {
  const pages = new NradioPages();
  return { pages, ...nradioRouter({ pages, bridge: opts.bridge ?? false, ...(opts.overview === undefined ? {} : { overview: opts.overview }) }) };
}

const short = (path: string): string => path.split("/").at(-1) ?? path;
const attempts = (check: { forms?: ReadonlyArray<{ form: string; result: string; code: string | null }> }): string[] => (check.forms ?? []).map((f) => `${f.form} ${f.result}${f.code === null ? "" : ` ${f.code}`}`);
const field = (body: string | undefined, option: string): string | undefined => formFields(body ?? "").get(`cbid.cpecfg.cpesim1.${option}`);

describe("nradio records: the runtime status", () => {
  it("reads the module out of result.cpe, with the connection under its own name", async () => {
    const { client } = routerWithPages();
    const t = await client.withSession((s) => s.telemetry());
    assert.deepEqual([t?.mode, t?.lte, t?.nr?.band, t?.nr?.arfcn, t?.nr?.pci, t?.nr?.rsrpDbm, t?.nr?.sinrDb], ["SA", null, 78, 650000, 142, -79, 26]);
    assert.deepEqual(t?.wan, { connected: true, ipv4: "198.51.100.42", ipv6: "2001:db8::42", uptimeSec: 3600 });
    assert.deepEqual([t?.operatorName, t?.traffic?.totalDownloadBytes, t?.traffic?.totalUploadBytes, t?.traffic?.sessionSeconds], ["Carrier-Lab", 15849203712n, 2194810368n, 3600]);
  });

  it("takes the module in use, says down as down, and leaves out what the answer does not say", () => {
    const base = runtimeResult();
    const [module] = base["cpe"] as unknown[];
    const two = parseNradioTelemetry({ result: { ...base, cpe: [{ name: "cpe1", disabled: "1", band: "1" }, module] } }, NO_OVERVIEW);
    assert.equal(two.nr?.band, 78);
    const down = parseNradioTelemetry({ result: { ...base, wans: [{ name: "cpe", status: 1 }] } }, NO_OVERVIEW);
    assert.deepEqual([down.wan.connected, down.wan.uptimeSec], [false, null]);
    assert.equal(parseNradioTelemetry({ result: { ...base, wans: [] } }, NO_OVERVIEW).wan.connected, null);
    // A router without a cellular module answers with an empty list: read, and nothing there
    const none = parseNradioTelemetry({ result: { cpe: [] } }, NO_OVERVIEW);
    assert.deepEqual([none.lte, none.nr, none.traffic?.totalDownloadBytes], [null, null, null]);
  });

  it("still reads cpe_4, and calls an answer with neither unreadable", () => {
    const old = parseNradioTelemetry({ cpe_4: { mode: "LTE", band: "1", earfcn: "300", pci: "211", up: true, uptime: 60 } }, NO_OVERVIEW);
    assert.deepEqual([old.lte?.band, old.wan.connected, old.traffic?.sessionSeconds], [1, true, 60]);
    for (const answer of [{}, { result: {} }, { wan: { up: true } }, { cpe_4: null }, "x"]) assert.throws(() => parseNradioTelemetry(answer, NO_OVERVIEW), CpeAnswerFormatError);
  });
});

describe("nradio records: a non-standalone connection", () => {
  const nsa = (cpe: Record<string, unknown>): DriverTelemetry => parseNradioTelemetry({ result: runtimeResult({ mode: "NR NSA", band: "78", band1: "3", earfcn: "650000", pci: "900", ...cpe }) }, NO_OVERVIEW);

  it("shows both legs, the channel and the PCI on the one whose band holds the channel", () => {
    const nr = nsa({});
    assert.deepEqual([nr.mode, nr.nr?.band, nr.nr?.arfcn, nr.nr?.pci, nr.nr?.rsrpDbm], ["NSA", 78, 650000, 900, -79]);
    assert.deepEqual([nr.lte?.band, nr.lte?.arfcn, nr.lte?.pci, nr.lte?.rsrpDbm, nr.lte?.tac], [3, null, null, null, "10001"]);
    const anchor = nsa({ earfcn: "1850", pci: "211" });
    assert.deepEqual([anchor.nr?.band, anchor.nr?.arfcn, anchor.nr?.pci], [78, null, null]);
    assert.deepEqual([anchor.lte?.band, anchor.lte?.arfcn, anchor.lte?.pci], [3, 1850, 211]);
  });

  it("reads the bands the other way round where the mode says so, or where only that fits the channel", () => {
    const lteFirst = nsa({ mode: "NR NSA(LTE)", band: "3", band1: "78", earfcn: "1850", pci: "211" });
    assert.deepEqual([lteFirst.lte?.band, lteFirst.lte?.arfcn, lteFirst.lte?.rsrpDbm, lteFirst.nr?.band, lteFirst.nr?.arfcn], [3, 1850, -79, 78, null]);
    const alone = nsa({ band: "1", band1: "", earfcn: "300", pci: "211" });
    assert.deepEqual([alone.lte?.band, alone.lte?.arfcn, alone.nr], [1, 300, null]);
  });

  it("joins a channel no band holds to neither leg", () => {
    const odd = nsa({ band: "28", band1: "3", earfcn: "650000" });
    assert.deepEqual([odd.nr?.band, odd.nr?.arfcn, odd.nr?.pci, odd.lte?.band, odd.lte?.arfcn, odd.lte?.pci], [28, null, null, 3, null, null]);
  });
});

describe("nradio records: the request token", () => {
  const overview = "<div>设备型号:C2000 MAX</div><div>系统版本:2.1.7</div>";

  it("comes from a settings page where the overview has none", async () => {
    const { client, state } = routerWithPages({ bridge: true, overview });
    await client.withSession((s) => s.reboot(newCheck()));
    assert.deepEqual(state.posts, [{ path: "/cgi-bin/luci/admin/system/reboot/call", body: state.posts[0]?.body ?? "", token: "0f1e2d3c4b5a69788796a5b4c3d2e1f0" }]);
  });

  it("comes from the SIM page's script where there is no form, and nothing is written without one", async () => {
    const { client, state, mock } = routerWithPages({ bridge: true, overview });
    const inner = mock.handler;
    mock.handler = (req) => (req.path === MODE_PAGE ? { status: 404, text: "" } : inner(req));
    await client.withSession((s) => s.setAntennaMode!("internal", newCheck()));
    assert.equal(state.posts[0]?.token, "0f1e2d3c4b5a69788796a5b4c3d2e1f0");
    mock.handler = (req) => (req.path === MODE_PAGE || req.path.endsWith("/system/sim") ? { status: 404, text: "" } : inner(req));
    await assert.rejects(client.withSession((s) => s.setAntennaMode!("auto", newCheck())), /named no request token: nothing was written/);
    assert.equal(state.posts.length, 1);
  });
});

describe("nradio records: nearby cells and the cell lock read back", () => {
  it("reads the cells around from the cellular status where the scan page is not there, and starts no scan", async () => {
    const { client, mock } = routerWithPages();
    const cells = await client.withSession((s) => s.neighbours());
    assert.deepEqual(cells?.map((n) => [n.rat, n.band, n.arfcn, n.pci, n.rsrpDbm]), [["NR", 78, 650000, 211, -90], ["LTE", 3, 1850, 142, -97]]);
    assert.ok(!mock.requests.some((r) => r.path.includes("cpescan")));
  });

  it("keeps the first failure where the status has no list either", async () => {
    const { client, pages } = routerWithPages();
    pages.withoutCellInfo = true;
    await assert.rejects(client.withSession((s) => s.neighbours()), /scaninfo: HTTP 404/);
  });

  it("goes by the mode a cell names, and reads the lists of every module", () => {
    const list = parseNradioNeighbours({ result: { neighbour: [[{ MODE: "NR SA", BAND: "78", EARFCN: "650000", PCI: "211" }], [{ MODE: "LTE", BAND: "1", EARFCN: "300", PCI: "142" }, { MODE: "NR SA", BAND: "28", EARFCN: "", PCI: "142" }]] } });
    // The last names no channel: only its mode says it is 5G
    assert.deepEqual(list?.map((n) => [n.rat, n.band]), [["NR", 78], ["LTE", 1], ["NR", 28]]);
  });

  it("reads the locks the router keeps: bands and mode from its pages, cells from its status", async () => {
    const { client, pages, mock } = routerWithPages();
    assert.deepEqual(await client.withSession((s) => s.lockState()), {
      lteBands: "all", nrBands: "all", lteCell: { locked: false }, nrCell: { locked: false }, networkMode: "auto", supportedLte: [1, 3, 8], supportedNr: [28, 41, 78],
    });
    assert.equal(mock.requests.filter((r) => r.path === CELL_INFO).length, 1);
    for (const [option, value] of [["custom_freq", "1"], ["freq", "sa-78,nsa-,lte-1:3"], ["mode", "sa_only"]] as const) pages.settings.set(option, value);
    const banded = await client.withSession((s) => s.lockState());
    assert.deepEqual([banded?.lteBands, banded?.nrBands, banded?.networkMode], [[1, 3], [78], "nr_sa"]);
    for (const [option, value] of [["custom_freq", "0"], ["custom_earfcn5", "1"], ["earfcn5", "650000"], ["pci5", "142"], ["band5", "78"]] as const) pages.settings.set(option, value);
    const celled = await client.withSession((s) => s.lockState());
    assert.deepEqual([celled?.lteBands, celled?.nrCell, celled?.lteCell], ["all", { locked: true, arfcn: 650000, pci: 142, band: 78 }, { locked: false }]);
    assert.equal(parseNradioCells({ result: { cfg: { lte: {} } } }), null);
  });

  it("shows a lock only the module's bridge holds, where a router has both", async () => {
    const { client, state } = routerWithPages({ bridge: true });
    state.netMode = "<response><NetworkMode>03</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>5</LTEBand><NR5GBand>7FFFFFFFFFFFFFFF</NR5GBand></response>";
    const locks = await client.withSession((s) => s.lockState());
    assert.deepEqual([locks?.lteBands, locks?.nrBands, locks?.networkMode], [[1, 3], "all", "lte"]);
  });
});

describe("nradio records: the settings pages as text", () => {
  it("reads a form as a browser would send it, scripts and buttons left out", () => {
    const page = parseFormPage(
      `<script>"<input name='a' value='1'>"</script><input type="hidden" name="token" value="t&amp;1"><input type=submit name="go" value="x"><input type="radio" name="r" value="a"><input type="radio" name="r" value="b" checked><input type="checkbox" name="c" value="1"><select name="s"><option value="x">x</option><option value="y" selected="selected">y</option></select><select name="first"><option value="p">p</option><option value="q">q</option></select><input name="late" value="z"><script>open`
    );
    assert.deepEqual(page.fields, [["token", "t&1"], ["r", "b"], ["s", "y"], ["first", "p"], ["late", "z"]]);
    assert.deepEqual([page.token, page.options.get("r"), page.options.get("s"), page.names.has("c")], ["t&1", ["a", "b"], ["x", "y"], true]);
    assert.throws(() => multipartOf([['a"b', "1"]]));
  });

  it("writes the band list as the page's own script does", async () => {
    const html = await (async (): Promise<string> => (await Promise.resolve(new NradioPages().answer({ method: "GET", path: LOCK_PAGE, query: new URLSearchParams(), body: "", headers: {} })))?.text ?? "")();
    const page = parseNradioLockPage(html);
    assert.ok(page);
    assert.deepEqual(parseBandGroups("sa-78,lte-1:3,junk"), [{ label: "sa", bands: [78] }, { label: "lte", bands: [1, 3] }]);
    assert.equal(bandListFor(page, [1, 3], [28, 78]), "sa-28:78,nsa-78,lte-1:3");
    assert.equal(bandListFor(page, [1], "all"), "sa-,nsa-,lte-1");
    assert.equal(bandListFor(page, "all", "all"), "");
    assert.equal(bandListFor({ ...page, freq: "sa-41,nsa-,lte-8" }, [1], null), "sa-41,nsa-,lte-1", "the 5G bands stay as they are");
    assert.equal(bandListFor(page, [7], null), null, "a band the page does not offer");
    assert.equal(bandListFor({ ...page, multi: false }, [1, 3], null), null, "one band at a time");
    assert.equal(bandListFor({ ...page, multi: false }, [1], [78]), "sa-78,nsa-78,lte-1");
    assert.equal(parseNradioLockPage("<html>404</html>"), null);
  });
});

describe("nradio records: a band lock in its forms", () => {
  const target = { lte: [1, 3], nr: [78], networkMode: null };

  it("goes to the lock page first: one request, read back there", async (t) => {
    const count = countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    const check = newCheck();
    await client.withSession((s) => s.setBandLock(target, check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback, check.endpoints, count.waits], [["cpelock"], ["page applied"], "match", [`nradio:${LOCK_PAGE}`], 0]);
    assert.deepEqual(["mobility", "earfreq_mode", "custom_freq", "freq"].map((name) => field(state.posts[0]?.body, name)), ["0", "band", "1", "sa-78,nsa-78,lte-1:3"]);
    assert.equal(pages.get("freq"), "sa-78,nsa-78,lte-1:3");
  });

  it("goes on to the bridge where the page changes nothing or refuses, each read back in its own place", async (t) => {
    countWaits(t);
    for (const [how, first] of [["ignore", "page no_effect"], ["refuse", "page refused"]] as const) {
      const { client, state, pages } = routerWithPages({ bridge: true });
      pages[how].add(LOCK_PAGE);
      const check = newCheck();
      await client.withSession((s) => s.setBandLock(target, check));
      assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback], [["cpelock", "net-mode"], [first, "api applied"], "match"], how);
      assert.equal(getXmlTag(state.netMode, "LTEBand"), "5");
    }
  });

  it("waits for a page that shows it late, instead of trying the next form", async (t) => {
    const count = countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.delay = 1;
    const check = newCheck();
    await client.withSession((s) => s.setBandLock(target, check));
    assert.deepEqual([state.posts.length, attempts(check), count.waits], [1, ["page applied"], 1]);
  });

  it("names the forms every one of which was refused, and writes nothing back", async (t) => {
    countWaits(t);
    const { client, state, pages, mock } = routerWithPages({ bridge: true });
    pages.refuse.add(LOCK_PAGE);
    const inner = mock.handler;
    let bridge = 0;
    mock.handler = (req) => (req.method === "POST" && req.path === NET_MODE ? ((bridge += 1), { text: "<error><code>112003</code></error>" }) : inner(req));
    await assert.rejects(
      client.withSession((s) => s.setBandLock(target, newCheck())),
      (err: unknown) => err instanceof CpeApiError && err.code === "112003" && /forms tried: page \(refused\), api \(112003\)/.test(err.message)
    );
    assert.deepEqual([state.posts.map((p) => short(p.path)), bridge], [["cpelock"], 1]);
  });

  it("leaves out the bridge a router does not have, and says when the page cannot hold the bands", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.ignore.add(LOCK_PAGE);
    const check = newCheck();
    await client.withSession((s) => s.setBandLock(target, check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback], [["cpelock"], ["page no_effect"], "mismatch"]);
    await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [7], nr: null, networkMode: null }, newCheck())), CpeControlValidationError);
    assert.equal(state.posts.length, 1);
  });

  it("puts the earlier locks back once where the page ends up with something else", async (t) => {
    countWaits(t);
    const { client, state, pages, mock } = routerWithPages();
    for (const [option, value] of [["custom_earfcn4", "1"], ["earfcn4", "300"], ["pci4", "142"], ["band4", "1"]] as const) pages.settings.set(option, value);
    const inner = mock.handler;
    // The page takes the cell lock off and forgets the bands
    mock.handler = (req) => inner(req.method === "POST" && req.path === LOCK_PAGE && field(req.body, "custom_freq") === "1" ? { ...req, body: req.body.replace("sa-78,nsa-78,lte-1:3", "sa-,nsa-,lte-8") } : req);
    const check = newCheck();
    await client.withSession((s) => s.setBandLock(target, check));
    assert.deepEqual(attempts(check), ["page differs", "restore applied"]);
    assert.deepEqual([state.posts.length, pages.get("earfcn4"), pages.get("pci4"), pages.get("custom_freq"), check.readback], [2, "300", "142", "", "mismatch"]);
  });

  it("writes the network mode on its own page after the bands", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ ...target, networkMode: "nr_sa" }, check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("mode"), check.readback], [["cpelock", "cpecfg"], "sa_only", "match"]);
  });

  it("keeps today's one request on a router without the pages, or whose page locks no bands", async () => {
    const plain = nradioRouter();
    const check = newCheck();
    await plain.client.withSession((s) => s.setBandLock(target, check));
    assert.deepEqual([plain.state.posts.map((p) => p.path), check.forms, check.readback], [[NET_MODE], undefined, "match"]);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.withoutBands = true;
    await client.withSession((s) => s.setBandLock(target, newCheck()));
    assert.deepEqual(state.posts.map((p) => p.path), [NET_MODE]);
  });
});

describe("nradio records: a cell lock in its forms", () => {
  it("goes to the status page's lock first, and believes the read-back, not its code 0", async (t) => {
    countWaits(t);
    const { client, state } = routerWithPages({ bridge: true });
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(NR_CELL, check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback], [["earfcn_lock"], ["route applied"], "match"]);
    assert.deepEqual([...formFields(state.posts[0]?.body ?? "")], [["model", "cpe"], ["sim_id", "1"], ["action", "1"], ["model_type", "5"], ["earfcn", "650000"], ["pci", "142"], ["band", "78"]]);
  });

  it("goes on to the lock page, and keeps the other generation's cell there", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.ignore.add(CELL_LOCK);
    for (const [option, value] of [["custom_earfcn5", "1"], ["earfcn5", "650000"], ["pci5", "142"], ["band5", "78"]] as const) pages.settings.set(option, value);
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(LTE_CELL, check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback], [["earfcn_lock", "cpelock"], ["route no_effect", "page applied"], "match"]);
    assert.deepEqual(["earfcn4", "pci4", "band4", "earfcn5", "pci5"].map((o) => pages.get(o)), ["1850", "211", "3", "650000", "142"]);
  });

  it("names the kind of lock where the router holds one at a time", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.work = "one";
    pages.ignore.add(CELL_LOCK);
    await client.withSession((s) => s.setCellLock(LTE_CELL, newCheck()));
    assert.equal(field(state.posts.at(-1)?.body, "earfreq_mode"), "earfcn4");
  });

  it("sends the bridge's lock last, without claiming it took", async (t) => {
    countWaits(t);
    for (const how of ["ignore", "refuse"] as const) {
      const { client, state, pages } = routerWithPages({ bridge: true });
      pages[how].add(CELL_LOCK).add(LOCK_PAGE);
      const check = newCheck();
      await client.withSession((s) => s.setCellLock(NR_CELL, check));
      assert.deepEqual(state.posts.map((p) => p.path), [CELL_LOCK, LOCK_PAGE, LOCK_FREQ], how);
      assert.deepEqual([attempts(check).at(-1), check.readback], ["api unknown", "unknown"], how);
    }
  });

  it("says which forms were refused where there is no bridge, and writes nothing back", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.refuse.add(CELL_LOCK).add(LOCK_PAGE);
    await assert.rejects(client.withSession((s) => s.setCellLock(NR_CELL, newCheck())), (err: unknown) => err instanceof CpeApiError && /forms tried: route \(refused\), page \(refused\)/.test(err.message));
    assert.equal(state.posts.length, 2);
  });

  it("writes the band lock back once where the cell lock took it off without locking the cell", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.settings.set("custom_freq", "1").set("freq", "sa-78,nsa-,lte-1:3");
    pages.differs.add(CELL_LOCK);
    pages.ignore.add(LOCK_PAGE);
    const inner = pages.answer.bind(pages);
    // The page takes the write-back only: its own cell form is ignored
    pages.answer = (req) => {
      if (req.method === "POST" && req.path === LOCK_PAGE && field(req.body, "custom_freq") === "1") pages.ignore.delete(LOCK_PAGE);
      return inner(req);
    };
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(NR_CELL, check));
    assert.deepEqual(attempts(check).slice(0, 3), ["route differs", "page differs", "restore applied"]);
    assert.deepEqual([pages.get("freq"), pages.get("earfcn5")], ["sa-78,nsa-,lte-1:3", ""]);
    assert.equal(state.posts.filter((p) => p.path === LOCK_PAGE).length, 2);
  });

  it("keeps today's one request where the router does not say which cell it is locked to", async () => {
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.withoutCellInfo = true;
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(NR_CELL, check));
    assert.deepEqual([state.posts.map((p) => p.path), check.forms, check.readback], [[LOCK_FREQ], undefined, "unknown"]);
  });
});

describe("nradio records: unlocking", () => {
  it("takes bands and cells off in one submit of the lock page, then the mode on its own", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.settings.set("custom_earfcn5", "1").set("earfcn5", "650000").set("pci5", "142").set("mode", "lte");
    const check = newCheck();
    await client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("earfcn5"), pages.get("mode"), check.readback], [["cpelock", "cpecfg"], "", "auto", "match"]);
    assert.deepEqual([field(state.posts[0]?.body, "custom_freq"), field(state.posts[0]?.body, "freq")], ["0", undefined]);
  });

  it("sends nothing where nothing is locked: each write takes the cellular link down", async () => {
    const { client, state } = routerWithPages();
    const check = newCheck();
    await client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([state.posts, check.readback], [[], "match"]);
  });

  it("leaves the mode alone where it may not be changed, and goes on to the status page's release", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.settings.set("custom_earfcn4", "1").set("earfcn4", "1850").set("pci4", "211").set("mode", "lte");
    pages.ignore.add(LOCK_PAGE);
    const check = newCheck();
    await client.withSession((s) => s.unlockAll(check, undefined, () => false));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), pages.get("mode"), check.readback], [["cpelock", "earfcn_lock"], ["page no_effect", "route applied"], "lte", "match"]);
  });

  it("says every form was refused and leaves the locks, or writes them back once where others came of it", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.settings.set("custom_freq", "1").set("freq", "sa-78,nsa-,lte-1:3");
    pages.refuse.add(LOCK_PAGE).add(CELL_LOCK);
    await assert.rejects(client.withSession((s) => s.unlockAll(newCheck())), (err: unknown) => err instanceof CpeApiError && /forms tried: page \(refused\), route \(refused\)/.test(err.message));
    assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("freq")], [["cpelock", "earfcn_lock"], "sa-78,nsa-,lte-1:3"]);
    pages.refuse.clear();
    pages.ignore.add(CELL_LOCK);
    state.posts.length = 0;
    const inner = pages.answer.bind(pages);
    // The page takes the release and keeps a band lock nobody asked for
    pages.answer = (req) => {
      const reply = inner(req);
      if (req.method === "POST" && req.path === LOCK_PAGE && field(req.body, "custom_freq") === "0") pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-8");
      return reply;
    };
    const check = newCheck();
    await client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([state.posts.length, attempts(check), pages.get("freq"), check.readback], [3, ["page differs", "route differs", "restore applied"], "sa-78,nsa-,lte-1:3", "mismatch"]);
  });

  it("releases one generation's cell and leaves the other, and a band lock, as they are", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.settings.set("custom_earfcn4", "1").set("earfcn4", "1850").set("pci4", "211").set("band4", "3");
    pages.settings.set("custom_earfcn5", "1").set("earfcn5", "650000").set("pci5", "142").set("band5", "78");
    const only = { cells: ["NR"] as const, recheck: () => undefined };
    await client.withSession((s) => s.unlockAll(newCheck(), only));
    assert.deepEqual([pages.get("earfcn5"), pages.get("earfcn4")], ["", "1850"]);
    const banded = routerWithPages();
    banded.pages.settings.set("custom_freq", "1").set("freq", "sa-78,nsa-,lte-1");
    await banded.client.withSession((s) => s.unlockAll(newCheck(), only));
    assert.deepEqual([state.posts.length, banded.state.posts, banded.pages.get("custom_freq")], [1, [], "1"]);
  });

  it("clears what the bridge holds as well, where a router has both", async (t) => {
    countWaits(t);
    const { client, state } = routerWithPages({ bridge: true });
    state.netMode = "<response><NetworkMode>03</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>5</LTEBand><NR5GBand>7FFFFFFFFFFFFFFF</NR5GBand></response>";
    const check = newCheck();
    await client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([state.posts.map((p) => p.path), getXmlTag(state.netMode, "NetworkMode"), check.readback], [[NET_MODE, LOCK_FREQ, LOCK_FREQ], "00", "match"]);
  });
});

describe("nradio records: the network mode in its forms", () => {
  it("changes the mode alone on the page: every other setting goes back as it was", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setNetworkMode("nr_sa", check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback], [["cpecfg"], ["page applied"], "match"]);
    assert.deepEqual(["mode", "nrrc", "roaming", "ippass"].map((o) => pages.get(o)), ["sa_only", "1", "1", "0"]);
  });

  it("goes on to the bridge's code, and there alone where the page does not offer the mode", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.ignore.add(MODE_PAGE);
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setNetworkMode("lte", check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), check.readback], [["cpecfg", "net-mode"], ["page no_effect", "api applied"], "match"]);
    pages.modes = ["auto", "sa_only", "lte"];
    const nsa = newCheck();
    await client.withSession((s) => cellularOf(s).setNetworkMode("nr_nsa", nsa));
    assert.deepEqual(attempts(nsa), ["api applied"]);
  });

  it("says what was refused, and puts another mode back once", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages();
    pages.refuse.add(MODE_PAGE);
    await assert.rejects(client.withSession((s) => cellularOf(s).setNetworkMode("lte", newCheck())), /forms tried: page \(refused\)/);
    assert.equal(state.posts.length, 1);
    pages.refuse.clear();
    const inner = pages.answer.bind(pages);
    let submits = 0;
    pages.answer = (req) => {
      if (req.method === "POST" && req.path === MODE_PAGE) submits += 1;
      if (submits === 1) pages.differs.add(MODE_PAGE);
      else pages.differs.delete(MODE_PAGE);
      return inner(req);
    };
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setNetworkMode("lte", check));
    assert.deepEqual([attempts(check), pages.get("mode"), check.readback], [["page differs", "restore applied"], "auto", "mismatch"]);
  });

  it("offers the modes of the page, and those of a bridge beside it", async () => {
    const { client, pages } = routerWithPages();
    pages.modes = ["auto", "lte", "wcdma"];
    assert.deepEqual(await client.withSession((s) => cellularOf(s).read()), { networkMode: "auto", networkModes: ["auto", "lte", "wcdma"] });
    await assert.rejects(client.withSession((s) => cellularOf(s).setNetworkMode("nr_sa", newCheck())), /offers no "nr_sa" network mode/);
    const both = routerWithPages({ bridge: true });
    assert.deepEqual((await both.client.withSession((s) => cellularOf(s).read()))?.networkModes, ["auto", "nr_nsa", "nr_sa", "lte"]);
  });
});

describe("nradio records: through the daemon", () => {
  it("starts the next write with the form that took, and lists the forms in the write's record", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages({ bridge: true });
    pages.ignore.add(LOCK_PAGE);
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] });
      assert.deepEqual(state.posts.map((p) => short(p.path)), ["cpelock", "net-mode"]);
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((f) => [f.form, f.result]), [["page", "no_effect"], ["api", "applied"]]);
      state.posts.length = 0;
      await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      assert.deepEqual(state.posts.map((p) => short(p.path)), ["net-mode"]);
      // The same for the other kinds of write
      pages.ignore.add(CELL_LOCK).add(MODE_PAGE);
      pages.ignore.delete(LOCK_PAGE);
      for (const [write, before, after] of [
        [() => fx.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 }), ["earfcn_lock", "cpelock"], ["cpelock"]],
        [() => fx.core.controls.setNetworkMode("lte", { confirm: true }), ["cpecfg", "net-mode"], ["net-mode"]],
      ] as const) {
        for (const wanted of [before, after]) {
          for (const option of ["earfcn5", "pci5", "band5"]) pages.settings.delete(option);
          state.netMode = state.netMode.replace(/<NetworkMode>\d+/, "<NetworkMode>00");
          state.posts.length = 0;
          await write();
          assert.deepEqual(state.posts.map((p) => short(p.path)), wanted);
        }
      }
      pages.ignore.clear();
      pages.ignore.add(LOCK_PAGE);
      for (const wanted of [["cpelock", "earfcn_lock"], ["earfcn_lock"]]) {
        pages.settings.set("custom_earfcn5", "1").set("earfcn5", "650000").set("pci5", "142").set("band5", "78");
        state.posts.length = 0;
        await fx.core.controls.unlockAllLocks();
        assert.deepEqual(state.posts.map((p) => short(p.path)).filter((path) => path === "cpelock" || path === "earfcn_lock"), wanted);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("undoes a lock that left the router offline: the earlier bands back, or the cell released", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages();
    pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-1:3");
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      let saved: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = (change) => void (saved = change.saved ?? undefined);
      const bands = await fx.core.controls.lockBands({ lteBands: [8] });
      assert.equal(pages.get("freq"), "sa-,nsa-,lte-8");
      state.offline = true;
      const back = await fx.core.controls.rollBackLocks(bands.updatedAtIso, saved, "band", () => true, true);
      assert.deepEqual([back.applied, pages.get("freq")], [true, "sa-,nsa-,lte-1:3"]);
      state.offline = false;
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 });
      assert.equal(pages.get("earfcn5"), "650000");
      state.offline = true;
      const released = await fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell", () => true, true);
      assert.deepEqual([released.applied, pages.get("earfcn5")], [true, ""]);
    } finally {
      await fx.cleanup();
    }
  });

  it("undoes the page's lock with the bridge's request where the page no longer takes it back", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages({ bridge: true });
    pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-1:3");
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      let saved: SavedBandSetting | undefined;
      fx.core.controls.onExperimentalLock = (change) => void (saved = change.saved ?? undefined);
      const bands = await fx.core.controls.lockBands({ lteBands: [8] });
      state.offline = true;
      state.posts.length = 0;
      pages.ignore.add(LOCK_PAGE);
      await fx.core.controls.rollBackLocks(bands.updatedAtIso, saved, "band", () => true, true).catch(() => undefined);
      assert.deepEqual([state.posts.map((p) => short(p.path)), getXmlTag(state.netMode, "LTEBand")], [["cpelock", "net-mode"], "5"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("locks and unlocks a cell on a router that has its pages only", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages();
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      const lock = await fx.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 });
      assert.deepEqual([lock.mode, lock.cellLock?.arfcn, lock.cellLock?.pci], ["cell_lock", 650000, 142]);
      const open = await fx.core.controls.unlockAllLocks();
      assert.deepEqual([open.mode, pages.get("earfcn5"), state.posts.map((p) => short(p.path))], ["unlocked", "", ["earfcn_lock", "cpelock"]]);
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      assert.deepEqual([pages.get("mode"), fx.linkChanges.at(-1)?.change], ["lte", { kind: "network_mode", previous: "auto" }]);
    } finally {
      await fx.cleanup();
    }
  });

});

/** A check whose write remembers `form`, and the forms credited to it. */
function remembering(form: string | null): { check: ReturnType<typeof newCheck>; took: string[] } {
  const check = newCheck();
  const took: string[] = [];
  bindFormMemory(check, { known: () => form, took: (kind, name) => void took.push(`${kind}=${name}`) });
  return { check, took };
}

const bridgeMode = (state: { netMode: string }): string | null => getXmlTag(state.netMode, "NetworkMode");
const CELL_ON = [["custom_earfcn5", "1"], ["earfcn5", "650000"], ["pci5", "142"], ["band5", "78"]] as const;

describe("nradio records: a mode and bands kept in two places", () => {
  it("sends the page first while it holds another mode, whichever form took before", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.settings.set("mode", "lte");
    const { check, took } = remembering("api");
    await client.withSession((s) => cellularOf(s).setNetworkMode("auto", check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), attempts(check), took, pages.get("mode"), check.readback], [["cpecfg"], ["page applied"], ["network-mode=page"], "auto", "match"]);
  });

  it("does not call the bridge's mode a match while the page holds another, and puts both back", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.answer = ((inner) => (req) => {
      // The page keeps a mode nobody asked for, once
      if (req.method === "POST" && req.path === MODE_PAGE && field(req.body, "mode") === "lte") pages.differs.add(MODE_PAGE);
      else pages.differs.delete(MODE_PAGE);
      return inner(req);
    })(pages.answer.bind(pages));
    const { check, took } = remembering(null);
    const shown = await client.withSession(async (s) => {
      await cellularOf(s).setNetworkMode("lte", check);
      return (await cellularOf(s).read()).networkMode;
    });
    assert.deepEqual([attempts(check), took, check.readback], [["page differs", "api differs", "restore applied", "restore applied"], [], "mismatch"]);
    assert.deepEqual([shown, pages.get("mode"), bridgeMode(state)], ["auto", "auto", "00"]);
  });

  it("goes on to the bridge where the page is on automatic and the bridge holds the mode", async (t) => {
    countWaits(t);
    const { client, state } = routerWithPages({ bridge: true });
    state.netMode = state.netMode.replace("<NetworkMode>00", "<NetworkMode>03");
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setNetworkMode("auto", check));
    assert.deepEqual([attempts(check), bridgeMode(state), check.readback], [["page no_effect", "api applied"], "00", "match"]);
  });

  it("leaves the read-back open where the place that would say does not answer", async (t) => {
    countWaits(t);
    // The bridge stops answering: the page on automatic says nothing alone
    const quiet = routerWithPages({ bridge: true });
    quiet.pages.settings.set("mode", "lte");
    const inner = quiet.mock.handler;
    let written = false;
    quiet.mock.handler = (req) => {
      if (req.path === NET_MODE && written) return { text: "<error><code>100002</code></error>" };
      written ||= req.method === "POST" && req.path === MODE_PAGE;
      return inner(req);
    };
    const check = newCheck();
    await quiet.client.withSession((s) => cellularOf(s).setNetworkMode("auto", check));
    assert.deepEqual([attempts(check), check.readback], [["page unknown"], "unknown"]);
    // The mode page does not answer: the bridge's request goes out alone, and is no match by itself
    for (const [answersAgain, readback] of [[false, "unknown"], [true, "mismatch"]] as const) {
      const { client, pages, mock } = routerWithPages({ bridge: true });
      pages.settings.set("mode", "nsa");
      const answer = mock.handler;
      let sent = false;
      mock.handler = (req) => {
        sent ||= req.method === "POST" && req.path === NET_MODE;
        if (req.path === MODE_PAGE && !(sent && answersAgain)) throw new TypeError("fetch failed");
        return answer(req);
      };
      const alone = newCheck();
      await client.withSession((s) => cellularOf(s).setNetworkMode("lte", alone));
      assert.equal(alone.readback, readback);
    }
  });

  it("through the daemon: a mode the page missed once is not forgotten at the next write", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages({ bridge: true });
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    const last = () => fx.core.scheduler.genericWrites.at(-1);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      pages.ignore.add(MODE_PAGE);
      await fx.core.controls.setNetworkMode("nr_sa", { confirm: true });
      assert.deepEqual([pages.get("mode"), bridgeMode(state), last()?.readback], ["lte", "00", "mismatch"]);
      pages.ignore.clear();
      await fx.core.controls.setNetworkMode("auto", { confirm: true });
      assert.deepEqual([pages.get("mode"), bridgeMode(state), last()?.readback], ["auto", "00", "match"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("sends the lock page first while it holds a band or a cell, whichever form took before", async (t) => {
    countWaits(t);
    for (const held of [[["custom_freq", "1"], ["freq", "sa-,nsa-,lte-3"]], CELL_ON] as const) {
      const { client, state, pages } = routerWithPages({ bridge: true });
      for (const [option, value] of held) pages.settings.set(option, value);
      const { check } = remembering("api");
      await client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, check));
      assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("freq"), check.readback], [["cpelock"], "sa-,nsa-,lte-1", "match"]);
    }
  });

  it("puts the bridge's bands back where the page goes on holding others", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-8");
    pages.ignore.add(LOCK_PAGE);
    const before = state.netMode;
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, check));
    assert.deepEqual([attempts(check), state.netMode, check.readback], [["page no_effect", "api differs", "restore applied"], before, "mismatch"]);
  });

  it("opens the bridge's bands too where the page's own are open already", async (t) => {
    countWaits(t);
    const { client, state } = routerWithPages({ bridge: true });
    state.netMode = state.netMode.replace("<LTEBand>7FFFFFFFFFFFFFFF", "<LTEBand>5");
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: "all", nr: null, networkMode: null }, check));
    assert.deepEqual([attempts(check), check.readback], [["page no_effect", "api applied"], "match"]);
  });

  it("writes the mode page after the bridge's bands where the page holds another mode", async (t) => {
    countWaits(t);
    const { client, state, pages } = routerWithPages({ bridge: true });
    pages.settings.set("mode", "nsa");
    pages.ignore.add(LOCK_PAGE);
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: "lte" }, check));
    assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("mode"), check.readback], [["cpelock", "net-mode", "cpecfg"], "lte", "match"]);
  });
});

describe("nradio records: a cell status that does not answer", () => {
  /** Fails the status call `times` times after the first write (`Infinity`: from then on). */
  const failingStatus = (router: ReturnType<typeof routerWithPages>, times: number): void => {
    const inner = router.mock.handler;
    let left = 0;
    let armed = true;
    router.mock.handler = (req) => {
      if (req.method === "POST" && [LOCK_PAGE, CELL_LOCK].includes(req.path) && armed) {
        armed = false;
        left = times;
      }
      if (req.path === CELL_INFO && left > 0) {
        left -= 1;
        return { status: 500, text: "" };
      }
      return inner(req);
    };
  };

  it("does not take the silence for a cell lock that failed: nothing goes out over it", async (t) => {
    countWaits(t);
    const router = routerWithPages();
    failingStatus(router, Infinity);
    const { check, took } = remembering(null);
    await router.client.withSession((s) => s.setCellLock(NR_CELL, check));
    assert.deepEqual([router.state.posts.map((p) => short(p.path)), attempts(check), took, check.readback], [["earfcn_lock"], ["route unknown"], [], "unknown"]);
    assert.deepEqual([router.pages.get("earfcn5"), router.pages.get("pci5")], ["650000", "142"]);
  });

  it("does not take it for a release either: read again, the lock is still there and the next form goes out", async (t) => {
    countWaits(t);
    const router = routerWithPages();
    for (const [option, value] of CELL_ON) router.pages.settings.set(option, value);
    router.pages.ignore.add(LOCK_PAGE);
    failingStatus(router, 1);
    const { check, took } = remembering(null);
    await router.client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([attempts(check), took, router.pages.get("earfcn5"), check.readback], [["page no_effect", "route applied"], ["unlock=route"], "", "match"]);
    // Silent for good: open, and nothing remembered
    const silent = routerWithPages();
    for (const [option, value] of CELL_ON) silent.pages.settings.set(option, value);
    silent.pages.ignore.add(LOCK_PAGE);
    failingStatus(silent, Infinity);
    const open = remembering(null);
    await silent.client.withSession((s) => s.unlockAll(open.check));
    assert.deepEqual([attempts(open.check), open.took, open.check.readback], [["page unknown"], [], "unknown"]);
  });

  it("still goes by the bands the page shows, but credits no form that changed nothing it could see", async (t) => {
    countWaits(t);
    const target = { lte: [1], nr: null, networkMode: null };
    const changed = routerWithPages();
    failingStatus(changed, Infinity);
    const first = remembering(null);
    await changed.client.withSession((s) => s.setBandLock(target, first.check));
    assert.deepEqual([attempts(first.check), first.took, first.check.readback], [["page applied"], ["band-lock=page"], "match"]);
    const same = routerWithPages();
    same.pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-1");
    failingStatus(same, Infinity);
    const again = remembering(null);
    await same.client.withSession((s) => s.setBandLock(target, again.check));
    assert.deepEqual([attempts(again.check), again.took, again.check.readback], [["page unknown"], [], "unknown"]);
  });
});

describe("nradio records: what a write's run takes from its write", () => {
  /** Bands 1 and 3 on the page, then band 8 locked through the daemon, and the connection gone. */
  const lockedOffline = async (t: TestContext, bridge: boolean) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages({ bridge });
    pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-1:3");
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    let saved: SavedBandSetting | undefined;
    fx.core.controls.onExperimentalLock = (change) => void (saved = change.saved ?? undefined);
    const lock = await fx.core.controls.lockBands({ lteBands: [8] });
    state.offline = true;
    state.posts.length = 0;
    // The page keeps only one of the two bands it is given back
    const inner = mock.handler;
    mock.handler = (req) => {
      const reply = inner(req);
      if (req.method === "POST" && req.path === LOCK_PAGE && field(req.body, "freq")?.endsWith("lte-1:3")) pages.settings.set("freq", "sa-,nsa-,lte-1");
      return reply;
    };
    return { fx, state, pages, rollBack: () => fx.core.controls.rollBackLocks(lock.updatedAtIso, saved, "band", () => true, true) };
  };

  it("does not lock the band again that a rollback is undoing", async (t) => {
    const { fx, state, pages, rollBack } = await lockedOffline(t, false);
    try {
      await assert.rejects(rollBack(), /did not confirm the entire rollback/);
      assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("freq")], [["cpelock"], "sa-,nsa-,lte-1"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("goes on to the bridge in a rollback whose page form changed the page itself", async (t) => {
    const { fx, state, pages, rollBack } = await lockedOffline(t, true);
    try {
      const records = fx.core.scheduler.genericWrites.length;
      await assert.rejects(rollBack(), /did not confirm the entire rollback/);
      assert.deepEqual([state.posts.map((p) => short(p.path)), pages.get("freq"), getXmlTag(state.netMode, "LTEBand")], [["cpelock", "net-mode"], "sa-,nsa-,lte-1", "5"]);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([fx.core.scheduler.genericWrites.length - records, record?.readback, record?.forms?.map((f) => `${f.form} ${f.result}`)], [1, "mismatch", ["page differs", "api differs"]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not lock the cell again that a rollback is undoing", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages();
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      const cell = await fx.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 });
      state.offline = true;
      const inner = mock.handler;
      // Both releases are answered, and leave another channel
      mock.handler = (req) => {
        const reply = inner(req);
        if (req.method === "POST" && [LOCK_PAGE, CELL_LOCK].includes(req.path) && !req.body.includes("650000")) for (const [option, value] of CELL_ON) pages.settings.set(option, option === "earfcn5" ? "641000" : value);
        return reply;
      };
      await assert.rejects(fx.core.controls.rollBackLocks(cell.updatedAtIso, undefined, "cell", () => true, true));
      assert.deepEqual([fx.core.scheduler.genericWrites.at(-1)?.forms?.map((f) => `${f.form} ${f.result}`), pages.get("earfcn5")], [["page differs", "route differs"], "641000"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not put the mode back that cut the connection", async (t) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages();
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      const { change } = fx.linkChanges.at(-1) ?? {};
      assert.ok(change);
      state.offline = true;
      pages.differs.add(MODE_PAGE);
      await fx.core.controls.revertLinkChange(change);
      assert.deepEqual([fx.core.scheduler.genericWrites.at(-1)?.forms?.map((f) => `${f.form} ${f.result}`), pages.get("mode")], [["page differs"], "nsa"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("sends no further form once the owner has switched the write off", async (t) => {
    const { mock, state, pages } = routerWithPages({ bridge: true });
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const { device } = fx.core.scheduler;
      const model = device.current?.model ?? "";
      let feature: "networkMode" | "bandLock" | "cellLock" = "networkMode";
      // Switched off while the first form is given time to show
      t.mock.method(LanHttp.prototype, "sleep", () => {
        device.setDisabledWrites([{ model, feature }]);
        return Promise.resolve();
      });
      for (const [next, first, write] of [
        ["networkMode", MODE_PAGE, () => fx.core.controls.setNetworkMode("lte", { confirm: true })],
        ["bandLock", LOCK_PAGE, () => fx.core.controls.lockBands({ lteBands: [1] })],
        ["cellLock", CELL_LOCK, () => fx.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 })],
      ] as const) {
        feature = next;
        device.setDisabledWrites([]);
        pages.ignore.add(first);
        state.posts.length = 0;
        await assert.rejects(write(), /Write permission changed/);
        assert.deepEqual(state.posts.map((p) => p.path), [first]);
      }
    } finally {
      await fx.cleanup();
    }
  });
});

describe("nradio records: requests that follow a run in the same write", () => {
  /** A daemon whose owner switches `features` off once `when` says so of a request the router has answered. */
  const switchedOff = async (t: TestContext, features: ReadonlyArray<"networkMode" | "bandLock" | "cellLock">, when: (req: { method: string; path: string }, posts: ReadonlyArray<string>) => boolean) => {
    countWaits(t);
    const { mock, state, pages } = routerWithPages({ bridge: true });
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    assert.ok(await fx.core.monitor.identifyDevice());
    const { device } = fx.core.scheduler;
    const model = device.current?.model ?? "";
    const inner = mock.handler;
    mock.handler = async (req) => {
      const reply = await inner(req);
      if (when(req, state.posts.map((p) => p.path))) device.setDisabledWrites(features.map((feature) => ({ model, feature })));
      return reply;
    };
    return { fx, state, pages, posts: (): string[] => state.posts.map((p) => short(p.path)), last: () => fx.core.scheduler.genericWrites.at(-1) };
  };
  const readsBack = (page: string) => (req: { method: string; path: string }, posts: ReadonlyArray<string>): boolean => req.method === "GET" && req.path === page && posts.includes(page);

  it("does not send the bridge's cell lock once cell locks are off, and says so", async (t) => {
    for (const how of ["ignore", "refuse", "differs"] as const) {
      const { fx, pages, posts, last } = await switchedOff(t, ["cellLock"], readsBack(LOCK_PAGE));
      try {
        // Nothing took, one way or another; the band lock the page held stays or comes back
        pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-3");
        if (how === "differs") pages.differs.add(CELL_LOCK);
        else pages[how].add(CELL_LOCK);
        const inner = pages.answer.bind(pages);
        // The lock page takes the earlier bands only
        pages.answer = (req) => (req.method === "POST" && req.path === LOCK_PAGE && field(req.body, "custom_freq") !== "1" ? (how === "refuse" ? { status: 403, text: "" } : { text: "" }) : inner(req));
        await assert.rejects(fx.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 }), /Write permission changed/);
        const restored = how === "differs" ? ["cpelock"] : [];
        assert.deepEqual([posts(), pages.get("freq"), last()?.outcome, last()?.readback], [["earfcn_lock", "cpelock", ...restored], "sa-,nsa-,lte-3", "failed", "none"], how);
      } finally {
        await fx.cleanup();
      }
    }
  });

  it("sends no further form of an unlock once locks are off", async (t) => {
    const { fx, pages, posts } = await switchedOff(t, ["bandLock", "cellLock"], readsBack(LOCK_PAGE));
    try {
      for (const [option, value] of CELL_ON) pages.settings.set(option, value);
      pages.ignore.add(LOCK_PAGE);
      await assert.rejects(fx.core.controls.unlockAllLocks(), /Write permission changed/);
      assert.deepEqual([posts(), pages.get("earfcn5")], [["cpelock"], "650000"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("asks again before each later request of an unlock: the mode, the bridge's bands, each of its cells", async (t) => {
    const cases = [
      { mode: "lte", masks: false, off: readsBack(LOCK_PAGE), sent: ["cpelock"] },
      { mode: "auto", masks: true, off: readsBack(LOCK_PAGE), sent: ["cpelock"] },
      { mode: "auto", masks: false, off: readsBack(LOCK_PAGE), sent: ["cpelock"] },
      { mode: "auto", masks: false, off: (req: { path: string }) => req.path === LOCK_FREQ, sent: ["cpelock", "lock-freq"] },
    ];
    for (const { mode, masks, off, sent } of cases) {
      const { fx, state, pages, posts } = await switchedOff(t, ["bandLock", "cellLock"], off);
      try {
        for (const [option, value] of CELL_ON) pages.settings.set(option, value);
        pages.settings.set("mode", mode);
        if (masks) state.netMode = state.netMode.replace("<LTEBand>7FFFFFFFFFFFFFFF", "<LTEBand>5");
        await assert.rejects(fx.core.controls.unlockAllLocks(), /Write permission changed/);
        assert.deepEqual([posts(), pages.get("earfcn5"), pages.get("mode")], [sent, "", mode]);
      } finally {
        await fx.cleanup();
      }
    }
  });

  it("does not go on to the mode page after the bands once the write is off", async (t) => {
    const { fx, pages, posts } = await switchedOff(t, ["bandLock"], readsBack(LOCK_PAGE));
    try {
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1], networkMode: "03" }), /Write permission changed/);
      assert.deepEqual([posts(), pages.get("freq"), pages.get("mode")], [["cpelock"], "sa-,nsa-,lte-1", "auto"]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("nradio records: a slow router", () => {
  /** Every request takes its time on a clock of its own; a settings write goes unanswered for the whole timeout. */
  const onSlowRouter = async (t: TestContext, secPerAnswer: number, run: (router: ReturnType<typeof routerWithPages>) => Promise<unknown>) => {
    const router = routerWithPages({ bridge: true });
    const epoch = Date.now();
    let elapsed = 0;
    const lastWrite = { atMs: 0 };
    t.mock.method(Date, "now", () => epoch + elapsed);
    t.mock.method(LanHttp.prototype, "sleep", (ms: number) => {
      elapsed += ms;
      return Promise.resolve();
    });
    const inner = router.mock.handler;
    router.mock.handler = async (req) => {
      const write = req.method === "POST" && [LOCK_PAGE, MODE_PAGE, CELL_LOCK, NET_MODE].includes(req.path);
      if (write) lastWrite.atMs = elapsed;
      const reply = await inner(req);
      elapsed += write ? 15_000 : secPerAnswer * 1000;
      if (write) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return reply;
    };
    // Every request went unanswered and the setting is back: the write says so
    await assert.rejects(run(router), /forms tried: .*; the setting reads as it did before/);
    t.mock.restoreAll();
    return { router, elapsedMs: elapsed, lastWriteMs: lastWrite.atMs };
  };

  it("puts the mode back before the session ends, in every place a form changed", async (t) => {
    for (const sec of [0.1, 0.5, 1, 3, 5]) {
      const check = newCheck();
      const { router, elapsedMs } = await onSlowRouter(t, sec, ({ client, pages, mock }) => {
        // Both places keep a mode nobody asked for
        pages.differs.add(MODE_PAGE);
        const inner = mock.handler;
        let submits = 0;
        mock.handler = (req) => {
          if (req.method === "POST" && req.path === MODE_PAGE && (submits += 1) > 1) pages.differs.delete(MODE_PAGE);
          return inner(req.method === "POST" && req.path === NET_MODE ? { ...req, body: req.body.replace("<NetworkMode>03", "<NetworkMode>0801") } : req);
        };
        return client.withSession((s) => cellularOf(s).setNetworkMode("lte", check));
      });
      t.diagnostic(`${sec} s per answer: ended after ${elapsedMs} ms; ${attempts(check).join(", ")}`);
      assert.deepEqual([router.pages.get("mode"), bridgeMode(router.state)], ["auto", "00"], `${sec} s`);
      assert.ok(elapsedMs < 90_000, `${sec} s per answer: ended after ${elapsedMs} ms`);
    }
  });

  it("puts the bands and the cells back before the session ends", async (t) => {
    for (const sec of [0.1, 0.5, 1, 3, 5]) {
      for (const kind of ["bands", "cell"] as const) {
        const check = newCheck();
        const { router, elapsedMs, lastWriteMs } = await onSlowRouter(t, sec, ({ client, pages, mock }) => {
          pages.settings.set("custom_freq", "1").set("freq", "sa-,nsa-,lte-3");
          const inner = mock.handler;
          mock.handler = async (req) => {
            const restoring = req.path === LOCK_PAGE && field(req.body, "freq") === "sa-,nsa-,lte-3";
            const failed = await Promise.resolve(inner(req)).then((reply) => ({ reply }), (error: unknown) => ({ error }));
            // Every form leaves band 8; only the earlier bands are taken
            if (req.method === "POST" && [LOCK_PAGE, CELL_LOCK].includes(req.path) && !restoring) pages.settings = new Map([["custom_freq", "1"], ["freq", "sa-,nsa-,lte-8"], ["mode", "auto"]]);
            if ("error" in failed) throw failed.error;
            return failed.reply;
          };
          return client.withSession((s) => (kind === "bands" ? s.setBandLock({ lte: [1], nr: null, networkMode: null }, check) : s.setCellLock(NR_CELL, check)));
        });
        t.diagnostic(`${kind}, ${sec} s per answer: ended after ${elapsedMs} ms, last write at ${lastWriteMs} ms; ${attempts(check).join(", ")}`);
        assert.equal(router.pages.get("freq"), "sa-,nsa-,lte-3", `${kind} ${sec} s`);
        assert.ok(lastWriteMs + 15_000 < 90_000, `${kind}, ${sec} s per answer: the last write was over after ${lastWriteMs + 15_000} ms`);
      }
    }
  });
});
