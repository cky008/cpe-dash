import assert from "node:assert/strict";
import { type TestContext, describe, it } from "node:test";
import type { WriteCheck } from "../src/device-access.ts";
import { fibocomNrCellLockCommand, parseFibocomCcInfo, parseFibocomCellLock } from "../src/protocols/at/fibocom.ts";
import { parseQcfgMode } from "../src/protocols/at/quectel.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import { openwrtProtocol } from "../src/drivers/openwrt.ts";
import type { DriverSession } from "../src/drivers/types.ts";
import { bindFormMemory } from "../src/drivers/write-forms.ts";
import { cellularOf, daemonOn, newCheck } from "./helpers/driver-daemon.ts";
import { passLanWaits } from "./helpers/lan-waits.ts";
import { OPENWRT_PASSWORD, type OpenwrtRouterOptions, openwrtRouter } from "./helpers/openwrt-router.ts";

/**
 * Writes of the OpenWrt modules with more than one written form on record: which form goes to which model
 * and in what order, the read-back deciding, and the earlier setting written back when none took
 * (docs/dev/sources.md). Placeholder cells only.
 */

const ati = (make: string, model: string): string => `${make}\n${model}\nRevision: TEST01\n\nOK\n`;
const fibocom = (model: string, opts: OpenwrtRouterOptions = {}) => openwrtRouter({ brand: "fibocom", ati: ati("Fibocom Wireless Inc.", model), ...opts });
const quectel = (model: string, opts: OpenwrtRouterOptions = {}) => openwrtRouter({ brand: "quectel", ati: ati("Quectel", model), ...opts });

const isWrite = (cmd: string, name: string): boolean => cmd.startsWith(`AT+${name}=`) && !cmd.endsWith("=?");
const writes = (commands: ReadonlyArray<string>, name: string): string[] => commands.filter((cmd) => isWrite(cmd, name)).map((cmd) => cmd.slice(name.length + 4));
/** A module that answers `ERROR` to every write of `name` but those `takes` accepts. */
const only = (name: string, takes: (value: string) => boolean) => ({ refuseCommand: (cmd: string) => isWrite(cmd, name) && !takes(cmd.slice(name.length + 4)) });
const tried = (check: WriteCheck | undefined): string[] => (check?.forms ?? []).map((f) => `${f.form} ${f.result}`);

type Router = ReturnType<typeof openwrtRouter>;

/**
 * One write under the daemon's own limits (15 s a request, 90 s a session) on a clock that runs by itself: what
 * the module was sent and when, in seconds, how the write ended and after how long.
 */
async function onTheClock(t: TestContext, router: Router, name: string, work: (session: DriverSession, check: WriteCheck) => Promise<void>, onSend?: (value: string, n: number) => void) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const elapsed = (): number => Math.round((Date.now() - 1_000_000) / 1000);
  const sent: Array<[number, string]> = [];
  const inner = router.mock.handler;
  router.mock.handler = async (req) => {
    const params = (JSON.parse(req.body) as { params: [string, string, string, Record<string, unknown>] }).params;
    const cmd = String(params[3]["cmd"] ?? "");
    const reply = await inner(req);
    if (isWrite(cmd, name)) {
      sent.push([elapsed(), cmd.slice(name.length + 4)]);
      onSend?.(cmd.slice(name.length + 4), sent.length);
    }
    return reply;
  };
  const client = new DriverCpeClient({ protocol: openwrtProtocol, cpeUrl: "http://192.168.1.1", cpePassword: OPENWRT_PASSWORD, fetchImpl: router.mock.fetchImpl });
  const check = newCheck();
  const remembered: string[] = [];
  bindFormMemory(check, { known: () => null, took: (kind, form) => remembered.push(`${kind} ${form}`) });
  const end: { error?: unknown; done?: true } = {};
  const run = client.withSession((s) => work(s, check)).then(() => (end.done = true), (error: unknown) => (end.error = error, end.done = true));
  while (!end.done) {
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  await run;
  return { check, sent, remembered, error: end.error, seconds: elapsed() };
}

/** The module answers a write at once and shows it `seconds` later. */
function showsLate(router: Router, seconds: number): (value: string) => void {
  let shown = router.state.fibocomAct;
  return () => {
    if (router.state.fibocomAct === shown) return;
    const late = router.state.fibocomAct;
    router.state.fibocomAct = shown;
    setTimeout(() => {
      router.state.fibocomAct = late;
      shown = late;
    }, seconds * 1000);
  };
}

const SUPPORTED = "(1,2,4,10,14,16,17,20),(2,3,6),(2,3,6),(),(1,5,8),(101,103,107),(),(),(501,5041,5078)";
const NR78 = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 } as const;

describe("openwrt forms: AT+GTACT on an FM350", () => {
  it("locks 4G and 5G bands with the 3G list first under RAT 20, and reads that RAT as automatic", async () => {
    const { state, client } = fibocom("FM350-GL", { fibocomSupported: SUPPORTED, ...only("GTACT", (v) => v.startsWith("20,6,3,1,5,8,")) });
    state.fibocomAct = "17,3,6,101,103,5041,5078";
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.setBandLock({ lte: [3], nr: [78], networkMode: "auto" }, check);
      assert.deepEqual(writes(state.executedCommands, "GTACT"), ["20,6,3,1,5,8,103,5078"]);
      assert.deepEqual([check.readback, check.reason, tried(check)], ["match", null, ["with-3g applied"]]);
      assert.equal((await s.lockState()).networkMode, "auto");
      assert.equal((await cellularOf(s).read()).networkMode, "auto");
    });
  });

  it("keeps the 3G bands the module reports, and names the bands it has for every band", async () => {
    const { state, client } = fibocom("FM350-GL", { fibocomSupported: SUPPORTED });
    state.fibocomAct = "20,6,3,1,8,103,5041,5078";
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.setBandLock({ lte: "all", nr: null, networkMode: null }, check);
      assert.equal(state.fibocomAct, "20,6,3,1,8,101,103,107,5041,5078");
      assert.equal(check.readback, "match");
    });
  });

  it("keeps an FM350 set to 4G in its 4G forms", async () => {
    for (const [before, after, form] of [["4,3,3,1,8,101,103", "4,3,3,1,8,103", "with-3g"], ["2,,3,101,103", "2,3,3,103", "prefer-4g"]] as const) {
      const { state, client } = fibocom("FM350-GL", { fibocomSupported: SUPPORTED });
      state.fibocomAct = before;
      const check = newCheck();
      await client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check));
      assert.equal(state.fibocomAct, after);
      assert.deepEqual([check.readback, tried(check)], ["match", [`${form} applied`]]);
    }
  });

  it("sends the setting as reported next where that form is refused, and alone where no 3G list is known", async () => {
    const waits = passLanWaits();
    try {
      const refusing = fibocom("FM350-GL", { fibocomSupported: SUPPORTED, ...only("GTACT", (v) => v.startsWith("17,")) });
      refusing.state.fibocomAct = "17,3,6,101,103,5078";
      const check = newCheck();
      await refusing.client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check));
      assert.deepEqual(writes(refusing.state.executedCommands, "GTACT"), ["20,6,3,1,5,8,103,5078", "17,3,6,103,5078"]);
      assert.deepEqual([check.readback, tried(check)], ["match", ["with-3g refused", "as-read applied"]]);
      const unnamed = fibocom("FM350-GL");
      unnamed.state.fibocomAct = "17,3,6,101,103,5078";
      const one = newCheck();
      await unnamed.client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, one));
      assert.deepEqual([writes(unnamed.state.executedCommands, "GTACT"), one.forms], [["17,3,6,103,5078"], undefined]);
    } finally {
      waits.restore();
    }
  });

  it("gives the module time to show a change before the next form goes out, inside the session's limit", async () => {
    const { state, client } = fibocom("FM350-GL", { fibocomSupported: SUPPORTED, refuseCommand: (cmd) => {
      if (!isWrite(cmd, "GTACT")) return false;
      late = cmd.slice(9);
      return true;
    } });
    let late = "";
    const waits = passLanWaits((n) => { if (n === 3) state.fibocomAct = late; });
    try {
      state.fibocomAct = "20,6,3,1,5,8,101,5078";
      const check = newCheck();
      await client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check));
      assert.equal(writes(state.executedCommands, "GTACT").length, 1, "the slow form is not followed by another");
      assert.deepEqual([check.readback, waits.waits], ["match", [5000, 5000, 5000]]);
    } finally {
      waits.restore();
    }
    const never = fibocom("FM350-GL", { fibocomSupported: SUPPORTED, atErrors: ["AT+GTACT=1", "AT+GTACT=2"] });
    never.state.fibocomAct = "17,3,6,101,5078";
    const all = passLanWaits();
    try {
      await assert.rejects(never.client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, newCheck())), CpeApiError);
      assert.ok(all.waits.reduce((sum, ms) => sum + ms, 0) <= 45_000);
    } finally {
      all.restore();
    }
  });

  it("writes the earlier bands back in the form the module takes when none of the forms took", async () => {
    const { state, client } = fibocom("FM350-GL", { fibocomSupported: SUPPORTED, refuseCommand: (cmd) => {
      if (!isWrite(cmd, "GTACT")) return false;
      if (cmd.includes(",103,")) state.fibocomAct = "20,6,3,1,5,8,107,5078";
      return !cmd.startsWith("AT+GTACT=20,6,3,1,5,8,101,5078");
    } });
    state.fibocomAct = "17,3,6,101,5078";
    const waits = passLanWaits();
    try {
      const check = newCheck();
      await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check)), /with-3g.*as-read.*restore/);
      assert.deepEqual(writes(state.executedCommands, "GTACT").at(-1), "20,6,3,1,5,8,101,5078");
      assert.equal(state.fibocomAct, "20,6,3,1,5,8,101,5078");
      assert.deepEqual(tried(check), ["with-3g differs", "as-read differs", "restore applied"]);
    } finally {
      waits.restore();
    }
  });
});

describe("openwrt forms: the time an FM350 takes", () => {
  it("waits the 30 seconds on record for an answered form, so a change that shows late is that form's", async (t) => {
    const router = fibocom("FM350-GL", { fibocomSupported: SUPPORTED, atErrors: ["AT+GTACT=17"] });
    router.state.fibocomAct = "17,3,6,101,5078";
    const { check, sent, remembered } = await onTheClock(t, router, "GTACT", (s, c) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, c), showsLate(router, 20));
    assert.deepEqual(sent.map(([, value]) => value), ["20,6,3,1,5,8,103,5078"]);
    assert.deepEqual([check.readback, tried(check), remembered], ["match", ["with-3g applied"], ["gtact with-3g"]]);
  });

  it("sends no other form after one that was answered and never showed, and calls it a mismatch", async (t) => {
    const router = fibocom("FM350-GL", { fibocomSupported: SUPPORTED });
    router.state.fibocomAct = "17,3,6,101,5078";
    const { check, sent, remembered, seconds } = await onTheClock(t, router, "GTACT", (s, c) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, c), () => {
      router.state.fibocomAct = "17,3,6,101,5078";
    });
    assert.deepEqual([sent.length, check.readback, tried(check), remembered], [1, "mismatch", ["with-3g no_effect"], []]);
    assert.ok(seconds >= 30 && seconds < 40, `${seconds} s`);
  });

  it("gives a write with one form the same time: 5G standalone, and every band on an unlock", async (t) => {
    for (const work of [(s: DriverSession, c: WriteCheck) => cellularOf(s).setNetworkMode("nr_sa", c), (s: DriverSession, c: WriteCheck) => s.unlockAll(c)]) {
      const router = fibocom("FM350-GL", { fibocomSupported: SUPPORTED });
      router.state.fibocomAct = "20,6,3,1,5,8,103,5078";
      const { check, sent, seconds } = await onTheClock(t, router, "GTACT", work, showsLate(router, 25));
      assert.deepEqual([check.readback, check.forms, sent.length], ["match", undefined, 1]);
      assert.ok(seconds >= 25 && seconds < 35, `${seconds} s`);
      t.mock.timers.reset();
    }
  });

  it("writes the earlier bands back well before the session ends where the module goes silent after the first form", async (t) => {
    const router = fibocom("FM350-GL", { fibocomSupported: SUPPORTED });
    router.state.fibocomAct = "17,3,6,101,5078";
    let writesSeen = 0;
    let reads = 0;
    const inner = router.mock.handler;
    // The first form leaves other bands, and the next three reads get no answer
    router.mock.handler = (req) => (req.body.includes('"AT+GTACT?"') && writesSeen === 1 && ++reads <= 3 ? new Promise(() => {}) : inner(req));
    const { check, sent, error, seconds } = await onTheClock(t, router, "GTACT", (s, c) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, c), (_, n) => {
      writesSeen = n;
      if (n === 1) router.state.fibocomAct = "20,6,3,1,5,8,107,5078";
    });
    assert.equal(error, undefined);
    assert.deepEqual([tried(check), check.readback, router.state.fibocomAct], [["with-3g differs", "restore applied"], "mismatch", "20,6,3,1,5,8,101,5078"]);
    assert.ok(sent.length === 2 && (sent[1]?.[0] ?? 90) <= 40 && seconds < 60, JSON.stringify([sent, seconds]));
  });

  it("ends a 5G cell lock no form of which is answered inside the session, the earlier lock written back", async (t) => {
    const router = fibocom("FG370-EA");
    router.state.fibocomCellLock = "1,0,650000,211";
    const inner = router.mock.handler;
    let n = 0;
    router.mock.handler = async (req) => {
      if (!req.body.includes("AT+GTCELLLOCK=1,1,0,650000,142")) return await inner(req);
      router.state.fibocomCellLock = `1,0,650000,${++n === 1 ? 7 : 142 + n}`;
      return await new Promise(() => {});
    };
    const { check, sent, seconds } = await onTheClock(t, router, "GTCELLLOCK", (s, c) => s.setCellLock(NR78, c));
    assert.deepEqual([tried(check).at(-1), router.state.fibocomCellLock, sent.length], ["restore applied", "1,0,650000,211", 1]);
    assert.ok(seconds < 80, `${seconds} s`);
  });
});

describe("openwrt forms: a write undone, or switched off meanwhile", () => {
  const daemon = (router: Router) => daemonOn("openwrt", router.mock.fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root");
  /** From now on the module makes `value` of every `AT+GTACT` that `matches`. */
  const leaves = (router: Router, matches: (cmd: string) => boolean, value: string): void => {
    const inner = router.mock.handler;
    router.mock.handler = async (req) => {
      const reply = await inner(req);
      const cmd = router.state.executedCommands.at(-1) ?? "";
      if (req.body.includes("AT+GTACT=") && isWrite(cmd, "GTACT") && matches(cmd)) router.state.fibocomAct = value;
      return reply;
    };
  };

  it("does not write the bands that cut the connection back when their rollback does not take", async () => {
    const router = fibocom("FM160-CN", { qmodem: true });
    router.state.fibocomAct = "17,6,3,101,5078";
    const fx = daemon(router);
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [3] });
      assert.equal(router.state.fibocomAct, "17,,,103,5078");
      router.state.serving = "none";
      router.state.dial.up = false;
      router.state.executedCommands.length = 0;
      leaves(router, (cmd) => !cmd.includes("103"), "17,,,107,5078");
      await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "1" }, "band", () => true, true).catch(() => undefined);
      const sent = writes(router.state.executedCommands, "GTACT");
      assert.ok(sent.length > 0 && !sent.some((value) => value.includes("103")), JSON.stringify(sent));
      assert.equal(router.state.fibocomAct, "17,,,107,5078");
    } finally {
      await fx.cleanup();
    }
  });

  it("does not write the mode that cut the connection back when the way back does not take", async () => {
    const router = fibocom("FM160-CN", { qmodem: true });
    router.state.fibocomAct = "17,6,3,103,5078";
    const fx = daemon(router);
    try {
      await fx.core.controls.setNetworkMode("nr_sa", { confirm: true });
      router.state.serving = "none";
      router.state.dial.up = false;
      router.state.executedCommands.length = 0;
      leaves(router, (cmd) => cmd.startsWith("AT+GTACT=17"), "4,,,103");
      const outcome = await fx.core.controls.revertLinkChange({ kind: "network_mode", previous: "auto" });
      const sent = writes(router.state.executedCommands, "GTACT");
      assert.ok(sent.length > 0 && sent.every((value) => value.startsWith("17,")), JSON.stringify(sent));
      assert.deepEqual([outcome, router.state.fibocomAct], [{ applied: true, readback: "mismatch" }, "4,,,103"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("sends no second form once the owner switched the write off", async () => {
    for (const [name, feature, model, lock] of [
      ["GTACT", "bandLock", "FM350-GL", (fx: ReturnType<typeof daemon>) => fx.core.controls.lockBands({ lteBands: [3] })],
      ["GTCELLLOCK", "cellLock", "FG370-EA", (fx: ReturnType<typeof daemon>) => fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 })],
    ] as const) {
      const router = fibocom(model, { fibocomSupported: SUPPORTED, qmodem: true, refuseCommand: (cmd) => {
        if (!isWrite(cmd, name)) return false;
        fx.core.scheduler.device.setDisabledWrites([{ model, feature }]);
        return true;
      } });
      router.state.fibocomAct = "17,3,6,101,5078";
      const fx = daemon(router);
      const waits = passLanWaits();
      try {
        await assert.rejects(lock(fx));
        assert.equal(writes(router.state.executedCommands, name).length, 1, name);
      } finally {
        waits.restore();
        await fx.cleanup();
      }
    }
  });
});

describe("openwrt forms: what a refused cell lock says", () => {
  it("leaves the module's answer out of the error and the audit log, whose echo repeats the cell", async () => {
    const makes: ReadonlyArray<[Router, string]> = [
      [fibocom("FG370-EA", { qmodem: true }), "GTCELLLOCK"],
      [fibocom("FM160-CN", { qmodem: true }), "GTCELLLOCK"],
      [quectel("RM520N-GL", { qmodem: true }), "QNWLOCK"],
    ];
    for (const [router, name] of makes) {
      const inner = router.mock.handler;
      router.mock.handler = async (req) => {
        const body = JSON.parse(req.body) as { id: number; params: [string, string, string, Record<string, unknown>] };
        const cmd = String(body.params[3]["cmd"] ?? "");
        return cmd.startsWith(`AT+${name}=`) && /,\d{3,}/.test(cmd) ? { json: { jsonrpc: "2.0", id: body.id, result: [0, `${cmd}\r\nERROR\r\n`] } } : await inner(req);
      };
      const fx = daemonOn("openwrt", router.mock.fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root");
      try {
        for (const cell of [{ rat: "NR", band: 78, arfcn: 650000, pci: 142 }, { rat: "LTE", band: 3, arfcn: 1850, pci: 211 }] as const) {
          await assert.rejects(fx.core.controls.lockCell(cell), (err: unknown) => err instanceof Error && /refused/.test(err.message) && !/650000|142|1850|211/.test(err.message));
        }
        const failed = fx.audits.filter((event) => event.action === "lock_cell");
        assert.equal(failed.length, 2);
        assert.doesNotMatch(JSON.stringify([failed.map((event) => event.detail), fx.core.scheduler.genericWrites.map((write) => [write.endpoints, write.forms])]), /650000|142|1850|211/);
      } finally {
        await fx.cleanup();
      }
    }
  });
});

describe("openwrt forms: AT+GTACT on the other Fibocom modules", () => {
  it("leaves the preferences empty first on the models whose records say so", async () => {
    for (const model of ["FM160-CN", "FM190W-GL", "FG190W-NA", "FG131-NA", "FG370-EA"]) {
      const { state, client } = fibocom(model);
      state.fibocomAct = "17,6,3,101,103,5078";
      const check = newCheck();
      await client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check));
      assert.deepEqual(writes(state.executedCommands, "GTACT"), ["17,,,103,5078"], model);
      assert.deepEqual([check.readback, tried(check)], ["match", ["no-preference applied"]]);
    }
  });

  it("sends the setting as reported next, with the 3G bands only in a mode that has 3G", async () => {
    const { state, client } = fibocom("FM160-CN", only("GTACT", (v) => !v.includes(",,,")));
    state.fibocomAct = "20,6,3,1,8,101,5078";
    await client.withSession(async (s) => {
      const bands = newCheck();
      await s.setBandLock({ lte: [3], nr: null, networkMode: null }, bands);
      const mode = newCheck();
      await cellularOf(s).setNetworkMode("nr_sa", mode);
      assert.deepEqual(writes(state.executedCommands, "GTACT"), ["20,,,1,8,103,5078", "20,6,3,1,8,103,5078", "14,,,103,5078", "14,6,3,103,5078"]);
      assert.deepEqual([bands.readback, tried(bands), mode.readback, tried(mode)], ["match", ["no-preference refused", "as-read applied"], "match", ["no-preference refused", "as-read applied"]]);
    });
  });

  it("tries an FM150's and FM650's documented preferences after the ones the module reports", async () => {
    for (const model of ["FM150-AE", "FM650-CN"]) {
      const both = fibocom(model, only("GTACT", (v) => v.startsWith("17,6,3,")));
      both.state.fibocomAct = "17,6,2,1,8,101,5078";
      const check = newCheck();
      await both.client.withSession((s) => s.setBandLock({ lte: [3], nr: [78], networkMode: null }, check));
      assert.deepEqual(writes(both.state.executedCommands, "GTACT"), ["17,6,2,103,5078", "17,6,3,1,8,103,5078"], model);
      assert.deepEqual([check.readback, tried(check)], ["match", ["as-read refused", "prefer-5g applied"]]);
      const single = fibocom(model, only("GTACT", (v) => v.startsWith("14,,,")));
      const mode = newCheck();
      await single.client.withSession((s) => cellularOf(s).setNetworkMode("nr_sa", mode));
      assert.deepEqual([mode.readback, tried(mode)], ["match", ["as-read refused", "no-preference applied"]]);
    }
  });

  it("sends one form, once, to a model with none of these on record", async () => {
    const { state, client } = fibocom("FG150-AE", { atErrors: ["AT+GTACT=17"] });
    const check = newCheck();
    await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check)), (err: unknown) => err instanceof CpeApiError && err.code === "at-error");
    assert.deepEqual([writes(state.executedCommands, "GTACT"), check.forms], [["17,6,2,103,541,578"], undefined]);
  });

  it("ends as today's refusal, the forms named, when a module refuses them all; nothing is written back", async () => {
    const { state, client } = fibocom("FM160-CN", { atErrors: ["AT+GTACT=1"] });
    const before = state.fibocomAct;
    await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, newCheck())), (err: unknown) =>
      err instanceof CpeApiError && err.code === "at-error" && /no-preference.*as-read/.test(err.message));
    assert.deepEqual([writes(state.executedCommands, "GTACT").length, state.fibocomAct], [2, before]);
  });

  it("writes the setting back as reported, once, when a form changed it to something else", async () => {
    const { state, client } = fibocom("FM160-CN", { refuseCommand: (cmd) => {
      if (!isWrite(cmd, "GTACT") || !cmd.includes("103")) return false;
      state.fibocomAct = "17,,,107,5078";
      return true;
    } });
    state.fibocomAct = "17,6,3,1,101,5078";
    const check = newCheck();
    await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [3], nr: null, networkMode: null }, check)), CpeApiError);
    assert.equal(state.fibocomAct, "17,6,3,1,101,5078");
    assert.deepEqual(tried(check), ["no-preference differs", "as-read differs", "restore applied"]);
  });

  it("does not undo an accepted write because every band reads back as a list it cannot compare", async () => {
    const run = async (opts: OpenwrtRouterOptions): Promise<[string[], string[], string]> => {
      const router = fibocom("FM160-CN", { ...opts, refuseCommand: (cmd) => {
        if (cmd === "AT+GTACT?" && router.state.fibocomAct === "17,,,5078") router.state.fibocomAct = "17,,,101,103,107,5078";
        return false;
      } });
      const check = newCheck();
      await router.client.withSession((s) => s.setBandLock({ lte: "all", nr: [78], networkMode: null }, check));
      return [writes(router.state.executedCommands, "GTACT"), tried(check), check.readback];
    };
    assert.deepEqual(await run({ fibocomSupported: SUPPORTED }), [["17,,,5078"], ["no-preference applied"], "match"]);
    const [sent, forms] = await run({});
    assert.deepEqual([sent, forms], [["17,,,5078"], ["no-preference unknown"]]);
  });

  it("starts with the form that took the last time, and lists the forms in the write's record", async () => {
    const router = fibocom("FM160-CN", { qmodem: true, ...only("GTACT", (v) => !v.includes(",,,")) });
    const daemon = daemonOn("openwrt", router.mock.fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root");
    try {
      await daemon.core.controls.lockBands({ lteBands: [3] });
      assert.deepEqual(tried(daemon.applied.at(-1)?.check), ["no-preference refused", "as-read applied"]);
      router.state.executedCommands.length = 0;
      await daemon.core.controls.lockBands({ lteBands: [1] });
      assert.deepEqual(writes(router.state.executedCommands, "GTACT"), ["17,6,2,101,541,578"]);
      const record = daemon.core.scheduler.genericWrites.find((write) => write.forms?.length === 2);
      assert.deepEqual(record?.forms?.map((f) => [f.endpoint, f.form, f.result]), [["openwrt:AT+GTACT", "no-preference", "refused"], ["openwrt:AT+GTACT", "as-read", "applied"]]);
    } finally {
      await daemon.cleanup();
    }
  });
});

describe("openwrt forms: a 5G cell on a Fibocom module", () => {
  it("sends FG650 and FG370 the channel and the PCI alone first", async () => {
    for (const model of ["FG650-CN", "FG370-EA", "FG360-NA"]) {
      const { state, client } = fibocom(model);
      const check = newCheck();
      await client.withSession((s) => s.setCellLock(NR78, check));
      assert.deepEqual(writes(state.executedCommands, "GTCELLLOCK"), ["1,1,0,650000,142"], model);
      assert.deepEqual([check.readback, tried(check)], ["match", ["pair applied"]]);
    }
  });

  it("goes on to the band as a plain number on MediaTek modules, then to the module code, and reads both", async () => {
    const plain = fibocom("FG370-EA", only("GTCELLLOCK", (v) => v.endsWith(",1,78")));
    await plain.client.withSession(async (s) => {
      const check = newCheck();
      await s.setCellLock(NR78, check);
      assert.deepEqual([check.readback, tried(check)], ["match", ["pair refused", "plain-band applied"]]);
      assert.deepEqual((await s.lockState()).nrCell, { locked: true, arfcn: 650000, pci: 142, band: 78, scsKhz: 30 });
    });
    const coded = fibocom("FG650-CN", only("GTCELLLOCK", (v) => v.endsWith(",1,5078")));
    const check = newCheck();
    await coded.client.withSession((s) => s.setCellLock(NR78, check));
    assert.deepEqual([check.readback, tried(check)], ["match", ["pair refused", "coded-band applied"]]);
  });

  it("keeps the one form of every other model, the FM350's included", async () => {
    for (const [model, sent] of [["FM650-CN", "1,1,0,650000,142"], ["Model: FM650-CN", "1,1,0,650000,142"], ["FM190W-GL", "1,1,0,650000,142,1,5078"], ["FM160-CN", "1,1,0,650000,142,1,5078"], ["FM350-GL", "1,1,0,650000,142,1,5078"]] as const) {
      const { state, client } = fibocom(model);
      const check = newCheck();
      await client.withSession((s) => s.setCellLock(NR78, check));
      assert.deepEqual([writes(state.executedCommands, "GTCELLLOCK"), check.forms, check.readback], [[sent], undefined, "match"], model);
    }
  });

  it("names the forms when all are refused, and puts an earlier lock back when one changed it", async () => {
    const refusing = fibocom("FG370-EA", { atErrors: ["AT+GTCELLLOCK=1"] });
    await assert.rejects(refusing.client.withSession((s) => s.setCellLock(NR78, newCheck())), (err: unknown) =>
      err instanceof CpeApiError && err.code === "at-error" && /pair.*plain-band.*coded-band/.test(err.message));
    assert.equal(writes(refusing.state.executedCommands, "GTCELLLOCK").length, 3, "nothing written back");
    const other = fibocom("FG650-CN", { refuseCommand: (cmd) => {
      if (!isWrite(cmd, "GTCELLLOCK") || !cmd.includes("650000")) return false;
      other.state.fibocomCellLock = "1,0,650000,211";
      return true;
    } });
    other.state.fibocomCellLock = "0,0,1850,211";
    const check = newCheck();
    await assert.rejects(other.client.withSession((s) => s.setCellLock(NR78, check)), CpeApiError);
    assert.equal(other.state.fibocomCellLock, "0,0,1850,211");
    assert.deepEqual(tried(check), ["pair differs", "coded-band differs", "restore applied"]);
  });

  it("sends the one form FengSui always sent where the lock cannot be read beforehand", async () => {
    const { state, client } = fibocom("FG370-EA", { atErrors: ["AT+GTCELLLOCK?"] });
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(NR78, check));
    assert.deepEqual([writes(state.executedCommands, "GTCELLLOCK"), check.forms, check.readback], [["1,1,0,650000,142,1,5078"], undefined, "unknown"]);
  });

  it("starts with the form that took the last time", async () => {
    const router = fibocom("FG370-EA", { qmodem: true, ...only("GTCELLLOCK", (v) => v.endsWith(",1,78")) });
    const daemon = daemonOn("openwrt", router.mock.fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root");
    try {
      await daemon.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      router.state.executedCommands.length = 0;
      await daemon.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 });
      assert.deepEqual(writes(router.state.executedCommands, "GTCELLLOCK"), ["1,1,0,650000,211,1,78"]);
    } finally {
      await daemon.cleanup();
    }
  });

  it("tells a plain band number from the module's code, and leaves several locked cells without a write-back", () => {
    const band = (code: string) => {
      const cell = parseFibocomCellLock(`+GTCELLLOCK: 1,1,0,650000,142,1,${code}\r\n\r\nOK`)?.nrCell;
      return cell?.locked ? cell.band : undefined;
    };
    assert.deepEqual([band("78"), band("5078"), band("501"), band("50"), band("1"), band("50258")], [78, 78, 1, 50, 1, 258]);
    assert.equal(parseFibocomCellLock("+GTCELLLOCK: 1,1,0,650000,142\r\n+GTCELLLOCK: 1,1,0,650000,211\r\n\r\nOK")?.restore, null);
    assert.equal(parseFibocomCellLock("ERROR"), null);
    assert.equal(fibocomNrCellLockCommand("plain-band", { ...NR78, scsKhz: 120 }), null);
  });
});

describe("openwrt forms: the network mode of EC2x, EG2x, EG9x and EM05", () => {
  const LTE = { quectelLine: "lte" } as const;

  it("sets and reads it with the 4G modules' own setting, and offers the modes they have", async () => {
    const { state, client } = quectel("EC25", LTE);
    await client.withSession(async (s) => {
      for (const [mode, value] of [["lte", "3"], ["wcdma", "2"], ["auto", "0"]] as const) {
        const check = newCheck();
        await cellularOf(s).setNetworkMode(mode, check);
        assert.deepEqual([state.scanMode, check], [value, { endpoints: ["openwrt:AT+QCFG/nwscanmode"], readback: "match", reason: null }]);
        assert.equal((await cellularOf(s).read()).networkMode, mode);
      }
      assert.deepEqual((await cellularOf(s).read()).networkModes, ["auto", "lte", "wcdma"]);
      await assert.rejects(cellularOf(s).setNetworkMode("nr_sa", newCheck()), /4G only/);
      assert.deepEqual(state.executedCommands.filter((cmd) => cmd.startsWith("AT+QCFG=") && cmd.includes(",")), ['AT+QCFG="nwscanmode",3,1', 'AT+QCFG="nwscanmode",2,1', 'AT+QCFG="nwscanmode",0,1']);
      assert.ok(!state.executedCommands.some((cmd) => cmd.includes("QNWPREFCFG")));
    });
    const refusing = quectel("EC25", { ...LTE, atErrors: ['AT+QCFG="nwscanmode",'] });
    await assert.rejects(refusing.client.withSession((s) => cellularOf(s).setNetworkMode("lte", newCheck())), CpeApiError);
    assert.equal(parseQcfgMode('+QCFG: "nwscanmode",1\r\n\r\nOK'), null, "2G only has no name here");
  });

  it("locks bands with a mode, through the daemon, and an unlock sets it back to automatic", async () => {
    const router = quectel("EC25", { ...LTE, qmodem: true });
    const daemon = daemonOn("openwrt", router.mock.fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root");
    try {
      await daemon.core.controls.lockBands({ lteBands: [3], networkMode: "03" });
      assert.deepEqual([router.state.qcfgBand[1], router.state.scanMode], ["0x4", "3"]);
      assert.equal(daemon.applied.at(-1)?.check?.readback, "match");
      await daemon.core.controls.lockBands({ lteBands: [3], networkMode: "00" });
      assert.deepEqual([router.state.scanMode, daemon.applied.at(-1)?.check?.readback], ["0", "match"]);
      router.state.scanMode = "3";
      await daemon.core.controls.unlockAllLocks();
      assert.equal(router.state.scanMode, "0");
      router.state.scanMode = "2";
      await daemon.core.controls.unlockAllLocks();
      assert.equal(router.state.scanMode, "2", "3G only is no lock of FengSui's");
    } finally {
      await daemon.cleanup();
    }
  });
});

describe("openwrt forms: an FM350's signal-to-noise", () => {
  it("reads a value only one of its two units can hold, and leaves the rest out", () => {
    const nr = (value: string) => parseFibocomCcInfo(`+GTCCINFO: 1,9,272,01,2711,800001E,650000,142,5078,500,${value},74,74,67\r\n\r\nOK`, "FM350-GL").nr?.sinrDb;
    assert.deepEqual([nr("-5"), nr("82"), nr("18"), nr("0"), nr("255"), nr("")], [-5, 18, null, null, null, null]);
    const lte = (value: string) => parseFibocomCcInfo(`+GTCCINFO: 1,4,272,01,2711,800001E,300,211,101,100,${value},58,58,20\r\n\r\nOK`, "FM350-GL").lte?.sinrDb;
    assert.deepEqual([lte("50"), lte("-30"), lte("24"), lte("-10"), lte("255")], [25, -15, null, null, null]);
  });
});
