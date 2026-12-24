import assert from "node:assert/strict";
import { type TestContext, describe, it } from "node:test";
import { CpeApiError, CpeTransportError } from "../src/session-errors.ts";
import type { WriteCheck } from "../src/device-access.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import { tozedProtocol } from "../src/drivers/tozed.ts";
import type { DriverCellLockTarget } from "../src/drivers/types.ts";
import { bindFormMemory } from "../src/drivers/write-forms.ts";
import { cellularOf, daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { TOZED_PASSWORD, TOZED_URL, tozedRouter } from "./helpers/tozed-router.ts";

/**
 * Writes with more than one written form on record on ZLT routers (`sendInForms`): the 5G cell lock,
 * the write token where `233` hands out none, the network mode where two commands show one. Mock router only.
 */

type Router = ReturnType<typeof tozedRouter>;
type Session = Parameters<Parameters<Router["client"]["withSession"]>[0]>[0];

const NR: DriverCellLockTarget = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 };
const LTE: DriverCellLockTarget = { rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null };

const writes = (router: Router, cmd: number): Array<Record<string, unknown>> => router.posts.filter((p) => p["cmd"] === cmd);
const reads = (router: Router, cmd: number): number => router.mock.requests.filter((r) => r.body.includes(`"cmd":${cmd},"method":"GET"`)).length;
const tried = (check: { forms?: WriteCheck["forms"] } | undefined): string[] => (check?.forms ?? []).map((a) => `${a.form}:${a.result}`);
/** The fields of a write that are the setting: which form it is. */
const fields = (body: Record<string, unknown> | undefined): string[] => Object.keys(body ?? {}).filter((key) => key.startsWith("nr_"));

async function write(router: Router, work: (session: Session, check: WriteCheck) => Promise<void>): Promise<WriteCheck> {
  const check = newCheck();
  await router.client.withSession((s) => work(s, check));
  return check;
}
const lockNr = (router: Router): Promise<WriteCheck> => write(router, (s, check) => s.setCellLock(NR, check));

const daemon = (router: Router) => daemonOn("tozed", router.mock.fetchImpl, TOZED_URL, TOZED_PASSWORD, "admin");

describe("tozed: the forms of the 5G cell lock", () => {
  it("sends the plain form alone where the router takes it", async () => {
    const router = tozedRouter();
    const check = await lockNr(router);
    assert.deepEqual([tried(check), check.endpoints, check.readback], [["plain:applied"], ["tozed:cmd160.1"], "match"]);
    assert.deepEqual(writes(router, 160).map(fields), [["nr_lock_sw", "nr_lock_freq", "nr_lock_pci"]]);
  });

  for (const [nrOther, first] of [["refuse", "refused"], ["ignore", "no_effect"]] as const) {
    it(`goes on to the form with the band where the plain one meets "${nrOther}"`, async () => {
      const router = tozedRouter({ nrForms: ["band"], nrOther });
      const check = await lockNr(router);
      assert.deepEqual([tried(check), check.readback], [[`plain:${first}`, "band:applied"], "match"]);
      const sent = writes(router, 160).at(-1);
      assert.deepEqual([sent?.["nr_lock_cell_band"], "nr_lock_scs" in (sent ?? {}), sent?.["subcmd"]], ["78", false, 1]);
      // A token works once: every request asked for its own
      assert.equal(new Set(writes(router, 160).map((p) => p["token"])).size, 2);
    });
  }

  it("sends the spacing the router reports for that cell last, and an empty one for a cell it is not on", async () => {
    for (const [freq, pci, scs, sent] of [["650000+300", "142+211", "1+0", "1"], ["650000", "211", "1", ""], ["650000", "142", "x", ""]] as const) {
      const router = tozedRouter({ nrForms: ["band-scs"], nrOther: "refuse" });
      Object.assign(router.state[160] ?? {}, { FREQ_5G: freq, PCI_5G: pci, current_scs_5g: scs });
      const check = await lockNr(router);
      assert.deepEqual([tried(check), check.readback], [["plain:refused", "band:refused", "band-scs:applied"], "match"]);
      assert.equal(writes(router, 160).at(-1)?.["nr_lock_scs"], sent);
    }
  });

  it("starts with the band where 160 has a field for it, or the model is on record as taking it", async () => {
    for (const router of [tozedRouter({ nrBandField: true }), tozedRouter({ board: "ZLT X28 PRO" }), tozedRouter({ newerReads: true })]) {
      const check = await lockNr(router);
      assert.deepEqual([tried(check), check.readback, writes(router, 160).length], [["band:applied"], "match", 1]);
    }
    const spacing = tozedRouter({ nrBandField: true });
    Object.assign(spacing.state[160] ?? {}, { nr_lock_scs: "" });
    assert.deepEqual(tried(await lockNr(spacing)), ["band-scs:applied"]);
  });

  it("does not take a lock on another band for the one asked for", async () => {
    const router = tozedRouter({ nrBandField: true, nrForms: ["band-scs"], nrOther: "ignore" });
    Object.assign(router.state[160] ?? {}, { nr_lock_sw: "1", nr_lock_freq: "650000", nr_lock_pci: "142", nr_lock_cell_band: "77" });
    assert.deepEqual(tried(await lockNr(router)), ["band:no_effect", "band-scs:applied"]);
  });

  it("names the forms tried when every one is refused, and writes nothing back", async () => {
    const router = tozedRouter({ nrForms: [], nrOther: "refuse" });
    const check = newCheck();
    await assert.rejects(
      router.client.withSession((s) => s.setCellLock(NR, check)),
      (err: unknown) => err instanceof CpeApiError && err.code === "cmd160" && /forms tried: plain .*, band .*, band-scs /.test(err.message)
    );
    assert.deepEqual([tried(check), writes(router, 160).length], [["plain:refused", "band:refused", "band-scs:refused"], 3]);
  });

  it("puts the earlier lock back once where every form left another cell locked", async () => {
    const router = tozedRouter({ nrForms: [], nrOther: "other cell", nrBandField: true });
    const earlier = { nr_lock_sw: "1", nr_lock_freq: "650000", nr_lock_pci: "211", nr_lock_cell_band: "78" };
    Object.assign(router.state[160] ?? {}, earlier);
    const check = await lockNr(router);
    assert.deepEqual([tried(check), check.readback], [["band:differs", "band-scs:differs", "plain:differs", "restore:applied"], "mismatch"]);
    const { nr_lock_sw, nr_lock_freq, nr_lock_pci, nr_lock_cell_band } = router.state[160] ?? {};
    assert.deepEqual({ nr_lock_sw, nr_lock_freq, nr_lock_pci, nr_lock_cell_band }, earlier);
  });

  it("takes a lock the modem failed off again where no form gets further", async () => {
    const router = tozedRouter({ cellLockFails: true });
    const check = await lockNr(router);
    assert.deepEqual([tried(check).at(-1), check.readback, router.state[160]?.["nr_lock_sw"]], ["restore:applied", "mismatch", "0"]);
  });

  it("ends at once where the account may not do it", async () => {
    for (const refuseMessage of ["LIMITED_ACCESS", "NO_PERMISSION"]) {
      const router = tozedRouter({ refuse: 160, refuseMessage });
      const check = newCheck();
      await assert.rejects(router.client.withSession((s) => s.setCellLock(NR, check)), (err: unknown) => err instanceof CpeApiError && err.code === "cmd160" && /too few rights/.test(err.message));
      assert.deepEqual([tried(check), writes(router, 160).length], [["plain:refused"], 1]);
    }
  });

  it("sends the plain form alone where the lock cannot be read beforehand", async () => {
    const router = tozedRouter({ refuseGet: 160, nrForms: ["band"], nrOther: "ignore" });
    const check = await lockNr(router);
    assert.deepEqual([check.forms, check.readback, writes(router, 160).map(fields)], [undefined, "unknown", [["nr_lock_sw", "nr_lock_freq", "nr_lock_pci"]]]);
  });

  it("unlocks with the band's field where 160 has one, then with the plain form, and never puts the lock back", async () => {
    const locked = { nr_lock_sw: "1", nr_lock_freq: "650000", nr_lock_pci: "142", nr_lock_cell_band: "78" };
    const router = tozedRouter({ nrBandField: true });
    Object.assign(router.state[160] ?? {}, locked);
    const check = await write(router, (s, c) => s.unlockAll(c));
    const sent = writes(router, 160).at(-1);
    assert.deepEqual([tried(check), check.readback, sent?.["nr_lock_cell_band"], sent?.["nr_lock_freq"]], [["band:applied"], "match", "", ""]);
    const plain = tozedRouter({ nrBandField: true, nrForms: ["plain"], nrOther: "refuse" });
    Object.assign(plain.state[160] ?? {}, locked);
    const second = await write(plain, (s, c) => s.unlockAll(c));
    assert.deepEqual([tried(second), second.readback], [["band:refused", "band-scs:refused", "plain:applied"], "match"]);
    const stuck = tozedRouter({ nrBandField: true, nrForms: [], nrOther: "ignore" });
    Object.assign(stuck.state[160] ?? {}, locked);
    const third = await write(stuck, (s, c) => s.unlockAll(c));
    assert.deepEqual([third.readback, writes(stuck, 160).every((p) => p["nr_lock_sw"] === "0")], ["mismatch", true]);
    // Even where each try left another lock behind: an unlock ends at the last form, it never locks again
    const other = tozedRouter({ nrBandField: true });
    Object.assign(other.state[160] ?? {}, locked);
    const inner = other.mock.handler;
    other.mock.handler = async (req) => {
      const reply = await inner(req);
      if (req.body.includes('"nr_lock_sw":"0"')) Object.assign(other.state[160] ?? {}, { ...locked, nr_lock_pci: "7" });
      return reply;
    };
    const fourth = await write(other, (s, c) => s.unlockAll(c));
    assert.deepEqual([tried(fourth), fourth.readback, writes(other, 160).length], [["band:differs", "band-scs:differs", "plain:differs"], "mismatch", 3]);
  });

  it("starts the next lock, and its unlock, with the form that took; the write's record lists the forms", async () => {
    const router = tozedRouter({ nrForms: ["band"], nrOther: "ignore" });
    const fx = daemon(router);
    try {
      await fx.core.monitor.refreshTelemetry();
      const forms = (action: string): string[] => tried(fx.core.scheduler.genericWrites.filter((r) => r.action === action).at(-1));
      const lock = () => fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      await lock();
      assert.deepEqual(forms("lock_cell"), ["plain:no_effect", "band:applied"]);
      await fx.core.controls.unlockAllLocks();
      assert.deepEqual(forms("unlock_rf_locks"), ["band:applied"]);
      await lock();
      assert.deepEqual(forms("lock_cell"), ["band:applied"]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("tozed: the write token where 233 hands out none", () => {
  const KINDS: ReadonlyArray<[string, number, (s: Session, check: WriteCheck) => Promise<void>]> = [
    ["a band lock", 161, (s, check) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, check)],
    ["a 4G cell lock", 160, (s, check) => s.setCellLock(LTE, check)],
    ["the network mode", 218, (s, check) => cellularOf(s).setNetworkMode("lte", check)],
    ["mobile data", 222, (s, check) => fullSession(s).data.set(false, check, noWait)],
  ];

  for (const [what, cmd, work] of KINDS) {
    it(`sends ${what} with an empty token first, then with a fresh one of 232`, async () => {
      const router = tozedRouter({ tokenFrom232: true });
      const check = await write(router, work);
      assert.deepEqual([tried(check), check.readback], [["no-token:refused", "token-232:applied"], "match"]);
      assert.deepEqual(writes(router, cmd).map((p) => p["token"]), ["", "t1"]);
    });
  }

  it("sends one request where the empty token is taken, and none of this where 233 hands one out", async () => {
    const empty = tozedRouter({ writeToken: false });
    const check = await write(empty, (s, c) => s.setCellLock(LTE, c));
    assert.deepEqual([tried(check), check.readback, writes(empty, 160).length], [["no-token:applied"], "match", 1]);
    const usual = tozedRouter({ refuse: 161 });
    await assert.rejects(write(usual, (s, c) => s.setBandLock({ lte: [1], nr: [78], networkMode: null }, c)), CpeApiError);
    assert.deepEqual([writes(usual, 161).length, reads(usual, 232)], [1, 1], "232 for the login only");
  });

  it("puts the earlier setting back once, where both left something else", async () => {
    const both = tozedRouter({ writeToken: false, x28pro: true });
    both.state[256] = { networkMode: "4" };
    const cases: ReadonlyArray<[string, Router, number, (s: Session, check: WriteCheck) => Promise<void>, Record<string, unknown>, Record<string, unknown>]> = [
      ["bands", tozedRouter({ writeToken: false }), 161, (s, c) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, c), { band_4g_switch: "1", band_4g_mask: "4", band_5g_switch: "0", band_5g_mask: "" }, { band_4g_switch: "1", band_4g_mask: "80" }],
      ["4G cell", tozedRouter({ writeToken: false }), 160, (s, c) => s.setCellLock(LTE, c), { lte_lock_sw: "1", lte_lock_freq: "1850", lte_lock_pci: "142" }, { lte_lock_sw: "1", lte_lock_freq: "1850", lte_lock_pci: "7" }],
      ["mode on 218", tozedRouter({ writeToken: false }), 218, (s, c) => cellularOf(s).setNetworkMode("lte", c), { networkMode: "128", mode5g: "1" }, { networkMode: "11", mode5g: "0" }],
      ["mode on 256", both, 256, (s, c) => cellularOf(s).setNetworkMode("nr_sa", c), { networkMode: "4" }, { networkMode: "C" }],
    ];
    for (const [what, router, cmd, work, earlier, other] of cases) {
      Object.assign(router.state[cmd] ?? {}, earlier);
      const inner = router.mock.handler;
      router.mock.handler = async (req) => {
        const reply = await inner(req);
        const n = writes(router, cmd).length;
        // The router makes something else of both forms, and takes what is written back
        if (req.body.includes(`"cmd":${cmd},"method":"POST"`) && n <= 2) Object.assign(router.state[cmd] ?? {}, other);
        return reply;
      };
      const check = await write(router, work);
      assert.deepEqual([tried(check), check.readback], [["no-token:differs", "token-232:differs", "restore:applied"], "mismatch"], what);
      assert.deepEqual(Object.fromEntries(Object.keys(earlier).map((key) => [key, router.state[cmd]?.[key]])), earlier, what);
      assert.equal(writes(router, cmd).length, 3, what);
    }
  });

  it("takes every lock off with it", async () => {
    const router = tozedRouter({ tokenFrom232: true });
    Object.assign(router.state[161] ?? {}, { band_4g_switch: "1", band_4g_mask: "5" });
    Object.assign(router.state[160] ?? {}, { lte_lock_sw: "1", lte_lock_freq: "300", lte_lock_pci: "211", nr_lock_sw: "1", nr_lock_freq: "650000", nr_lock_pci: "142" });
    router.state[218] = { networkMode: "3", mode5g: "0" };
    const check = await write(router, (s, c) => s.unlockAll(c));
    assert.deepEqual([check.endpoints, check.readback], [["tozed:cmd161", "tozed:cmd160.0", "tozed:cmd160.1", "tozed:cmd218"], "match"]);
    assert.equal(tried(check).filter((form) => form === "token-232:applied").length, 4);
  });

  it("combines with the forms of the 5G cell lock, a fresh token for each", async () => {
    const router = tozedRouter({ tokenFrom232: true, nrForms: ["band"], nrOther: "refuse" });
    const check = await lockNr(router);
    assert.deepEqual([tried(check), check.readback], [["plain-no-token:refused", "plain-token-232:refused", "band-no-token:refused", "band-token-232:applied"], "match"]);
    assert.deepEqual(writes(router, 160).map((p) => p["token"]), ["", "t1", "", "t2"]);
  });

  it("starts the next write, of any kind, with the token that took", async () => {
    const router = tozedRouter({ tokenFrom232: true });
    const fx = daemon(router);
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.core.controls.lockBands({ lteBands: [1, 3], nrBands: [78] });
      const before = router.posts.length;
      await fx.core.controls.setMobileData(false);
      assert.deepEqual(router.posts.slice(before).filter((p) => p["cmd"] !== 101).map((p) => [p["cmd"], String(p["token"]).startsWith("t")]), [[222, true]]);
      assert.deepEqual(tried(fx.core.scheduler.genericWrites.at(-1)), ["token-232:applied"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("leaves the reboot, SMS and USSD at one request, with the empty token", async () => {
    for (const [cmd, work] of [
      [6, (s: Session) => s.reboot(newCheck())],
      [13, async (s: Session) => await fullSession(s).sms.send?.("+353830000001", "test", newCheck(), { statusTimeoutMs: 0, sleep: noWait.sleep, onAccepted: () => {} })],
      [350, (s: Session) => cellularOf(s).ussd({ kind: "send", code: "*100#" }, newCheck(), noWait)],
    ] as const) {
      const router = tozedRouter({ tokenFrom232: true });
      await assert.rejects(router.client.withSession<unknown>((s) => work(s)), CpeApiError);
      assert.deepEqual(writes(router, cmd).map((p) => p["token"]), [""], String(cmd));
    }
  });
});

describe("tozed: the network mode where 218 and 256 both show one", () => {
  /** 218 is the dialling page and holds a pair as well, as on an X31C; 256 holds a code. */
  const both = (opts: Parameters<typeof tozedRouter>[0] = {}): Router => {
    const router = tozedRouter({ x28pro: true, ...opts });
    router.state[218] = { ...router.state[218], networkMode: "131", mode5g: "1" };
    router.state[256] = { networkMode: "4" };
    return router;
  };
  const setMode = (router: Router): Promise<WriteCheck> => write(router, (s, check) => cellularOf(s).setNetworkMode("nr_sa", check));

  it("reads 256, and writes it alone where it takes", async () => {
    const router = both();
    assert.equal((await router.client.withSession((s) => cellularOf(s).read()))?.networkMode, "lte");
    const check = await setMode(router);
    assert.deepEqual([tried(check), router.state[256]?.["networkMode"], writes(router, 218).length], [["code-256:applied"], "10", 0]);
    // 218 still names the earlier mode, and no record says which of the two the router goes by
    assert.deepEqual([check.readback, check.reason], ["unknown", "unreadable"]);
  });

  it("writes 218 second, in its own notation, and reads it back there", async () => {
    for (const opts of [{ refuse: 256 }, { ignore: [256] }]) {
      const router = both(opts);
      const check = await setMode(router);
      assert.deepEqual([tried(check)[1], check.endpoints, check.readback], ["pair-218:applied", ["tozed:cmd256", "tozed:cmd218"], "unknown"]);
      assert.deepEqual([writes(router, 218)[0]?.["networkMode"], writes(router, 218)[0]?.["mode5g"], router.state[256]?.["networkMode"]], ["128", "1", "4"]);
    }
  });

  it("writes 218 alone where 256 shows no code, and does not ask 256 where 218 is the mode's own page", async () => {
    const router = both({ refuseGet: 256 });
    assert.deepEqual([(await setMode(router)).endpoints, writes(router, 256).length], [["tozed:cmd218"], 0]);
    const vn007 = tozedRouter();
    await setMode(vn007);
    assert.equal(reads(vn007, 256), 0);
  });

  /** What the router does besides after a write of `cmd` it answered. */
  const after = (router: Router, cmd: number, then: () => void): Router => {
    const inner = router.mock.handler;
    router.mock.handler = async (req) => {
      const reply = await inner(req);
      if (req.body.includes(`"cmd":${cmd},"method":"POST"`)) then();
      return reply;
    };
    return router;
  };
  const ask = async (router: Router, mode: "auto" | "nr_sa"): Promise<{ check: WriteCheck; remembered: string[]; error: unknown }> => {
    const check = newCheck();
    const remembered: string[] = [];
    bindFormMemory(check, { known: () => null, took: (kind, form) => remembered.push(`${kind} ${form}`) });
    const error = await router.client.withSession((s) => cellularOf(s).setNetworkMode(mode, check)).then(() => null, (err: unknown) => err);
    return { check, remembered, error };
  };

  it("does not take 218 for proof where it read as asked all along", async () => {
    const refused = await ask(both({ refuse: 256 }), "auto");
    assert.ok(refused.error instanceof CpeApiError && refused.error.code === "cmd256" && /forms tried/.test(refused.error.message));
    assert.deepEqual([tried(refused.check), refused.remembered], [["code-256:refused", "pair-218:no_effect"], []]);
    const ignored = await ask(both({ ignore: [256] }), "auto");
    assert.deepEqual([tried(ignored.check), ignored.check.readback, ignored.remembered], [["code-256:no_effect", "pair-218:no_effect"], "unknown", []]);
  });

  it("says unknown, and remembers nothing, where 218 took and 256 holds another mode", async () => {
    const router = both();
    router.state[218] = { ...router.state[218], networkMode: "3", mode5g: "0" };
    after(router, 256, () => Object.assign(router.state[256] ?? {}, { networkMode: "C" }));
    const { check, remembered } = await ask(router, "auto");
    assert.deepEqual([tried(check), check.readback, remembered, writes(router, 256).length], [["code-256:differs", "pair-218:applied"], "unknown", [], 1]);
  });

  it("is a match, and the form remembered, where both follow", async () => {
    const router = both({ refuse: 256 });
    after(router, 218, () => Object.assign(router.state[256] ?? {}, { networkMode: "10" }));
    const { check, remembered } = await ask(router, "nr_sa");
    assert.deepEqual([tried(check), check.readback, remembered], [["code-256:refused", "pair-218:applied"], "match", ["network-mode pair-218"]]);
    // 218 read as asked before, and its write moved 256
    const moved = both({ ignore: [256] });
    after(moved, 218, () => Object.assign(moved.state[256] ?? {}, { networkMode: "1C" }));
    const second = await ask(moved, "auto");
    assert.deepEqual([second.check.readback, second.remembered], ["match", []]);
  });

  it("judges the mode of a band lock and of an unlock by both as well", async () => {
    const router = both({ ignore: [256] });
    const lock = await write(router, (s, c) => s.setBandLock({ lte: [1], nr: null, networkMode: "nr_sa" }, c));
    assert.deepEqual([tried(lock), lock.readback], [["code-256:no_effect", "pair-218:applied"], "unknown"]);
    router.state[218] = { ...router.state[218], networkMode: "3", mode5g: "0" };
    const unlock = await write(router, (s, c) => s.unlockAll(c));
    assert.deepEqual([tried(unlock), unlock.readback], [["code-256:no_effect", "pair-218:applied"], "unknown"]);
    const follows = both();
    after(follows, 256, () => Object.assign(follows.state[218] ?? {}, { networkMode: "128", mode5g: "1" }));
    assert.equal((await write(follows, (s, c) => s.setBandLock({ lte: [1], nr: null, networkMode: "nr_sa" }, c))).readback, "match");
  });

  it("sends no second form of an unlock's mode once that may no longer be reset, and lists only what went out", async () => {
    for (const [allowed, forms, sent] of [[1, ["code-256:no_effect"], [1, 0]], [0, undefined, [0, 0]]] as const) {
      const router = both({ ignore: [256] });
      const check = await write(router, (s, c) => s.unlockAll(c, undefined, () => writes(router, 256).length < allowed || (allowed === 0 && reads(router, 233) === 0)));
      assert.deepEqual([check.forms === undefined ? undefined : tried(check), [writes(router, 256).length, writes(router, 218).length]], [forms, sent]);
    }
    // A refusal of the first form is no error of the unlock then
    const refused = both({ refuse: 256 });
    const check = await write(refused, (s, c) => s.unlockAll(c, undefined, () => writes(refused, 256).length === 0));
    assert.deepEqual([tried(check), writes(refused, 218).length, check.readback], [["code-256:refused"], 0, "match"]);
  });

  it("leaves the mode alone, without an error, where 232 hands out no token and the mode may no longer be reset", async () => {
    const router = tozedRouter({ writeToken: false });
    router.state[218] = { networkMode: "3", mode5g: "0" };
    const inner = router.mock.handler;
    let logins = 0;
    router.mock.handler = (req) => (req.body.includes('"cmd":232,') && ++logins > 1 ? { json: { success: true, cmd: 232 } } : inner(req));
    const check = await write(router, (s, c) => {
      bindFormMemory(c, { known: (kind) => (kind === "write-token" ? "token-232" : null), took: () => {} });
      return s.unlockAll(c, undefined, () => logins < 2);
    });
    assert.deepEqual([logins, check.forms, writes(router, 218).length, check.readback], [2, undefined, 0, "match"]);
  });
});

describe("tozed: a run of forms that has to end early", () => {
  const EARLIER = { nr_lock_sw: "1", nr_lock_freq: "650000", nr_lock_pci: "211", lock_5g_flag: "1" };

  it("writes the earlier lock back before it says the account has too few rights", async () => {
    const router = tozedRouter({ cellLockFails: true });
    Object.assign(router.state[160] ?? {}, EARLIER);
    const inner = router.mock.handler;
    router.mock.handler = async (req) => {
      const body = JSON.parse(req.body) as Record<string, unknown>;
      if (body["cmd"] === 160 && body["method"] === "POST" && "nr_lock_cell_band" in body) {
        router.posts.push(body);
        return { json: { success: false, cmd: 160, message: "NO_PERMISSION" } };
      }
      const reply = await inner(req);
      if (body["nr_lock_pci"] === "211") Object.assign(router.state[160] ?? {}, { lock_5g_flag: "1" });
      return reply;
    };
    const check = newCheck();
    await assert.rejects(router.client.withSession((s) => s.setCellLock(NR, check)), (err: unknown) => err instanceof CpeApiError && err.code === "cmd160" && /too few rights/.test(err.message));
    assert.deepEqual([tried(check), writes(router, 160).length], [["plain:differs", "band:differs", "restore:applied"], 3]);
    assert.deepEqual([router.state[160]?.["nr_lock_pci"], router.state[160]?.["lock_5g_flag"]], ["211", "1"]);
  });

  /** One write under the daemon's own limits (15 s a request, 90 s a session) on a clock that runs by itself. */
  async function onTheClock(t: TestContext, router: Router, work: (session: Session, check: WriteCheck) => Promise<void>): Promise<{ check: WriteCheck; error: unknown; seconds: number }> {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const client = new DriverCpeClient({ protocol: tozedProtocol, cpeUrl: TOZED_URL, cpeUsername: "admin", cpePassword: TOZED_PASSWORD, fetchImpl: router.mock.fetchImpl });
    const check = newCheck();
    const end: { error?: unknown; done?: true } = {};
    const run = client.withSession((s) => work(s, check)).then(() => (end.done = true), (error: unknown) => (end.error = error, end.done = true));
    while (!end.done) {
      for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(100);
    }
    await run;
    return { check, error: end.error, seconds: Math.round((Date.now() - 1_000_000) / 1000) };
  }
  /** A router that stores what `stores` makes of a write and answers none of them, but for one that puts `back`. */
  const silent = (router: Router, cmds: ReadonlyArray<number>, stores: (body: Record<string, unknown>) => boolean): Router => {
    const inner = router.mock.handler;
    router.mock.handler = (req) => {
      const body = JSON.parse(req.body) as Record<string, unknown>;
      if (body["method"] !== "POST" || !cmds.includes(Number(body["cmd"])) || stores(body)) return inner(req);
      router.posts.push(body);
      return new Promise(() => {});
    };
    return router;
  };

  it("puts the earlier 5G cell back inside the session where none of the writes is answered", async (t) => {
    const router = tozedRouter({ writeToken: false });
    Object.assign(router.state[160] ?? {}, EARLIER);
    silent(router, [160], (body) => {
      if (body["nr_lock_pci"] === "211") return true;
      if (writes(router, 160).length === 0) Object.assign(router.state[160] ?? {}, { nr_lock_pci: body["nr_lock_pci"], lock_5g_flag: "-1" });
      return false;
    });
    const { check, error, seconds } = await onTheClock(t, router, (s, c) => s.setCellLock(NR, c));
    assert.ok(error === undefined || (error instanceof Error && error.name !== "CpeSessionDeadlineError"), String(error));
    assert.deepEqual([tried(check).at(-1), router.state[160]?.["nr_lock_pci"]], ["restore:applied", "211"]);
    assert.ok(seconds < 80, `${seconds} s`);
  });

  it("counts the time from the start of the session where one write has two runs", async (t) => {
    const router = tozedRouter({ writeToken: false });
    router.state[218] = { networkMode: "128", mode5g: "1" };
    silent(router, [161, 218], (body) => {
      if (body["cmd"] === 161) {
        // The bands show although no answer comes, with the second form only
        if (writes(router, 161).length === 1) Object.assign(router.state[161] ?? {}, { band_4g_switch: "1", band_4g_mask: "1" });
        return false;
      }
      if (body["networkMode"] === "128") return true;
      if (writes(router, 218).length === 0) Object.assign(router.state[218] ?? {}, { networkMode: "11", mode5g: "0" });
      return false;
    });
    const { check, seconds } = await onTheClock(t, router, (s, c) => s.setBandLock({ lte: [1], nr: null, networkMode: "lte" }, c));
    // 30 s for the bands, 15 for the first form of the mode: a second one and the write-back would not fit
    assert.deepEqual([tried(check).slice(2), router.state[218]?.["networkMode"]], [["no-token:differs", "restore:applied"], "128"]);
    assert.ok(seconds < 60, `${seconds} s`);
  });

  it("does not write the mode that cut the connection back when the way back does not take", async () => {
    const router = tozedRouter({ writeToken: false });
    const fx = daemon(router);
    try {
      await fx.core.controls.setNetworkMode("nr_sa", { confirm: true });
      router.state[113] = { network_status: "0" };
      router.posts.length = 0;
      const inner = router.mock.handler;
      router.mock.handler = async (req) => {
        const reply = await inner(req);
        if (req.body.includes('"cmd":218,"method":"POST"')) router.state[218] = { networkMode: "11", mode5g: "0" };
        return reply;
      };
      const outcome = await fx.core.controls.revertLinkChange({ kind: "network_mode", previous: "auto" });
      assert.deepEqual([outcome, writes(router, 218).map((p) => p["networkMode"])], [{ applied: true, readback: "mismatch" }, ["131", "131"]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not write the bands that cut the connection back when their rollback does not take", async () => {
    const router = tozedRouter({ writeToken: false });
    Object.assign(router.state[161] ?? {}, { band_4g_switch: "1", band_4g_mask: "1" });
    const fx = daemon(router);
    try {
      const lock = await fx.core.controls.lockBands({ lteBands: [3] });
      router.state[113] = { network_status: "0" };
      router.posts.length = 0;
      const inner = router.mock.handler;
      router.mock.handler = async (req) => {
        const reply = await inner(req);
        if (req.body.includes('"cmd":161,"method":"POST"')) Object.assign(router.state[161] ?? {}, { band_4g_switch: "1", band_4g_mask: "40" });
        return reply;
      };
      await fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: "1" }, "band", () => true, true).catch(() => undefined);
      const sent = writes(router, 161).map((p) => p["lock4gBand"]);
      assert.ok(sent.length > 0 && !sent.includes("4"), JSON.stringify(sent));
    } finally {
      await fx.cleanup();
    }
  });

  it("sends no second form once the owner switched the write off", async () => {
    const router = tozedRouter({ nrForms: ["band"], nrOther: "ignore" });
    const fx = daemon(router);
    const inner = router.mock.handler;
    router.mock.handler = async (req) => {
      const reply = await inner(req);
      if (req.body.includes('"cmd":160,"method":"POST"')) fx.core.scheduler.device.setDisabledWrites([{ model: "VN007+", feature: "cellLock" }]);
      return reply;
    };
    try {
      await assert.rejects(fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 }));
      assert.equal(writes(router, 160).length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the router's own refusal, and lists no form that did not go out, where 232 hands out no token", async () => {
    const router = tozedRouter({ writeToken: false, refuse: 160, refuseMessage: "BUSY" });
    const inner = router.mock.handler;
    let logins = 0;
    router.mock.handler = (req) => (req.body.includes('"cmd":232,') && ++logins > 1 ? { json: { success: true, cmd: 232 } } : inner(req));
    const check = newCheck();
    await assert.rejects(router.client.withSession((s) => s.setCellLock(LTE, check)), (err: unknown) => err instanceof CpeApiError && err.code === "cmd160" && /busy.*forms tried: no-token \([^,]*\); /.test(err.message) && !err.message.includes("token-232"));
    assert.deepEqual([tried(check), writes(router, 160).length, logins], [["no-token:refused"], 1, 2]);
  });

  it("ends as a write-back that failed, not in the middle of the run, where 232 hands out no token for it", async () => {
    const router = tozedRouter({ tokenFrom232: true });
    Object.assign(router.state[160] ?? {}, { lte_lock_sw: "1", lte_lock_freq: "1850", lte_lock_pci: "142" });
    const inner = router.mock.handler;
    let stored = false;
    router.mock.handler = async (req) => {
      if (stored && req.body.includes('"cmd":232,')) return { json: { success: true, cmd: 232 } };
      const reply = await inner(req);
      if (router.state[160]?.["lte_lock_freq"] === "300") {
        stored = true;
        Object.assign(router.state[160] ?? {}, { lte_lock_freq: "1850", lte_lock_pci: "7" });
      }
      return reply;
    };
    const check = await write(router, (s, c) => s.setCellLock(LTE, c));
    assert.deepEqual([tried(check), check.readback, writes(router, 160).length], [["no-token:refused", "token-232:differs", "restore:differs"], "mismatch", 2]);
  });

  it("sends one form and no other where the session has no time left for a second", async (t) => {
    const router = tozedRouter({ nrForms: [], nrOther: "refuse" });
    const { check, error } = await onTheClock(t, router, async (s, c) => {
      await new Promise((resolve) => setTimeout(resolve, 75_000));
      await s.setCellLock(NR, c);
    });
    assert.ok(error instanceof CpeApiError && error.code === "cmd160");
    assert.deepEqual([tried(check), writes(router, 160).length], [["plain:refused"], 1]);
  });

  it("counts a lock that now holds, where the same one had failed before and the answer was lost", async () => {
    const router = tozedRouter();
    Object.assign(router.state[160] ?? {}, { ...EARLIER, nr_lock_pci: "142", lock_5g_flag: "-1" });
    const inner = router.mock.handler;
    router.mock.handler = async (req) => {
      const reply = await inner(req);
      return req.body.includes('"cmd":160,"method":"POST"') ? { text: "<html>" } : reply;
    };
    const check = await lockNr(router);
    assert.deepEqual([tried(check), check.readback, writes(router, 160).length], [["plain:applied"], "match", 1]);
  });

  it("sends the password once, with the login alone, whatever a write asks 232 for", async () => {
    const router = tozedRouter({ tokenFrom232: true, nrForms: ["band"], nrOther: "refuse" });
    await write(router, async (s, c) => {
      await s.setCellLock(NR, c);
      await s.setBandLock({ lte: [1], nr: null, networkMode: "lte" }, c);
    });
    const bodies = router.mock.requests.map((req) => JSON.parse(req.body) as Record<string, unknown>);
    assert.deepEqual(bodies.filter((body) => "passwd" in body || "username" in body).map((body) => body["cmd"]), [100]);
    const asked = bodies.filter((body) => body["cmd"] === 232);
    assert.ok(asked.length > 3 && asked.every((body) => Object.keys(body).sort().join() === "cmd,language,method,sessionId"));
  });
});

describe("tozed: what an S200 answers instead of 205 and 207", () => {
  it("reads 1002 and 1001 where the router does not know the usual commands, and asks for those once a session", async () => {
    const router = tozedRouter({ newerReads: true });
    const read = await router.client.withSession(async (s) => [await s.telemetry(), await s.telemetry()]);
    assert.deepEqual([read?.[0]?.model, read?.[0]?.nr?.arfcn, read?.[1]?.nr?.rsrpDbm], ["ZLT S200", 650000, -79]);
    assert.deepEqual([reads(router, 205), reads(router, 207), reads(router, 1002)], [1, 0, 2]);
  });

  it("does not ask them where 205 fails for another reason, and keeps that reason where they fail too", async () => {
    const refused = tozedRouter({ refuseGet: 205 });
    await assert.rejects(refused.client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "cmd205");
    assert.equal(reads(refused, 1002), 0);
    const neither = tozedRouter({ newerReads: true, refuseGet: 1002 });
    await assert.rejects(neither.client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "cmd205");
  });
});

describe("tozed: a reboot that gets no answer", () => {
  it("counts as sent where the connection drops or the router goes silent, and goes out once", async () => {
    for (const how of ["ECONNRESET", "UND_ERR_SOCKET", "timeout"]) {
      const router = tozedRouter({ silent: { cmd: 6, how } });
      const check = await write(router, (s, c) => s.reboot(c));
      assert.deepEqual([check.readback, router.posts.map((p) => p["cmd"])], ["pending", [6]], how);
    }
  });

  it("fails where nothing can have gone out", async () => {
    const router = tozedRouter({ silent: { cmd: 6, how: "ECONNREFUSED" } });
    await assert.rejects(write(router, (s, c) => s.reboot(c)), CpeTransportError);
    assert.equal(writes(router, 6).length, 1);
  });
});
