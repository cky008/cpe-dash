import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { CpeApiError } from "../src/session-errors.ts";
import { type WriteCheck, newWriteCheck } from "../src/device-access.ts";
import { checkFiberhomeSmsText, parseFiberhomeCarriers, parseFiberhomeLockState, parseFiberhomeProTelemetry, parseFiberhomeTelemetry } from "../src/drivers/fiberhome.ts";
import type { DriverCellLockTarget } from "../src/drivers/types.ts";
import { markRollback } from "../src/drivers/write-forms.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { cellularOf, daemonOn, fullSession } from "./helpers/driver-daemon.ts";
import { FIBERHOME_BASE_SA as BASE_SA, FIBERHOME_PASSWORD, FIBERHOME_URL, fiberhomeRouter } from "./helpers/fiberhome-router.ts";
import { smsWritesOf } from "./helpers/sms-brand-fixture.ts";

/**
 * FiberHome behaviour taken from public records (docs/dev/sources.md): the login's answers, the 5G
 * readings, cell locks with the radio named, the places a cell lock is kept in, SMS outside ASCII, an
 * ended session, the 3G-only mode and secondary carriers. Mock routers and placeholders only.
 */

const NR: DriverCellLockTarget = { rat: "NR", band: 78, arfcn: 650000, pci: 211, scsKhz: 30 };
const LTE: DriverCellLockTarget = { rat: "LTE", band: 1, arfcn: 300, pci: 142, scsKhz: null };
const attempts = (check: WriteCheck): string[] => (check.forms ?? []).map((a) => `${a.endpoint} ${a.form}:${a.result}:${a.code ?? ""}`);
const codeIs = (code: string) => (err: unknown): boolean => err instanceof CpeApiError && err.code === code;

/** EN-DC on LTE B1 with a 5G leg on n78, the lists as given. */
const NSA = { ...BASE_SA, WorkMode: "NSA", BAND: "1", RSRP: "-90", RSRQ: "-11", SINR: "15", NR_Band: "78" };

let pauses: number[] = [];
let sleep: { mock: { restore: () => void } };
before(() => {
  // The time a cell lock gets to show passes at once here
  sleep = mock.method(LanHttp.prototype, "sleep", async (ms: number) => void pauses.push(ms));
});
after(() => sleep.mock.restore());

describe("fiberhome records: the login's answers", () => {
  it("takes 4 as a wrong password and 3 as a disabled administrator, and stops at both", async () => {
    const wrong = fiberhomeRouter({ login: { login_result: "4" } });
    await assert.rejects(wrong.client.withSession((s) => s.telemetry()), codeIs("108006"));
    const disabled = fiberhomeRouter({ login: { login_result: "3" } });
    await assert.rejects(disabled.client.withSessionDetailed((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.latchesBreaker && !err.isAuthWrongPassword);
    for (const router of [wrong, disabled]) assert.equal(router.mock.requests.filter((r) => r.body.includes("app_do_login")).length, 1);
  });

  it("asks who is signed in after 1, and stands back only for someone who is", async () => {
    for (const [status, occupied] of [["1", true], ["0", false]] as const) {
      const router = fiberhomeRouter({ login: { login_result: "1" } });
      // Nobody at the check before the login; the answer after it is the one that counts
      const inner = router.mock.handler;
      let asked = 0;
      router.mock.handler = (req) => (req.body.includes("app_get_login_status") && ++asked === 2 ? { json: { login_status: status, lockstatus: "0" } } : inner(req));
      const session = router.client.withSessionDetailed((s) => s.telemetry());
      if (occupied) assert.equal((await session).status, "yielded");
      else await assert.rejects(session, (err: unknown) => err instanceof CpeApiError && err.latchesBreaker && !err.isAuthWrongPassword);
      assert.equal(asked, 2);
      assert.equal(router.mock.requests.filter((r) => r.body.includes("app_do_login")).length, 1, "the password goes out once");
    }
  });
});

describe("fiberhome records: readings", () => {
  it("Pro: reads the 5G cell from its own nodes, and the LTE one beside it only where it is live", () => {
    const own = { NR_Band: "78", NR_PCI: "211", SSB_RSRP: "-79", SSB_RSRQ: "-10", SSB_SINR: "24" };
    const alone = parseFiberhomeProTelemetry({ ...own, BAND: "", PCI: "142", RSRP: "0", RSRQ: "-19", SINR: "3" });
    assert.deepEqual([alone.nr?.band, alone.nr?.pci, alone.nr?.rsrpDbm, alone.nr?.rsrqDb, alone.nr?.sinrDb], [78, 211, -79, -10, 24]);
    assert.equal(alone.lte, null, "an old LTE cell is not shown");
    const both = parseFiberhomeProTelemetry({ ...own, BAND: "1", PCI: "142", RSRP: "-90", RSRQ: "-11", SINR: "15" });
    assert.deepEqual([both.nr?.band, both.nr?.pci, both.nr?.sinrDb], [78, 211, 24]);
    assert.deepEqual([both.lte?.band, both.lte?.pci, both.lte?.rsrpDbm, both.lte?.rsrqDb, both.lte?.sinrDb], [1, 142, -90, -11, 15]);
  });

  it("reads a temperature in thousandths of a degree", () => {
    const at = (Temperature: string) => parseFiberhomeTelemetry({ ...BASE_SA, Temperature }).telemetry.temperatureC;
    assert.deepEqual([at("46500"), at("46"), at("0")], [46.5, 46, null]);
  });

  it("shows the 5G leg of EN-DC that the lists do not name", () => {
    const t = parseFiberhomeTelemetry({ ...NSA, BAND_NBR: "1", EARFCN_NBR: "300", PCI_NBR: "142", RSRP_NBR: "-90", RSRQ_NBR: "-11", SINR_NBR: "15" }).telemetry;
    assert.deepEqual([t.nr?.band, t.nr?.arfcn, t.nr?.pci, t.nr?.rsrpDbm, t.nr?.rsrqDb, t.nr?.sinrDb], [78, null, null, -79, null, 24]);
    assert.equal(t.lte?.pci, 142);
    const none = parseFiberhomeTelemetry({ ...NSA, NR_Band: "", SSB_RSRP: "", SSB_SINR: "", BAND_NBR: "1", EARFCN_NBR: "300", PCI_NBR: "142" }).telemetry;
    assert.equal(none.nr, null);
  });

  it("fills the 5G RSRQ from its own field only where the list has none", () => {
    assert.equal(parseFiberhomeTelemetry({ ...BASE_SA, RSRQ_NBR: "", SSB_RSRQ: "-13" }).telemetry.nr?.rsrqDb, -13);
    assert.equal(parseFiberhomeTelemetry({ ...BASE_SA, SSB_RSRQ: "-13" }).telemetry.nr?.rsrqDb, -10);
    assert.equal(parseFiberhomeTelemetry({ ...BASE_SA, RSRQ_NBR: "", RSRQ: "-13" }).telemetry.nr?.rsrqDb, null, "the plain field is not said to be the 5G cell's");
  });

  it("finds the serving rows of EN-DC by the PCIs the answer names, else by their place as before", () => {
    const lists = { BAND_NBR: "3,78,1,78", EARFCN_NBR: "1850,650000,300,650000", PCI_NBR: "211,142,142,211", RSRP_NBR: "-99,-95,-90,-79", RSRQ_NBR: "-18,-17,-11,-10", SINR_NBR: "1,2,15,24" };
    const named = parseFiberhomeTelemetry({ ...NSA, ...lists, PCI: "142", NR_PCI: "211" });
    assert.deepEqual([named.telemetry.lte?.arfcn, named.telemetry.lte?.pci, named.telemetry.nr?.pci, named.telemetry.nr?.rsrqDb], [300, 142, 211, -10]);
    assert.deepEqual(named.neighbours.map((n) => [n.rat, n.arfcn, n.pci]), [["LTE", 1850, 211], ["NR", 650000, 142]]);
    const unnamed = parseFiberhomeTelemetry({ ...NSA, ...lists });
    assert.deepEqual([unnamed.telemetry.lte?.arfcn, unnamed.telemetry.nr?.pci, unnamed.neighbours.length], [1850, 142, 2]);
  });

  it("lists the active secondary carriers, without idle slots and the serving cells", async () => {
    const row = (sccState: string, sccBand: string, sccArfcn: string, sccPci: string, sccType = "", sccDlBandWidth = "20MHz") => ({ sccType, sccState, sccBand, sccArfcn, sccPci, sccDlBandWidth });
    const rows = [row("activated", "3", "1850", "142", "LTE"), row("deactivated", "1", "300", "142", "LTE"), row("-", "-", "-", "-", "-"), row("actived", "78", "650000", "211", "NR", "255"), row("activated", "78", "650000", "142", "NR")];
    const router = fiberhomeRouter({ scc: rows });
    const t = await router.client.withSession((s) => s.telemetry());
    // The last row is the serving cell of the base info
    assert.deepEqual(t?.carriers.map((c) => [c.rat, c.band, c.arfcn, c.pci, c.bandwidthMhz]), [["LTE", 3, 1850, 142, 20], ["NR", 78, 650000, 211, null]]);
    assert.deepEqual((await fiberhomeRouter().client.withSession((s) => s.telemetry()))?.carriers, [], "a firmware without the table");
    for (const odd of [null, {}, { data: "x" }, { data: [1] }]) assert.deepEqual(parseFiberhomeCarriers(odd, { lte: null, nr: null }), []);
    assert.equal(parseFiberhomeProTelemetry({ NR_Band: "78", NR_PCI: "142", SSB_RSRP: "-79" }, { data: rows }).carriers.length >= 2, true);
  });

  it("names a session the router ended when a reading answers with its timeout flag", async () => {
    for (const answer of [{ json: { timeout: true } }, { json: { timeout: "true" } }, { text: "timeout" }]) {
      const router = fiberhomeRouter();
      const inner = router.mock.handler;
      router.mock.handler = (req) => (req.query.get("ajaxmethod") === "app_get_base_info" ? answer : inner(req));
      await assert.rejects(router.client.withSession((s) => s.telemetry()), codeIs("timeout"));
    }
    // A flag that is off, and the word inside a reading, end nothing
    const fine = fiberhomeRouter({ base: { timeout: "false", Note: "no timeout" } });
    assert.equal((await fine.client.withSession((s) => s.telemetry()))?.model, "LG6121F");
  });

  it("shows a router kept on 3G", async () => {
    const router = fiberhomeRouter();
    router.store["app_get_network_info"] = { networkMode: "4", ENDC: "1" };
    assert.equal((await router.client.withSession((s) => cellularOf(s).read()))?.networkMode, "wcdma");
    router.store["app_get_network_info"] = { networkMode: "1", ENDC: "1" };
    assert.equal((await router.client.withSession((s) => cellularOf(s).read()))?.networkMode, null);
  });
});

describe("fiberhome records: SMS outside ASCII", () => {
  it("lets text in any script through, and never what the router's command line acts on", () => {
    for (const text of ["你好", "Dé Máirt", "emoji \u{1F600}"]) checkFiberhomeSmsText(text);
    for (const text of ["你好`id`", "é $5", "“\"”", "你\\好"]) assert.throws(() => checkFiberhomeSmsText(text), /command line/, text);
    for (const text of ["你\n好", "a\u0000b", "\u0085", "\ud83d"]) assert.throws(() => checkFiberhomeSmsText(text), /on one line/);
  });

  it("sends the text as it is, once, naming UCS-2 only where it is not plain ASCII", async () => {
    for (const [text, encode_schema] of [["你好", "GSM_UCS2"], ["café", "GSM_UCS2"], ["On my way", "GSM_8BIT"]] as const) {
      const router = fiberhomeRouter({ lock: ["nodes"] });
      const options = { statusTimeoutMs: 1000, sleep: async (): Promise<void> => undefined, onAccepted: (): void => undefined };
      const outcome = await router.client.withSession((s) => smsWritesOf(s).send("+353830000001", text, newWriteCheck(), options));
      assert.deepEqual(router.writes.filter((w) => w.method === "send_msg").map((w) => w.data), [{ recv_number: "+353830000001", encode_schema, content: text }]);
      assert.equal(outcome?.state, "unconfirmed", "this router lists nothing sent");
    }
  });
});

describe("fiberhome records: a cell lock names its radio", () => {
  it("writes act into the list and reads the radio back from it", async () => {
    for (const [target, act] of [[NR, "2"], [LTE, "1"]] as const) {
      const router = fiberhomeRouter({ model: "LG6151M" });
      const check = newWriteCheck();
      await router.client.withSession((s) => s.setCellLock(target, check));
      assert.deepEqual(router.writes, [{ method: "app_set_cell_list", data: { enable: "1", lock_cell: [{ act, arfcn: String(target.arfcn), pci: String(target.pci) }] } }]);
      assert.equal(check.readback, "match");
      assert.equal(check.forms, undefined, "the model is known to have the list: one form");
    }
    const several = fiberhomeRouter({ model: "LG6151M" });
    await several.client.withSession((s) => fullSession(s).setCellLocks([LTE, { ...LTE, pci: 211 }], newWriteCheck()));
    assert.deepEqual((several.writes[0]?.data["lock_cell"] as Array<{ act: string }>).map((c) => c.act), ["1", "1"]);
  });

  it("splits a list of both radios where every row names its own, and leaves it open where one does not", () => {
    const state = (lock_cell: unknown) => parseFiberhomeLockState({}, { enable: "1", lock_cell }, {}, true);
    const mixed = state([{ act: "1", arfcn: "300", pci: "142" }, { act: "2", arfcn: "650000", pci: "211" }, { act: "2", arfcn: "650000", pci: "142" }]);
    assert.deepEqual(mixed.lteCell, { locked: true, arfcn: 300, pci: 142, band: null });
    assert.deepEqual(mixed.nrCell, { locked: true, arfcn: 650000, pci: 211, band: null, others: [{ arfcn: 650000, pci: 142 }] });
    const open = state([{ arfcn: "300", pci: "142" }, { arfcn: "650000", pci: "211" }]);
    assert.deepEqual([open.lteCell, open.nrCell], [null, null]);
    assert.deepEqual(state([{ arfcn: "650000", pci: "211" }]).nrCell, { locked: true, arfcn: 650000, pci: 211, band: null });
  });
});

describe("fiberhome records: the written forms of a cell lock", () => {
  const ALL = ["nodes", "list", "single"] as const;
  const lockOn = async (router: ReturnType<typeof fiberhomeRouter>, target = NR) => {
    const check = newWriteCheck();
    let error: unknown = null;
    await router.client.withSession((s) => s.setCellLock(target, check)).catch((err: unknown) => {
      error = err;
    });
    return { check, error };
  };

  it("sends the first form alone where the router takes it: a row with its radio, then the switch", async () => {
    const router = fiberhomeRouter({ lock: ALL });
    const { check, error } = await lockOn(router);
    assert.equal(error, null);
    assert.deepEqual(router.writes, [
      { method: "add_set_xmlnode", data: { url: "X_FH_MobileNetwork.LockCellList.LockCell.", setNode: { url: { act: "act", arfcn: "arfcn", pci: "pci" }, value: { act: "2", arfcn: "650000", pci: "211" } } } },
      { method: "set_value_by_xmlnode", data: { url: { LockEnable: "X_FH_MobileNetwork.LockCellList.LockEnable" }, value: { LockEnable: "1" } } },
    ]);
    assert.deepEqual(attempts(check), ["fiberhome:add_set_xmlnode nodes:applied:"]);
    assert.equal(check.readback, "match");
  });

  it("goes on to the next form when one is refused or shows nothing", async () => {
    for (const [answer, noted] of [[{ success: "false" }, "refused"], [{ success: "true" }, "no_effect"]] as const) {
      const router = fiberhomeRouter({ lock: ALL, intercept: (method) => (method === "add_set_xmlnode" ? { json: answer } : undefined) });
      pauses = [];
      const { check, error } = await lockOn(router);
      assert.equal(error, null);
      assert.deepEqual(attempts(check), [`fiberhome:add_set_xmlnode nodes:${noted}:`, "fiberhome:app_set_cell_list list:applied:"]);
      assert.deepEqual(router.writes.map((w) => w.method), ["add_set_xmlnode", "app_set_cell_list"], "the switch is not turned on over an empty table");
      assert.equal(check.readback, "match");
      assert.deepEqual(pauses, [800], "a form that does not show gets a second look");
    }
  });

  it("notes a form the router answered and ignored", async () => {
    const router = fiberhomeRouter({ lock: ["list", "single"], intercept: (method) => (method === "app_set_cell_list" ? { json: { result: "0" } } : undefined) });
    const { check } = await lockOn(router);
    assert.deepEqual(attempts(check), ["fiberhome:app_set_cell_list list:no_effect:", "fiberhome:app_set_lockcell single:applied:"]);
    assert.equal(check.readback, "match");
  });

  it("names the forms tried and writes nothing back when all were refused and nothing changed", async () => {
    const router = fiberhomeRouter({ lock: ["nodes", "list"], intercept: (method) => ({ json: method === "app_set_cell_list" ? { timeout: "timeout" } : { result: "1004" } }) });
    const { check, error } = await lockOn(router);
    assert.ok(error instanceof CpeApiError);
    assert.match(error.message, /forms tried: nodes \(1004\), list \(refused\)/);
    assert.deepEqual(router.writes.map((w) => w.method), ["add_set_xmlnode", "app_set_cell_list"]);
    assert.equal(check.forms?.length, 2);
  });

  it("writes the earlier setting back once where a form left something else", async () => {
    let first = true;
    const router = fiberhomeRouter({
      lock: ["list", "single"],
      intercept: (method, data) => {
        if (method === "app_set_lockcell") return { json: { result: "0" } };
        if (method === "app_set_cell_list" && first) {
          first = false;
          // The router keeps another cell than the one asked for
          router.store["app_get_cell_list"] = { ...data, lock_cell: [{ act: "2", arfcn: "650000", pci: "7" }] };
          return { json: { result: "0" } };
        }
        return undefined;
      },
    });
    const { check } = await lockOn(router);
    assert.deepEqual(attempts(check), ["fiberhome:app_set_cell_list list:differs:", "fiberhome:app_set_lockcell single:no_effect:", "fiberhome:app_set_cell_list restore:applied:"]);
    assert.deepEqual(router.writes.filter((w) => w.method === "app_set_cell_list").at(-1)?.data, { enable: "0", lock_cell: [] });
    assert.equal(router.writes.length, 3);
    assert.equal(check.readback, "mismatch");
  });

  it("puts the page's table back as it was, rows and all", async () => {
    const router = fiberhomeRouter({ lock: ["nodes", "single"], intercept: (method, data) => (method === "app_set_lockcell" ? { json: { result: "0" } } : method === "add_set_xmlnode" && JSON.stringify(data).includes("\"211\"") ? { json: { success: "false" } } : undefined) });
    router.nodes.rows.push({ child_node_idx: "8", act: "1", arfcn: "300", pci: "142" });
    router.nodes.next = 9;
    const { check, error } = await lockOn(router);
    assert.ok(error instanceof CpeApiError);
    assert.deepEqual(router.nodes.rows.map(({ act, arfcn, pci }) => [act, arfcn, pci]), [["1", "300", "142"]]);
    assert.equal(router.nodes.enable, "0");
    assert.equal(check.forms?.at(-1)?.form, "restore");
    assert.equal(check.forms?.at(-1)?.result, "applied");
  });

  it("uses the place that already holds a lock, and only that one", async () => {
    const router = fiberhomeRouter({ lock: ALL });
    router.store["app_get_lockcell"] = { LockCellEnable: "1", LockAct: "1", LockArfcn: "300", LockPci: "142" };
    const { check } = await lockOn(router);
    assert.deepEqual(router.writes, [{ method: "app_set_lockcell", data: { LockCellEnable: "1", LockAct: "2", LockArfcn: "650000", LockPci: "211" } }]);
    assert.deepEqual([check.readback, check.forms], ["match", undefined]);
  });

  it("replaces the cells of the page's table, from the last, with the switch off meanwhile", async () => {
    const router = fiberhomeRouter({ lock: ["nodes"] });
    router.nodes.enable = "1";
    router.nodes.next = 3;
    for (const pci of ["1", "2"]) router.nodes.rows.push({ child_node_idx: pci, act: "1", arfcn: "300", pci });
    const { check } = await lockOn(router);
    assert.deepEqual(router.writes.map((w) => w.data["index"] ?? w.method), ["set_value_by_xmlnode", 2, 1, "add_set_xmlnode", "set_value_by_xmlnode"]);
    assert.deepEqual([router.nodes.rows.length, router.nodes.enable, check.readback], [1, "1", "match"]);
    const unlock = newWriteCheck();
    await router.client.withSession((s) => s.unlockAll(unlock));
    assert.deepEqual([router.nodes.enable, unlock.readback], ["0", "match"]);
  });

  it("reads and releases the lock wherever the router keeps it, once per place", async () => {
    for (const place of ALL) {
      const router = fiberhomeRouter({ lock: ALL });
      if (place === "nodes") {
        router.nodes.enable = "1";
        router.nodes.rows.push({ child_node_idx: "1", act: "2", arfcn: "650000", pci: "211" });
      } else if (place === "list") router.store["app_get_cell_list"] = { enable: "1", lock_cell: [{ act: "2", arfcn: "650000", pci: "211" }] };
      else router.store["app_get_lockcell"] = { LockCellEnable: "1", LockAct: "2", LockArfcn: "650000", LockPci: "211" };
      const state = await router.client.withSession((s) => fullSession(s).lockState());
      assert.deepEqual([state?.lteCell, state?.nrCell], [{ locked: false }, { locked: true, arfcn: 650000, pci: 211, band: null }], place);
      const unlock = newWriteCheck();
      await router.client.withSession((s) => s.unlockAll(unlock));
      assert.deepEqual([router.writes.length, unlock.readback], [1, "match"], place);
    }
  });

  it("starts the next lock with the form that took, and keeps what was tried in the write's record", async () => {
    const router = fiberhomeRouter({ lock: ALL, intercept: (method) => (method === "add_set_xmlnode" ? { json: { success: "false" } } : undefined) });
    const daemon = daemonOn("fiberhome", router.mock.fetchImpl, FIBERHOME_URL, FIBERHOME_PASSWORD, "admin");
    try {
      await daemon.core.monitor.refreshTelemetry();
      const lock = () => daemon.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 });
      await lock();
      const forms = (): string[] => (daemon.core.scheduler.genericWrites.filter((r) => r.action === "lock_cell").at(-1)?.forms ?? []).map((a) => `${a.form}:${a.result}`);
      assert.deepEqual(forms(), ["nodes:refused", "list:applied"]);
      await daemon.core.controls.unlockAllLocks();
      const sent = router.writes.length;
      await lock();
      assert.deepEqual(forms(), ["list:applied"]);
      assert.deepEqual(router.writes.slice(sent).map((w) => w.method), ["app_set_cell_list"]);
    } finally {
      await daemon.cleanup();
    }
  });
});

describe("fiberhome records: a cell lock that goes wrong halfway", () => {
  const ALL = ["nodes", "list", "single"] as const;
  type Router = ReturnType<typeof fiberhomeRouter>;
  const lockOn = async (router: Router, opts: { rollback?: boolean } = {}) => {
    const check = newWriteCheck();
    if (opts.rollback) markRollback(check);
    const error: unknown = await router.client.withSession((s) => s.setCellLock(NR, check)).then(() => null, (err: unknown) => err);
    return { check, error };
  };
  const forms = (check: WriteCheck): string[] => (check.forms ?? []).map((a) => `${a.form}:${a.result}`);

  /** The page's table holds two cells with its switch on, and never takes the new one. */
  const heldTable = (places: ReadonlyArray<(typeof ALL)[number]> = ALL): Router => {
    const router = fiberhomeRouter({ lock: places, intercept: (method, data) => (method === "add_set_xmlnode" && JSON.stringify(data).includes('"650000"') ? { json: { success: "false" } } : undefined) });
    router.nodes.enable = "1";
    router.nodes.next = 3;
    for (const pci of ["142", "211"]) router.nodes.rows.push({ child_node_idx: String(router.nodes.rows.length + 1), act: "1", arfcn: "300", pci });
    return router;
  };
  const rowsOf = (router: Router): string[] => router.nodes.rows.map((row) => `${row.act}/${row.arfcn}/${row.pci}`);

  it("puts the lock the page's table held back once when the router refuses the new row", async () => {
    for (const places of [ALL, ["nodes"]] as const) {
      const router = heldTable(places);
      const { check, error } = await lockOn(router);
      assert.ok(error instanceof CpeApiError);
      assert.deepEqual([router.nodes.enable, rowsOf(router)], ["1", ["1/300/142", "1/300/211"]]);
      assert.deepEqual(forms(check), ["nodes:differs", "restore:applied"]);
      assert.equal(router.writes.filter((w) => JSON.stringify(w.data).includes('"650000"')).length, 1, "the new cell goes out once");
    }
  });

  it("puts nothing back in a rollback: what the table held is the lock being undone", async () => {
    const router = heldTable();
    const { check } = await lockOn(router, { rollback: true });
    assert.deepEqual([router.nodes.enable, rowsOf(router), forms(check)], ["0", [], ["nodes:differs"]]);
  });

  it("takes a list that shows the cell without its radio as locked, and sends no other form over it", async () => {
    const stored = (data: Record<string, unknown>) => ({ ...data, lock_cell: (data["lock_cell"] as Array<Record<string, unknown>>).map(({ arfcn, pci }) => ({ arfcn: Number(arfcn), pci })) });
    const router: Router = fiberhomeRouter({
      lock: ["list", "single"],
      intercept: (method, data) => {
        if (method !== "app_set_cell_list") return undefined;
        router.store["app_get_cell_list"] = stored(data);
        return { json: { result: "0" } };
      },
    });
    const { check } = await lockOn(router);
    assert.deepEqual([router.writes.map((w) => w.method), forms(check), check.readback], [["app_set_cell_list"], ["list:applied"], "match"]);
    // The other radio's cell, or another PCI, is still a difference
    for (const kept of [{ act: "1", arfcn: "650000", pci: "211" }, { arfcn: "650000", pci: "142" }]) {
      const other: Router = fiberhomeRouter({
        lock: ["list", "single"],
        intercept: (method, data) => {
          if (method !== "app_set_cell_list" || data["enable"] !== "1") return undefined;
          other.store["app_get_cell_list"] = { ...data, lock_cell: [kept] };
          return { json: { result: "0" } };
        },
      });
      assert.deepEqual(forms((await lockOn(other)).check), ["list:differs", "single:applied"]);
    }
  });

  it("takes the single cell without its radio the same way", async () => {
    const router: Router = fiberhomeRouter({
      lock: ["single", "list"],
      intercept: (method, data) => {
        if (method === "app_set_cell_list") return { json: { result: "0" } };
        if (method !== "app_set_lockcell") return undefined;
        const { LockAct: _radio, ...rest } = data;
        router.store["app_get_lockcell"] = rest;
        return { json: { result: "0" } };
      },
    });
    const { check } = await lockOn(router);
    assert.deepEqual([forms(check), check.readback], [["list:no_effect", "single:applied"], "match"]);
  });

  it("sends no further form once the owner has switched cell locks off, and puts the first one's change back", async () => {
    const router: Router = fiberhomeRouter({
      lock: ["list", "single"],
      intercept: (method, data) => {
        if (method !== "app_set_cell_list" || data["enable"] !== "1") return undefined;
        router.store["app_get_cell_list"] = { ...data, lock_cell: [{ act: "2", arfcn: "650000", pci: "142" }] };
        const { device } = daemon.core.scheduler;
        device.setDisabledWrites([{ model: device.current?.model ?? "", feature: "cellLock" }]);
        return { json: { result: "0" } };
      },
    });
    const daemon = daemonOn("fiberhome", router.mock.fetchImpl, FIBERHOME_URL, FIBERHOME_PASSWORD, "admin");
    try {
      await daemon.core.monitor.refreshTelemetry();
      await assert.rejects(daemon.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 }), /Write permission changed/);
      assert.deepEqual(router.writes.map((w) => [w.method, w.data["enable"]]), [["app_set_cell_list", "1"], ["app_set_cell_list", "0"]]);
    } finally {
      await daemon.cleanup();
    }
  });

  it("writes the page's table back before a slow router's session ends", async (t) => {
    for (const [secPerAnswer, tried] of [[1, ["nodes:differs", "list:no_effect", "single:no_effect", "restore:applied"]], [1.5, ["nodes:differs", "restore:applied"]]] as const) {
      // The router takes the row, ignores the switch and every other form
      const router = fiberhomeRouter({ lock: ALL, intercept: (method) => (method === "set_value_by_xmlnode" ? { json: { success: "true" } } : method.startsWith("app_set") ? { json: { result: "0" } } : undefined) });
      const epoch = Date.now();
      let requests = 0;
      pauses = [];
      const elapsedMs = (): number => requests * secPerAnswer * 1000 + pauses.reduce((sum, ms) => sum + ms, 0);
      const clock = t.mock.method(Date, "now", () => epoch + elapsedMs());
      const inner = router.mock.handler;
      router.mock.handler = (req) => {
        requests += 1;
        return inner(req);
      };
      const { check } = await lockOn(router);
      clock.mock.restore();
      assert.deepEqual(forms(check), tried, `${secPerAnswer} s per answer`);
      assert.deepEqual([router.nodes.rows, router.nodes.enable, check.readback], [[], "0", "mismatch"]);
      assert.ok(elapsedMs() < 90_000, `ended after ${elapsedMs()} ms`);
      t.diagnostic(`${secPerAnswer} s per answer: ended after ${elapsedMs()} ms`);
    }
  });
});
