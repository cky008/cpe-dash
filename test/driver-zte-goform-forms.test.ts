import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import type { WriteCheck } from "../src/device-access.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import type { DriverSession } from "../src/drivers/types.ts";
import { parseZteGoformTelemetry, parseZteLockState, parseZteNeighbours, zteGoformProtocol, zteLoginPassword, zteLteNotation, zteMarks } from "../src/drivers/zte/goform.ts";
import { sha256Hex } from "../src/drivers/login.ts";
import { type FormMemory, bindFormMemory, bindWriteGate } from "../src/drivers/write-forms.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { cellularOf, daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { ZTE_PASSWORD, type ZteRouterOptions, zteApnProfile, zteRouter, zteSms } from "./helpers/zte-goform-router.ts";

/**
 * ZTE goform writes that are on record in more than one written form: the second signature after a
 * refusal, and the forms of each setting. Against the mock router only, with placeholder values.
 */

const pauses: number[] = [];
let sleep: { mock: { restore: () => void } };
before(() => {
  sleep = mock.method(LanHttp.prototype, "sleep", async (ms: number) => void pauses.push(ms));
});
after(() => sleep.mock.restore());

let routers = 0;
/** A router at an address of its own: what the driver keeps of a router goes by its address and firmware. */
function router(opts: ZteRouterOptions) {
  const url = `http://192.168.8.${(routers += 1)}`;
  return { ...zteRouter({ ...opts, url }), url };
}
type Router = ReturnType<typeof router>;

/** The same router behind a `fetchImpl` that changes what one request does. */
const clientOver = (r: Router, fetchImpl: typeof fetch): DriverCpeClient => new DriverCpeClient({ protocol: zteGoformProtocol, cpeUrl: r.url, cpePassword: ZTE_PASSWORD, fetchImpl, requestTimeoutMs: 2000 });

/** Every write that reached the router, signed right or not, without the login and the logout. */
const writes = (r: Router): URLSearchParams[] =>
  r.mock.requests
    .filter((req) => req.method === "POST")
    .map((req) => new URLSearchParams(req.body))
    .filter((fields) => !["LOGIN", "LOGOUT", "DEVELOPER_OPTION_LOGIN"].includes(fields.get("goformId") ?? ""));
const ids = (r: Router): string[] => writes(r).map((fields) => fields.get("goformId") ?? "");
/** The written forms a record names, without what became of the developer login before them (it has tests of its own). */
const forms = (check: Pick<WriteCheck, "forms"> | undefined): Array<[string, string]> => (check?.forms ?? []).filter((attempt) => !attempt.endpoint.endsWith("DEVELOPER_OPTION_LOGIN")).map((attempt) => [attempt.form, attempt.result]);
const signedBy = (fields: URLSearchParams): string => ((fields.get("AD") ?? "").length === 32 ? "md5" : "sha256");
const refusal = (...names: string[]) => (err: unknown): boolean => {
  assert.ok(err instanceof CpeApiError, String(err));
  assert.equal(err.code, "failure");
  assert.equal(err.message.split("forms tried").length, 2, err.message);
  for (const name of names) assert.match(err.message, new RegExp(`${name} \\(refused\\)`));
  return true;
};

const MC801A: ZteRouterOptions = { hw: "MC801A_HW1.0", model: "MC801A" };
const MC8020: ZteRouterOptions = { hw: "MC8020HW-1.0.0", model: "MC8020" };
const MF79U: ZteRouterOptions = { hw: "MF79U-HW1.0", model: "MF79U" };
const MF289F: ZteRouterOptions = { hw: "MF289F_HW1.0", model: "MF289F" };
const U60: ZteRouterOptions = { hw: "MU5250", model: "U60Pro" };
const NR_CELL = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 } as const;
const LTE_CELL = { rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null } as const;

describe("zte-goform forms: the second signature", () => {
  const lockB1 = (check: WriteCheck) => (s: DriverSession) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, check);

  it("signs a refused write once more with the other digest, over a fresh nonce, and keeps the one that took", async () => {
    const r = router({ ...MC801A, signs: "md5" });
    const check = newCheck();
    await r.client.withSession(async (s) => {
      await lockB1(check)(s);
      await s.setCellLock(LTE_CELL, newCheck());
    });
    assert.deepEqual(writes(r).map((f) => [f.get("goformId"), signedBy(f)]), [["BAND_SELECT", "sha256"], ["BAND_SELECT", "md5"], ["LTE_LOCK_CELL_SET", "md5"]]);
    assert.deepEqual(forms(check), [["sha256", "refused"], ["md5", "applied"]]);
    assert.deepEqual(check.endpoints, ["zte-goform:BAND_SELECT"]);
    assert.equal(check.readback, "match");
    assert.equal(r.state.values["lte_band_lock"], "0x1");
    assert.equal(r.state.rd, 4, "one nonce per write, the logout included");
    assert.equal(r.state.loggedIn, false, "the logout is signed with the digest that took");
    // A later session, one that writes nothing at all, signs out right as well
    await r.client.withSession((s) => s.lockState());
    assert.equal(r.state.loggedIn, false);
    assert.equal(r.state.posts.filter((p) => p.goformId === "LOGOUT").length, 2);
  });

  it("sends one request where the first digest is taken, and notes no forms", async () => {
    const r = router(MC801A);
    const check = newCheck();
    await r.client.withSession(lockB1(check));
    assert.deepEqual(ids(r), ["BAND_SELECT"]);
    assert.deepEqual(check, { endpoints: ["zte-goform:BAND_SELECT"], readback: "match", reason: null });
  });

  it("does not try the other digest on a write the router took and did not follow", async () => {
    const r = router({ ...MC801A, ignore: ["BAND_SELECT"] });
    const check = newCheck();
    await r.client.withSession(lockB1(check));
    assert.deepEqual(ids(r), ["BAND_SELECT"]);
    assert.equal(check.readback, "mismatch");
  });

  it("ends as a refusal does when neither digest is taken, and says what was tried", async () => {
    const r = router({ ...MC801A, refuse: ["BAND_SELECT"] });
    await assert.rejects(r.client.withSession(lockB1(newCheck())), refusal("sha256", "md5"));
    assert.deepEqual(writes(r).map(signedBy), ["sha256", "md5"]);
    assert.equal(r.state.loggedIn, false, "the logout goes back to the digest the session began with");
  });

  it("sends a write once where the setting cannot be read, where the answer was lost, and where the router names another reason", async () => {
    const blind = router({ ...MC801A, signs: "md5", values: { sim_slot: "" } });
    await assert.rejects(blind.client.withSession((s) => cellularOf(s).setSimSlot({ kind: "embedded", index: 1 }, newCheck())), CpeApiError);
    assert.deepEqual(ids(blind), ["SET_SIM_SLOT"]);
    for (const answer of [new TypeError("fetch failed"), { result: "3" }]) {
      const r = router(MC801A);
      let sent = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        if (!String(init?.body).includes("goformId=BAND_SELECT")) return r.mock.fetchImpl(input, init);
        sent += 1;
        if (answer instanceof Error) throw answer;
        return Response.json(answer);
      };
      const client = clientOver(r, fetchImpl);
      await assert.rejects(client.withSession(lockB1(newCheck())));
      assert.equal(sent, 1);
    }
  });

  it("tries no other digest when the setting moved although the router said no", async () => {
    const r = router(MC801A);
    const fetchImpl: typeof fetch = async (input, init) => {
      const answer = await r.mock.fetchImpl(input, init);
      return String(init?.body).includes("goformId=BAND_SELECT") ? Response.json({ result: "failure" }) : answer;
    };
    const check = newCheck();
    await clientOver(r, fetchImpl).withSession(lockB1(check));
    assert.deepEqual(ids(r), ["BAND_SELECT"]);
    assert.equal(check.readback, "match");
  });

  it("never repeats a PIN, an SMS, a USSD code, a reboot or a login", async () => {
    const once: Array<[string, (s: DriverSession) => Promise<unknown>]> = [
      ["ENTER_PIN", (s) => cellularOf(s).enterPin("1234", newCheck())],
      ["ENABLE_PIN", (s) => cellularOf(s).setPinLock(true, "1234", newCheck())],
      ["SEND_SMS", (s) => fullSession(s).sms.send?.("+353830000001", "demo", newCheck(), { statusTimeoutMs: 1000, sleep: noWait.sleep, onAccepted: () => undefined }) ?? Promise.reject(new Error("no SMS"))],
      ["USSD_PROCESS", (s) => cellularOf(s).ussd({ kind: "send", code: "*100#" }, newCheck(), noWait)],
      ["REBOOT_DEVICE", (s) => s.reboot(newCheck())],
    ];
    for (const [goformId, run] of once) {
      const r = router({ ...MC801A, signs: "md5", sim: true, sms: [] });
      await r.client.withSession(run).catch(() => undefined);
      assert.deepEqual(ids(r), [goformId]);
      assert.equal(r.mock.requests.filter((req) => req.body.includes("goformId=LOGIN")).length, 1);
    }
    // The developer options' login carries the password: once, though its signature was the wrong one
    const dev = router({ ...MC8020, signs: "md5" });
    await dev.client.withSession(lockB1(newCheck()));
    assert.equal(dev.mock.requests.filter((req) => req.body.includes("goformId=DEVELOPER_OPTION_LOGIN")).length, 1);
    assert.equal(dev.state.values["lte_band_lock"], "0x1");
  });

  it("settles the digest before the next written form is tried", async () => {
    const r = router({ publicNrForms: true, signs: "md5", refuse: ["NR5G_LOCK_CELL_SET/nr5g_cell_lock"] });
    const check = newCheck();
    await r.client.withSession(async (s) => {
      await cellularOf(s).setNetworkMode("lte", newCheck());
      await s.setCellLock(NR_CELL, check);
    });
    assert.deepEqual(writes(r).map(signedBy), ["sha256", "md5", "md5", "md5"]);
    assert.deepEqual(forms(check), [["packed", "refused"], ["fields", "applied"]]);
    // As the first write of all: each form under both until one is taken, and the record says so
    const first = router({ publicNrForms: true, signs: "md5", refuse: ["NR5G_LOCK_CELL_SET/nr5g_cell_lock"] });
    const noted = newCheck();
    await first.client.withSession((s) => s.setCellLock(NR_CELL, noted));
    assert.deepEqual(forms(noted), [["sha256", "refused"], ["md5", "refused"], ["packed", "refused"], ["sha256", "refused"], ["md5", "applied"], ["fields", "applied"]]);
  });

  it("is remembered for the model: the next write starts with the digest that took, also after a restart", async () => {
    const r = router({ ...MC801A, signs: "md5" });
    const fx = daemonOn("zte-goform", r.mock.fetchImpl, r.url, ZTE_PASSWORD);
    try {
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      assert.deepEqual(forms(fx.core.scheduler.genericWrites.at(-1)), [["sha256", "refused"], ["md5", "applied"]]);
      // What the driver itself keeps is gone after a restart; what the model took is not
      zteGoformProtocol.forgetConnection?.();
      const seen = writes(r).length;
      await fx.core.controls.setNetworkMode("auto", { confirm: true });
      assert.deepEqual(writes(r).slice(seen).map(signedBy), ["md5"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("connects again after an access-point change whatever the digest did", async () => {
    const r = router({ ...MC801A, signs: "md5", apn: { profiles: [zteApnProfile("Default", "internet")], mode: "manual" } });
    await r.client.withSession((s) => cellularOf(s).setApn({ mode: "auto" }, newCheck(), noWait));
    assert.deepEqual(ids(r), ["DISCONNECT_NETWORK", "DISCONNECT_NETWORK", "APN_PROC_EX", "CONNECT_NETWORK"]);
    assert.equal(r.state.values["ppp_status"], "ppp_connected");
  });
});

/** One write with two or more forms: how each is told apart on the wire, and what the router reads after it. */
interface FormsCase {
  name: string;
  router: ZteRouterOptions;
  run: (s: DriverSession, check: WriteCheck) => Promise<unknown>;
  /** The forms in order: the name in the record, and what `refuse` calls the request. */
  forms: ReadonlyArray<readonly [string, string]>;
  /** The key the setting is kept in, what it reads after the write, and something else a form may leave in it. */
  key: string;
  value: string;
  other: string;
  /** Requests of the write that are not the form itself (a disconnect, a reconnect, a second half). */
  around?: number;
  requestsPerForm?: Readonly<Record<string, number>>;
}

const lteBands = (s: DriverSession, check: WriteCheck): Promise<void> => s.setBandLock({ lte: [1, 3], nr: null, networkMode: null }, check);
const CASES: FormsCase[] = [
  {
    name: "the MC888's 5G bands",
    router: { publicNrForms: true, values: { nr5g_sa_band_lock: "1,3,28,78", nr5g_nsa_band_lock: "1,3,28,78" } },
    run: (s, check) => s.setBandLock({ lte: "all", nr: [28, 78], networkMode: null, keepLte: true }, check),
    forms: [["split", "WAN_PERFORM_NR5G_SANSA_BAND_LOCK"], ["list", "WAN_PERFORM_NR5G_BAND_LOCK"], ["merge", "WAN_PERFORM_NR5G_BAND_LOCK_MERGE"]],
    key: "nr5g_sa_band_lock",
    value: "28,78",
    other: "1",
    requestsPerForm: { split: 2 },
  },
  { name: "the MC888's 5G cell", router: { publicNrForms: true }, run: (s, check) => s.setCellLock(NR_CELL, check), forms: [["packed", "NR5G_LOCK_CELL_SET/nr5g_cell_lock"], ["fields", "NR5G_LOCK_CELL_SET/Z5g_lockcell_pci"]], key: "nr5g_cell_lock", value: "142,650000,78,30", other: "7,650000,78,30" },
  { name: "the MC8020's 4G bands", router: MC8020, run: lteBands, forms: [["select", "BAND_SELECT"], ["network", "SET_NETWORK_BAND_LOCK"]], key: "lte_band_lock", value: "0x5", other: "0x1" },
  { name: "a 4G stick's bands", router: MF79U, run: lteBands, forms: [["network", "SET_NETWORK_BAND_LOCK"], ["select", "BAND_SELECT"]], key: "lte_band_lock", value: "0x5", other: "0x1" },
  { name: "the MF289F's bands", router: { ...MF289F, values: { lte_band_lock: "0x20880800C5" } }, run: lteBands, forms: [["lte", "SET_LTE_BAND_LOCK"], ["select", "BAND_SELECT"]], key: "lte_band_lock", value: "0x5", other: "0x1" },
  { name: "data roaming", router: { ...MC801A, sim: true }, run: (s, check) => cellularOf(s).setRoaming(true, check), forms: [["plain", "SET_CONNECTION_MODE/roam_setting_option"], ["dial", "SET_CONNECTION_MODE/dial_roam_setting_option"]], key: "roam_setting_option", value: "on", other: "" },
  {
    name: "the data limit",
    router: { ...MC801A, wholeLimit: true },
    run: (s, check) => cellularOf(s).setDataLimit({ enabled: true, bytes: 50 * 1024 ** 3, alertPercent: 90 }, check),
    forms: [["whole", "DATA_LIMIT_SETTING/traffic_clear_date"], ["short", "DATA_LIMIT_SETTING"]],
    key: "data_volume_limit_size",
    value: "50_1024",
    other: "7_1024",
  },
];

describe("zte-goform forms: each setting's forms in turn", () => {
  for (const c of CASES) {
    const [first, second] = [c.forms[0] ?? ["", ""], c.forms[1] ?? ["", ""]];
    const count = (name: string): number => c.requestsPerForm?.[name] ?? 1;
    const everyForm = c.forms.map(([, request]) => request);

    it(`${c.name}: takes the first form in one go`, async () => {
      const r = router(c.router);
      const check = newCheck();
      await r.client.withSession((s) => c.run(s, check));
      assert.deepEqual(ids(r), Array(count(first[0])).fill(first[1].split("/")[0]));
      assert.deepEqual(forms(check), [[first[0], "applied"]]);
      assert.equal(r.state.values[c.key], c.value);
      assert.equal(check.readback, "match");
    });

    it(`${c.name}: names every form when all are refused, and writes nothing back`, async () => {
      const r = router({ ...c.router, refuse: everyForm });
      const start = r.state.values[c.key];
      const check = newCheck();
      await assert.rejects(r.client.withSession(async (s) => {
        // A write of another kind first, so the digest is settled and each form goes out once
        await cellularOf(s).setNetworkMode("lte", newCheck());
        await c.run(s, check);
      }), refusal(...c.forms.map(([name]) => name)));
      assert.equal(writes(r).length, 1 + c.forms.reduce((sum, [name]) => sum + count(name), 0));
      assert.deepEqual(forms(check), c.forms.map(([name]) => [name, "refused"]));
      assert.equal(r.state.values[c.key], start);
    });

    if (c.name !== "the data limit") {
      it(`${c.name}: goes on to the second form when the first is refused or ignored`, async () => {
        for (const [option, result] of [["refuse", "refused"], ["ignore", "no_effect"]] as const) {
          const r = router({ ...c.router, [option]: [first[1]], ...(c.name === "data roaming" ? { values: { dial_roam_setting_option: "" } } : {}) });
          const check = newCheck();
          await r.client.withSession(async (s) => {
            await cellularOf(s).setNetworkMode("lte", newCheck());
            await c.run(s, check);
          }).catch((err: unknown) => {
            // The mock's roaming switch has one name; its second form is tried on a router of its own below
            if (c.name !== "data roaming") throw err;
          });
          assert.deepEqual(forms(check).slice(0, 2).map(([name]) => name), [first[0], second[0]]);
          assert.equal(forms(check)[0]?.[1], result);
          if (c.name === "data roaming") continue;
          assert.deepEqual(forms(check).at(-1), [second[0], "applied"]);
          assert.deepEqual(ids(r).slice(1), [...Array(count(first[0])).fill(first[1].split("/")[0]), ...Array(count(second[0])).fill(second[1].split("/")[0])]);
          if (c.key === "lte_band_lock") assert.equal(r.state.values[c.key], c.value);
        }
      });
    }

    if (c.name !== "data roaming" && !c.name.includes("5G")) {
      it(`${c.name}: writes the earlier setting back once when a form left something else`, async () => {
        const start = { ...router(c.router).state.values }[c.key];
        // The write leaves the wrong value; only the earlier one is taken as asked
        const r = router({ ...c.router, refuse: c.forms.slice(1).map(([, request]) => request).filter((request) => request !== "DATA_LIMIT_SETTING") });
        let wrong = true;
        const post = r.mock.fetchImpl;
        const fetchImpl: typeof fetch = async (input, init) => {
          const answer = await post(input, init);
          if (wrong && String(init?.body).includes(`goformId=${first[1].split("/")[0] ?? ""}`)) {
            wrong = false;
            r.state.values[c.key] = c.other;
          }
          return answer;
        };
        const client = clientOver(r, fetchImpl);
        const check = newCheck();
        await client.withSession((s) => c.run(s, check)).catch(() => undefined);
        assert.deepEqual(forms(check).at(-1), ["restore", "applied"]);
        assert.equal(forms(check).filter(([name]) => name === "restore").length, 1);
        assert.equal(r.state.values[c.key], start);
      });
    }
  }
});

describe("zte-goform forms: 5G bands on the MC888 and MC889 (row 11)", () => {
  it("writes standalone 5G, then 5G beside 4G, each with the bands the router has for it", async () => {
    const r = router({ hw: "MC889HW-1.0.0", model: "MC889", values: { nr5g_sa_band_lock: "28,78", nr5g_nsa_band_lock: "1,28,78", default_nr5g_sa_band_lock: "28,78", default_nr5g_nsa_band_lock: "1,28,78" } });
    await r.client.withSession((s) => s.setBandLock({ lte: "all", keepLte: true, nr: [1, 78], networkMode: null }, newCheck()));
    assert.deepEqual(writes(r).map((f) => [f.get("goformId"), f.get("nr5g_band_mask"), f.get("type")]), [["WAN_PERFORM_NR5G_SANSA_BAND_LOCK", "78", "0"], ["WAN_PERFORM_NR5G_SANSA_BAND_LOCK", "1,78", "1"]]);
    // A band the router has for one kind only: an empty list would take that kind's lock off, so it goes as one list
    const one = router({ hw: "MC889HW-1.0.0", model: "MC889", values: { default_nr5g_sa_band_lock: "78" } });
    await one.client.withSession((s) => s.setBandLock({ lte: "all", keepLte: true, nr: [28], networkMode: null }, newCheck()));
    assert.deepEqual(ids(one), ["WAN_PERFORM_NR5G_BAND_LOCK"]);
  });

  it("puts both lists back in the form that changed them", async () => {
    const values = { nr5g_sa_band_lock: "78", nr5g_nsa_band_lock: "1,78" };
    const r = router({ publicNrForms: true, values, refuse: ["WAN_PERFORM_NR5G_BAND_LOCK", "WAN_PERFORM_NR5G_BAND_LOCK_MERGE"] });
    let halves = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const answer = await r.mock.fetchImpl(input, init);
      if (String(init?.body).includes("SANSA_BAND_LOCK") && ++halves === 2) r.state.values["nr5g_nsa_band_lock"] = "3";
      return answer;
    };
    const client = clientOver(r, fetchImpl);
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: "all", keepLte: true, nr: [28], networkMode: null }, check)).catch(() => undefined);
    assert.deepEqual(forms(check), [["split", "differs"], ["list", "differs"], ["merge", "differs"], ["restore", "applied"]]);
    assert.deepEqual([r.state.values["nr5g_sa_band_lock"], r.state.values["nr5g_nsa_band_lock"]], ["78", "1,78"]);
  });

  it("releases with the router's own bands, and never locks again after a release", async () => {
    const values = { nr5g_sa_band_lock: "78", nr5g_nsa_band_lock: "78", default_nr5g_sa_band_lock: "28,78", default_nr5g_nsa_band_lock: "1,28,78" };
    const r = router({ publicNrForms: true, values });
    const check = newCheck();
    await r.client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([r.state.values["nr5g_sa_band_lock"], r.state.values["nr5g_nsa_band_lock"]], ["28,78", "1,28,78"]);
    assert.deepEqual(forms(check), [["split", "applied"]]);
    const stuck = router({ publicNrForms: true, values, refuse: ["WAN_PERFORM_NR5G_BAND_LOCK", "WAN_PERFORM_NR5G_BAND_LOCK_MERGE"], alters: { WAN_PERFORM_NR5G_SANSA_BAND_LOCK: { nr5g_sa_band_lock: "28" } } });
    const odd = newCheck();
    await stuck.client.withSession((s) => s.unlockAll(odd));
    assert.equal(forms(odd).some(([name]) => name === "restore"), false);
    assert.equal(odd.readback, "mismatch");
  });

  it("counts a form the router accepted and never showed as a mismatch, though it refuses the others", async () => {
    pauses.length = 0;
    const r = router({ publicNrForms: true, ignore: ["WAN_PERFORM_NR5G_SANSA_BAND_LOCK"], refuse: ["WAN_PERFORM_NR5G_BAND_LOCK", "WAN_PERFORM_NR5G_BAND_LOCK_MERGE"] });
    const check = newCheck();
    await r.client.withSession((s) => s.setBandLock({ lte: "all", keepLte: true, nr: [78], networkMode: null }, check));
    assert.deepEqual(forms(check), [["split", "no_effect"], ["list", "refused"], ["merge", "refused"]]);
    assert.equal(check.readback, "mismatch", "accepted and not seen is no refusal");
    assert.deepEqual(pauses, [1000, 1000], "read again after the accepted form only");
  });

  it("locks and releases through the daemon, and puts the earlier bands back on a rollback", async () => {
    const values = { nr5g_sa_band_lock: "1,78", nr5g_nsa_band_lock: "1,78", ppp_status: "ppp_disconnected" };
    const r = router({ publicNrForms: true, values });
    const fx = daemonOn("zte-goform", r.mock.fetchImpl, r.url, ZTE_PASSWORD);
    try {
      const changes: Array<Parameters<NonNullable<typeof fx.core.controls.onExperimentalLock>>[0]> = [];
      fx.core.controls.onExperimentalLock = (change) => changes.push(change);
      const lock = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([r.state.values["nr5g_sa_band_lock"], r.state.values["nr5g_nsa_band_lock"]], ["78", "78"]);
      const [change] = changes;
      assert.ok(change);
      const outcome = await fx.core.controls.rollBackLocks(lock.updatedAtIso, change.saved ?? undefined, "band", () => true);
      assert.equal(outcome.applied, true);
      assert.deepEqual([r.state.values["nr5g_sa_band_lock"], r.state.values["nr5g_nsa_band_lock"]], ["1,78", "1,78"]);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.forms?.some((attempt) => attempt.form === "split" && attempt.result === "applied"), true);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not take a list that stayed for a lock that stayed", async () => {
    // Without the router's own list, "78" after an accepted release could be every band it has: no further form
    const r = router({ publicNrForms: true, values: { nr5g_sa_band_lock: "78" }, ignore: ["WAN_PERFORM_NR5G_SANSA_BAND_LOCK"] });
    const check = newCheck();
    await r.client.withSession((s) => s.unlockAll(check));
    assert.deepEqual(forms(check), [["split", "unknown"]]);
  });
});

describe("zte-goform forms: the MC888's 5G cell (row 12)", () => {
  it("reads a packed lock beside empty fields, and puts the earlier lock back", async () => {
    const empty = { Z5g_lockcell_pci: "0", Z5g_lockcell_arfcn: "0", Z5g_lockcell_band: "0" };
    assert.deepEqual(parseZteLockState({ ...empty, nr5g_cell_lock: "142,650000,78,30" }, 2).nrCell, { locked: true, pci: 142, arfcn: 650000, band: 78, scsKhz: 30 });
    for (const before of ["0,0,0,0", "7,650000,78,30"]) {
      const r = router({ publicNrForms: true, values: { nr5g_cell_lock: before }, refuse: ["NR5G_LOCK_CELL_SET/Z5g_lockcell_pci"] });
      let wrong = true;
      const fetchImpl: typeof fetch = async (input, init) => {
        const answer = await r.mock.fetchImpl(input, init);
        if (wrong && String(init?.body).includes("nr5g_cell_lock")) {
          wrong = false;
          r.state.values["nr5g_cell_lock"] = "9,650000,78,30";
        }
        return answer;
      };
      const client = clientOver(r, fetchImpl);
      const check = newCheck();
      await client.withSession((s) => s.setCellLock(NR_CELL, check)).catch(() => undefined);
      assert.deepEqual(forms(check), [["packed", "differs"], ["fields", "differs"], ["restore", "applied"]]);
      assert.equal(r.state.values["nr5g_cell_lock"], before);
    }
  });
});

describe("zte-goform forms: 4G bands on sticks, the MF289F and the U60 Pro group (rows 14, 15, 17)", () => {
  it("knows ZTE's 4G sticks and pocket routers from its home routers", () => {
    const marks = (modelName: string) => zteMarks({ modelName, hardwareVersion: "" });
    for (const model of ["MF79U", "MF920U", "MF971R", "MF935", "F30A Pro"]) assert.equal(marks(model).pocket4g, true, model);
    for (const model of ["MF286A", "MF283+", "MF289F", "MC801A", "MU5001", "LF501"]) assert.equal(marks(model).pocket4g, false, model);
    assert.equal(marks("MF289F").mf289f, true);
    assert.equal(marks("MF286D").mf289f, false);
  });

  it("sends the 3G mask back as the router reads it, or leaves it out", async () => {
    for (const [value, sent] of [["0x2000004000000000", "0x2000004000000000"], ["", null], ["1+8", null]] as const) {
      const r = router({ ...MF79U, values: { wcdma_band_lock: value } });
      await r.client.withSession((s) => lteBands(s, newCheck()));
      assert.deepEqual([writes(r)[0]?.get("lte_band_lock"), writes(r)[0]?.get("wcdma_band_lock")], ["0x5", sent]);
    }
  });

  it("reads a stick again while its lock does not show yet, three times at most", async () => {
    pauses.length = 0;
    const r = router({ ...MF79U, ignore: ["SET_NETWORK_BAND_LOCK"] });
    await r.client.withSession((s) => lteBands(s, newCheck()));
    assert.deepEqual(pauses, [1000, 1000]);
  });

  it("takes the MF289F's lock off with its own bands, and reads them as no lock", async () => {
    const r = router({ ...MF289F, values: { lte_band_lock: "0x5" } });
    const check = newCheck();
    await r.client.withSession((s) => s.unlockAll(check));
    assert.equal(writes(r)[0]?.get("lte_band_lock"), "0x20880800C5");
    assert.equal(check.readback, "match");
    assert.equal(parseZteLockState({ lte_band_lock: "0x20880800C5" }, 1).lteBands === "all", false, "another model's eight bands are a lock");
  });

  it("sends today's one form where the lock cannot be read beforehand", async () => {
    const r = router({ ...MF79U, values: { lte_band_lock: "" } });
    await r.client.withSession((s) => lteBands(s, newCheck()));
    assert.deepEqual(ids(r), ["BAND_SELECT"]);
  });

  it("tells a decimal list from a mask on the U60 Pro group by what the router reads back", async () => {
    assert.deepEqual(["1,3", "a3e2ab0908df", "0x5", "80005", "5", "28", ""].map(zteLteNotation), ["list", "mask", "mask", "mask", null, null, null]);
    const sentBy = async (now: string, lte: number[]): Promise<Array<string | null>> => {
      const r = router({ ...U60, values: { lte_band_lock: now } });
      const check = newCheck();
      await r.client.withSession((s) => s.setBandLock({ lte, nr: null, networkMode: null }, check));
      assert.equal(check.readback, "match");
      return writes(r).map((f) => f.get("lte_band_lock"));
    };
    assert.deepEqual(await sentBy("a3e2ab0908df", [1, 3]), ["5"], "a mask router gets its mask, as before");
    assert.deepEqual(await sentBy("1,3,28", [3]), ["3"], "a list router gets one band as a list");
    assert.deepEqual(await sentBy("5", [1, 3]), ["1,3"], "digits alone: the list first, which no mask reads like");
    assert.deepEqual(await sentBy("5", [3]), ["4"], "one band could be either: the mask, as before");
  });

  it("goes on to the mask where the router reads a list's first number as one", async () => {
    const r = router({ ...U60, values: { lte_band_lock: "4" } });
    const fetchImpl: typeof fetch = async (input, init) => {
      const answer = await r.mock.fetchImpl(input, init);
      if (r.state.values["lte_band_lock"] === "1,3") r.state.values["lte_band_lock"] = "1";
      return answer;
    };
    const client = clientOver(r, fetchImpl);
    const check = newCheck();
    await client.withSession((s) => lteBands(s, check));
    assert.deepEqual(forms(check), [["list", "differs"], ["mask", "applied"]]);
    assert.equal(r.state.values["lte_band_lock"], "5");
  });

  it("keeps the one form of the F50 family, the standard 5G routers and the ZXIC firmware", async () => {
    for (const [opts, goformId] of [[MC801A, "BAND_SELECT"], [{ hw: "MU300HW1.0", model: "MU300", f50: {} }, "LTE_BAND_LOCK"], [{ hw: "MF286A_HW1.0", model: "MF286A" }, "BAND_SELECT"], [{ reqproc: true }, "BAND_SELECT"]] as const) {
      const r = router(opts);
      const check = newCheck();
      await r.client.withSession((s) => lteBands(s, check));
      assert.deepEqual(ids(r), [goformId]);
      assert.equal(check.forms, undefined);
    }
  });
});

describe("zte-goform forms: the MC888 Pro's field names (row 16)", () => {
  const PRO: ZteRouterOptions = { hw: "MC888ProHW-1.0.0", model: "MC888 Pro", prefixedForms: true };

  it("writes roaming under the name the router has a value for", async () => {
    const r = router({ ...PRO, sim: true });
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setRoaming(true, check));
    assert.deepEqual(writes(r).map((f) => [f.get("ConnectionMode"), f.get("dial_roam_setting_option"), f.get("roam_setting_option")]), [["auto_dial", "on", null]]);
    assert.equal(check.readback, "match");
    // A router that reports neither name: the usual one first, then the other
    const silent = router({ ...PRO, sim: true });
    const fetchImpl: typeof fetch = async (input, init) => (String(input).includes("dial_roam_setting_option") && init?.method !== "POST" ? Response.json({}) : silent.mock.fetchImpl(input, init));
    const client = clientOver(silent, fetchImpl);
    const both = newCheck();
    await client.withSession(async (s) => {
      await cellularOf(s).setNetworkMode("lte", newCheck());
      await cellularOf(s).setRoaming(true, both);
    });
    assert.deepEqual(forms(both), [["plain", "refused"], ["dial", "applied"]]);
    assert.equal(both.readback, "match");
  });

  it("writes the whole data limit under the router's own names, the monthly reset as it reads", async () => {
    const r = router({ ...PRO, wholeLimit: true, values: { flux_limited_disconnect: "0" } });
    const check = newCheck();
    const state = await r.client.withSession(async (s) => {
      await cellularOf(s).setDataLimit({ enabled: true, bytes: 50 * 1024 ** 3, alertPercent: null }, check);
      return cellularOf(s).read();
    });
    const { isTest: _test, goformId: _id, AD: _ad, ...sent } = Object.fromEntries(writes(r)[0] ?? []);
    assert.deepEqual(sent, { flux_data_volume_limit_switch: "1", flux_data_volume_limit_unit: "data", flux_data_volume_limit_size: "50_1024", flux_data_volume_alert_percent: "80", flux_auto_clear_flow_data_switch: "on", flux_clear_date: "5", flux_limited_disconnect: "0" });
    assert.equal(check.readback, "match");
    assert.deepEqual(state?.dataLimit, { enabled: true, bytes: 50 * 1024 ** 3, alertPercent: 80 }, "the settings read it as well");
  });

  it("turns the limit off with every field the MC7010 wants", async () => {
    const r = router({ hw: "MC7010_HW1.0", model: "MC7010", wholeLimit: true, values: { data_volume_limit_switch: "1" } });
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setDataLimit({ enabled: false, bytes: null, alertPercent: null }, check));
    assert.deepEqual(forms(check), [["whole", "applied"]]);
    assert.deepEqual(["data_volume_limit_switch", "data_volume_limit_size", "traffic_clear_date"].map((key) => writes(r)[0]?.get(key)), ["0", "20_1024", "5"]);
    // The short form where the router refuses the whole one
    const other = router({ ...MC801A, wholeLimit: true, refuse: ["DATA_LIMIT_SETTING/traffic_clear_date"] });
    const short = newCheck();
    await assert.rejects(other.client.withSession((s) => cellularOf(s).setDataLimit({ enabled: true, bytes: 1024 ** 3, alertPercent: 80 }, short)), refusal("whole", "short"));
  });

  it("sends today's short form where the router does not report the six", async () => {
    const r = router({ ...MC801A, sim: true });
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setDataLimit({ enabled: true, bytes: 20 * 1024 ** 3, alertPercent: 80 }, check));
    assert.equal(writes(r).length, 1);
    assert.equal(writes(r)[0]?.has("traffic_clear_date"), false);
    assert.equal(check.readback, "match");
  });

  const MANUAL = { mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "none", username: "", password: "" } as const;
  const PROFILES = [zteApnProfile("Default", "internet"), zteApnProfile("Second", "internet")];

  it("writes the access point with the prefixed names after the usual ones are refused, with one disconnect and one reconnect", async () => {
    const r = router({ ...PRO, apn: { profiles: PROFILES } });
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setApn(MANUAL, check, noWait));
    assert.deepEqual(ids(r), ["DISCONNECT_NETWORK", "APN_PROC_EX", "APN_PROC_EX", "APN_PROC_EX", "CONNECT_NETWORK"]);
    assert.deepEqual(forms(check), [["plain", "refused"], ["prefixed", "applied"]]);
    const save = writes(r)[2];
    assert.deepEqual(["apn_pdp_type", "apn_pdp_select", "apn_wan_dial", "apn_wan_apn", "pdp_type", "profile_name", "index"].map((key) => save?.get(key)), ["IP", "auto", "*99#", "example.apn", null, "FengSui", "2"]);
    assert.equal(check.readback, "match");
    assert.equal(r.state.values["ppp_status"], "ppp_connected");
    // Back to the profile that was the default before, by the same names
    const back = newCheck();
    await r.client.withSession((s) => cellularOf(s).restoreApn({ mode: "profile", id: "0" }, back, noWait));
    assert.equal(back.readback, "match");
    assert.equal(r.state.values["apn_wan_apn"], "internet");
    assert.equal(r.state.values["ppp_status"], "ppp_connected");
  });

  it("connects again and refuses as before when no form is taken", async () => {
    for (const choice of [MANUAL, { mode: "auto" } as const]) {
      const r = router({ ...MC801A, apn: { profiles: PROFILES, mode: "manual" }, refuse: ["APN_PROC_EX"] });
      const check = newCheck();
      await assert.rejects(r.client.withSession((s) => cellularOf(s).setApn(choice, check, noWait)), refusal("plain", "prefixed"));
      assert.equal(ids(r).at(-1), "CONNECT_NETWORK");
      assert.equal(ids(r).filter((id) => id === "CONNECT_NETWORK").length, 1);
      assert.equal(ids(r).filter((id) => id === "DISCONNECT_NETWORK").length, 1);
      assert.equal(r.state.values["ppp_status"], "ppp_connected");
      assert.equal(forms(check).some(([name]) => name === "restore"), false);
    }
  });

  it("goes back to automatic with the whole form where the bare one changes nothing", async () => {
    const r = router({ ...MC801A, apn: { profiles: PROFILES, mode: "manual" }, autoNeedsWhole: true });
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setApn({ mode: "auto" }, check, noWait));
    assert.deepEqual(forms(check), [["bare", "no_effect"], ["plain", "applied"]]);
    assert.equal(r.state.values["apn_mode"], "auto");
    assert.equal(check.readback, "match");
  });

  it("makes the earlier access point the default again when a form left another", async () => {
    const r = router({ ...MC801A, apn: { profiles: PROFILES, mode: "manual" }, refuse: ["APN_PROC_EX/apn_pdp_type"] });
    let wrong = true;
    const fetchImpl: typeof fetch = async (input, init) => {
      const answer = await r.mock.fetchImpl(input, init);
      if (wrong && String(init?.body).includes("set_default")) {
        wrong = false;
        r.state.values["Current_index"] = "1";
      }
      return answer;
    };
    const client = clientOver(r, fetchImpl);
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setApn(MANUAL, check, noWait)).catch(() => undefined);
    assert.deepEqual(forms(check), [["plain", "differs"], ["prefixed", "differs"], ["restore", "applied"]]);
    assert.equal(r.state.values["Current_index"], "0");
    assert.equal(ids(r).at(-1), "CONNECT_NETWORK");
  });
});

describe("zte-goform forms: remembered through the daemon", () => {
  const remembered: Array<[string, ZteRouterOptions, (c: ReturnType<typeof daemonOn>["core"]["controls"]) => Promise<unknown>, string, string]> = [
    ["nr-bands", { publicNrForms: true, refuse: ["WAN_PERFORM_NR5G_SANSA_BAND_LOCK"] }, (c) => c.lockBands({ lteBands: "all", nrBands: [28, 78] }), "list", "WAN_PERFORM_NR5G_BAND_LOCK"],
    ["lte-bands", { ...MF79U, refuse: ["SET_NETWORK_BAND_LOCK"] }, (c) => c.lockBands({ lteBands: [1, 3] }), "select", "BAND_SELECT"],
    ["data-limit", { ...MC801A, sim: true, values: { wan_auto_clear_flow_data_switch: "on", traffic_clear_date: "5", data_volume_limit_unit: "data", data_volume_limit_size: "1_1024", data_volume_alert_percent: "80" }, refuse: ["DATA_LIMIT_SETTING/traffic_clear_date"] }, (c) => c.setDataLimit({ enabled: true, bytes: 5 * 1024 ** 3, alertPercent: 80 }, { confirm: true }), "short", "DATA_LIMIT_SETTING"],
  ];
  for (const [kind, opts, run, took, goformId] of remembered) {
    it(`${kind}: the next write starts with the form that took, and the record names the forms`, async () => {
      const r = router(opts);
      const fx = daemonOn("zte-goform", r.mock.fetchImpl, r.url, ZTE_PASSWORD);
      try {
        await run(fx.core.controls);
        const tried = forms(fx.core.scheduler.genericWrites.at(-1));
        assert.equal(tried[0]?.[1], "refused", JSON.stringify(tried));
        assert.deepEqual(tried.filter(([name]) => name !== "sha256" && name !== "md5").at(-1), [took, "applied"]);
        const seen = writes(r).length;
        await run(fx.core.controls);
        const again = writes(r).slice(seen).filter((f) => f.get("goformId") !== "SET_BEARER_PREFERENCE" && !(kind === "nr-bands" && f.get("goformId") === "BAND_SELECT"));
        assert.deepEqual(again.map((f) => f.get("goformId")), [goformId]);
        // The same write again asks for what is there already: the form that took goes out alone, and nothing is credited to it
        assert.deepEqual(forms(fx.core.scheduler.genericWrites.at(-1)), [[took, "unknown"]]);
      } finally {
        await fx.cleanup();
      }
    });
  }
});

describe("zte-goform forms: the older login (row 10)", () => {
  it("sends the SHA-256 of the password's Base64 text where the page's switch reads 1, once", async () => {
    const wanted = sha256Hex(Buffer.from(ZTE_PASSWORD).toString("base64"), true);
    assert.equal(zteLoginPassword({ kind: "sha256" }, ZTE_PASSWORD), wanted);
    const configJs = "var config={WEB_ATTR_IF_SUPPORT_SHA256:1}";
    const r = router({ ...MC801A, ld: null, configJs });
    assert.ok(await r.client.withSession((s) => s.lockState()));
    const refused = router({ ...MC801A, ld: null, configJs, loginResult: "3" });
    await assert.rejects(refused.client.withSession((s) => s.lockState()));
    await assert.rejects(refused.client.withSession((s) => s.lockState()));
    const logins = refused.mock.requests.filter((req) => req.body.includes("goformId=LOGIN")).map((req) => new URLSearchParams(req.body).get("password"));
    assert.deepEqual(logins, [wanted], "one form, once, and the refusal latches");
  });
});

describe("zte-goform forms: the MC8020's numbers (row 18)", () => {
  it("reads a PCI or a cell in decimal only where hexadecimal gives none", () => {
    const read = (raw: Record<string, string>, branch: 1 | 3 = 3) => parseZteGoformTelemetry({ network_type: "ENDC", lte_rsrp: "-81", Z5g_rsrp: "-88", ...raw }, branch);
    const decimal = read({ lte_pci: "211", nr5g_pci: "999", cell_id: "134217758", nr5g_cell_id: "68719476735" });
    assert.deepEqual([decimal.lte?.pci, decimal.nr?.pci, decimal.lte?.cellId, decimal.nr?.cellId], [211, 999, "134217758", "68719476735"]);
    // In range either way: as before
    const both = read({ lte_pci: "142", nr5g_pci: "142", cell_id: "8000001" });
    assert.deepEqual([both.lte?.pci, both.nr?.pci, both.lte?.cellId], [0x142, 0x142, String(0x8000001)]);
    assert.deepEqual([read({ lte_pci: "d3" }).lte?.pci, read({ lte_pci: "fff" }).lte?.pci], [211, null]);
    assert.equal(read({ lte_pci: "999" }, 1).lte?.pci, null, "no other generation");
  });

  it("leaves the serving cell out of the nearby list by the same reading", () => {
    const raw = { lte_pci: "211", wan_active_channel: "300", ngbr_cell_info: "300,211,-9,-90,-60;300,142,-11,-95,-65" };
    assert.deepEqual(parseZteNeighbours(raw, 3)?.map((cell) => cell.pci), [142]);
  });

  it("does so in a session, and keeps the 5G cell's one command", async () => {
    const r = router({ ...MC8020, values: { lte_pci: "211", wan_active_channel: "300", ngbr_cell_info: "300,211,-9,-90,-60;300,142,-11,-95,-65" } });
    assert.deepEqual((await r.client.withSession((s) => fullSession(s).neighbours()))?.map((cell) => cell.pci), [142]);
    assert.equal((await r.client.withSession((s) => s.telemetry()))?.lte?.pci, 211);
    await r.client.withSession((s) => s.setCellLock(NR_CELL, newCheck()));
    assert.deepEqual(ids(r), ["CELL_LOCK"]);
  });
});

/** The same router, with `then` run on it after each write it answered (`answer`: what it says instead of doing it). */
const following = (r: Router, then: (fields: URLSearchParams) => string | void): DriverCpeClient =>
  clientOver(r, async (input, init) => {
    const reply = await r.mock.fetchImpl(input, init);
    const answer = init?.method === "POST" ? then(new URLSearchParams(String(init.body))) : undefined;
    return answer === undefined ? reply : Response.json({ result: answer });
  });
const remembering = (): { check: WriteCheck; kept: string[] } => {
  const kept: string[] = [];
  const memory: FormMemory = { known: () => null, took: (kind, form) => void kept.push(`${kind}:${form}`) };
  const check = newCheck();
  bindFormMemory(check, memory);
  return { check, kept };
};
/** Settles the digest first, so that every form after it goes out once. */
const settled = (run: (s: DriverSession) => Promise<unknown>) => async (s: DriverSession): Promise<void> => {
  await cellularOf(s).setNetworkMode("lte", newCheck());
  await run(s);
};

describe("zte-goform forms: only an accepted write proves a digest", () => {
  it("keeps no digest for a refused write whose setting moved, and takes no refused disconnect for done", async () => {
    const r = router({ ...MC801A, signs: "md5" });
    let flaps = 1;
    const client = following(r, (fields) => {
      if (fields.get("goformId") === "DISCONNECT_NETWORK" && flaps-- > 0) r.state.values["ppp_status"] = "ppp_disconnected";
    });
    const { check, kept } = remembering();
    await assert.rejects(client.withSession((s) => fullSession(s).data.set(false, check, noWait)), CpeApiError);
    assert.deepEqual([forms(check), kept, ids(r)], [[["sha256", "unknown"]], [], ["DISCONNECT_NETWORK"]]);
    // The next write still finds the right one, and the session signs out with it
    const next = remembering();
    await client.withSession((s) => cellularOf(s).setNetworkMode("lte", next.check));
    assert.deepEqual([forms(next.check), next.kept, next.check.readback], [[["sha256", "refused"], ["md5", "applied"]], ["signature:md5"], "match"]);
    assert.equal(r.state.loggedIn, false);
  });

  it("nor credits a written form with what moved after its refusal", async () => {
    const r = router({ ...MC8020, refuse: ["BAND_SELECT", "SET_NETWORK_BAND_LOCK"] });
    const client = following(r, (fields) => {
      if (fields.get("goformId") === "BAND_SELECT") r.state.values["lte_band_lock"] = "0x5";
    });
    const { check, kept } = remembering();
    await client.withSession((s) => lteBands(s, check));
    assert.deepEqual([check.readback, kept, ids(r)], ["match", [], ["BAND_SELECT"]]);
    // Where it moved to something else, the next form is judged for itself
    const next = router({ ...MC8020, refuse: ["BAND_SELECT"] });
    const other = following(next, (fields) => {
      if (fields.get("goformId") === "BAND_SELECT") next.state.values["lte_band_lock"] = "0x1";
    });
    const second = remembering();
    await other.withSession((s) => lteBands(s, second.check));
    assert.deepEqual([second.check.readback, second.kept, ids(next)], ["match", ["signature:sha256", "lte-bands:network"], ["BAND_SELECT", "SET_NETWORK_BAND_LOCK"]]);
  });
});

describe("zte-goform forms: what a run credits and when it stops", () => {
  it("does not remember a refused form for what an earlier one did late", async () => {
    const r = router({ ...MC8020, ignore: ["BAND_SELECT"], refuse: ["SET_NETWORK_BAND_LOCK"] });
    const client = following(r, (fields) => {
      if (fields.get("goformId") === "SET_NETWORK_BAND_LOCK") r.state.values["lte_band_lock"] = "0x5";
    });
    const { check, kept } = remembering();
    await client.withSession(settled((s) => lteBands(s, check)));
    assert.deepEqual([check.readback, kept.filter((entry) => entry.startsWith("lte"))], ["match", []]);
  });

  it("sends no further form once the owner has switched the write off", async () => {
    const r = router({ ...MC8020, ignore: ["BAND_SELECT"] });
    const fx = daemonOn("zte-goform", r.mock.fetchImpl, r.url, ZTE_PASSWORD);
    try {
      const { device } = fx.core.scheduler;
      const off = (): boolean => ids(r).includes("BAND_SELECT");
      const [action, write] = [device.actionAccess.bind(device), device.writeAccess.bind(device)];
      device.actionAccess = (...args) => (off() ? "disabled" : action(...args));
      device.writeAccess = (...args) => (off() ? "disabled" : write(...args));
      await assert.rejects(fx.core.controls.lockBands({ lteBands: [1, 3] }), /Write permission changed/);
      assert.deepEqual(ids(r), ["BAND_SELECT"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("counts a run's time from the login", async () => {
    const r = router({ ...MC8020, ignore: ["BAND_SELECT"] });
    const check = newCheck();
    mock.timers.enable({ apis: ["Date"], now: 1_750_000_000_000 });
    try {
      await r.client.withSession(settled(async (s) => {
        mock.timers.tick(71_000);
        await lteBands(s, check);
      }));
      assert.deepEqual([check.readback, forms(check)], ["mismatch", [["select", "no_effect"]]]);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("zte-goform forms: a rollback leaves what its forms left", () => {
  it("5G bands: never sends the lock again that cut the connection, and says one kind still has it", async () => {
    const r = router({ publicNrForms: true, values: { nr5g_sa_band_lock: "1,78", nr5g_nsa_band_lock: "1,78", ppp_status: "ppp_disconnected" } });
    let rolling = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const fields = new URLSearchParams(String(init?.body));
      const refused = rolling && (/NR5G_BAND_LOCK/.test(fields.get("goformId") ?? "") || (fields.get("type") === "1" && fields.get("nr5g_band_mask") === "1,78"));
      const kept = r.state.values["nr5g_nsa_band_lock"] ?? "";
      const reply = await r.mock.fetchImpl(input, init);
      if (!refused) return reply;
      Object.assign(r.state.values, { nr5g_sa_band_lock: "1,78", nr5g_nsa_band_lock: kept });
      return Response.json({ result: "failure" });
    };
    const fx = daemonOn("zte-goform", fetchImpl, r.url, ZTE_PASSWORD);
    try {
      const changes: Array<Parameters<NonNullable<typeof fx.core.controls.onExperimentalLock>>[0]> = [];
      fx.core.controls.onExperimentalLock = (change) => changes.push(change);
      const lock = await fx.core.controls.lockBands({ nrBands: [28] });
      const [change] = changes;
      assert.ok(change);
      rolling = true;
      const at = writes(r).length;
      await fx.core.controls.rollBackLocks(lock.updatedAtIso, change.saved ?? undefined, "band", () => true).catch(() => undefined);
      const lists = writes(r).slice(at).map((f) => f.get("nr5g_band_mask") ?? f.get("Z5g_lockband_no_format_mask")).filter((list) => list !== null);
      assert.ok(lists.length >= 4 && lists.every((list) => list === "1,78"), JSON.stringify(lists));
      const write = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([r.state.values["nr5g_sa_band_lock"], r.state.values["nr5g_nsa_band_lock"], write?.readback], ["1,78", "28", "mismatch"]);
      assert.equal(write?.forms?.some((attempt) => attempt.form === "restore"), false);
    } finally {
      await fx.cleanup();
    }
  });

  for (const mode of ["manual", "auto"] as const) it(`access point: never makes the one the default again that cut the connection (${mode} before)`, async () => {
    const profiles = [zteApnProfile("Default", "internet"), zteApnProfile("Second", "internet")];
    const r = router({ ...MC801A, sim: true, apn: { profiles, mode } });
    let rolling = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const reply = await r.mock.fetchImpl(input, init);
      if (rolling && String(init?.body).includes("APN_PROC_EX")) Object.assign(r.state.values, { apn_mode: "manual", Current_index: "1" });
      return reply;
    };
    const fx = daemonOn("zte-goform", fetchImpl, r.url, ZTE_PASSWORD);
    try {
      const notices: Array<Parameters<NonNullable<typeof fx.core.controls.onLinkChange>>[0]> = [];
      fx.core.controls.onLinkChange = (notice) => notices.push(notice);
      await fx.core.controls.setApn({ mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "none", username: "", password: "" }, { confirm: true });
      assert.equal(r.state.values["Current_index"], "2");
      const [notice] = notices;
      assert.ok(notice?.change, "the change is handed on to be watched");
      rolling = true;
      r.state.values["ppp_status"] = "ppp_disconnected";
      const at = writes(r).length;
      await fx.core.controls.revertLinkChange(notice.change).catch(() => undefined);
      const sent = writes(r).slice(at).filter((f) => f.get("goformId") === "APN_PROC_EX").map((f) => `${f.get("apn_mode")} ${f.get("index")}`);
      assert.ok(sent.length > 0 && !sent.includes("manual 2"), JSON.stringify(sent));
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.forms?.some((attempt) => attempt.form === "restore"), false);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("zte-goform forms: the two kinds of 5G judged apart", () => {
  const MC889: ZteRouterOptions = { hw: "MC889HW-1.0.0", model: "MC889", publicNrForms: true, values: { nr5g_sa_band_lock: "28,78", nr5g_nsa_band_lock: "1,28,78", default_nr5g_sa_band_lock: "28,78", default_nr5g_nsa_band_lock: "1,28,78" } };
  const nr = (bands: number[], check: WriteCheck) => (s: DriverSession) => s.setBandLock({ lte: "all", keepLte: true, nr: bands, networkMode: null }, check);

  it("does not take one list that reads the same for both where the other kind should hold more", async () => {
    const r = router(MC889);
    const client = following(r, (fields) => {
      if (fields.get("type") !== "1") return;
      r.state.values["nr5g_nsa_band_lock"] = "78";
      return "failure";
    });
    const check = newCheck();
    await client.withSession(settled(nr([1, 78], check)));
    assert.deepEqual([forms(check), check.readback], [[["split", "differs"], ["list", "applied"]], "match"]);
  });

  it("opens the developer options once, however many forms go out", async () => {
    const developerLogins = (r: Router): number => r.mock.requests.filter((req) => req.body.includes("goformId=DEVELOPER_OPTION_LOGIN")).length;
    const r = router({ ...MC889, refuse: ["WAN_PERFORM_NR5G_SANSA_BAND_LOCK"] });
    const check = newCheck();
    await r.client.withSession(nr([78], check));
    const written = (of: WriteCheck): Array<[string, string]> => forms(of).filter(([name]) => name === "split" || name === "list");
    assert.deepEqual([written(check), developerLogins(r)], [[["split", "refused"], ["list", "applied"]], 1]);
    // Refused: every form still goes out and is refused by the router, the password does not go out again
    const shut = router({ ...MC889, refuse: ["DEVELOPER_OPTION_LOGIN"] });
    const tried = newCheck();
    await assert.rejects(shut.client.withSession(nr([78], tried)), CpeApiError);
    assert.deepEqual(written(tried), [["split", "refused"], ["list", "refused"]]);
    assert.equal(developerLogins(shut), 1);
  });

  it("takes each kind with the bands it can have", async () => {
    const r = router(MC889);
    const check = newCheck();
    await r.client.withSession(nr([1, 78], check));
    assert.deepEqual([r.state.values["nr5g_sa_band_lock"], r.state.values["nr5g_nsa_band_lock"], forms(check), check.readback], ["78", "1,78", [["split", "applied"]], "match"]);
  });
});

describe("zte-goform forms: write-backs go where the setting was", () => {
  it("sends digits that could be a list or a mask back as they were read", async () => {
    const r = router({ ...U60, values: { lte_band_lock: "5" }, refuse: [] });
    const client = following(r, (fields) => {
      if (fields.get("lte_band_lock") === "3,20") r.state.values["lte_band_lock"] = "3";
      else if (fields.get("lte_band_lock") === "80004") {
        r.state.values["lte_band_lock"] = "3";
        return "failure";
      }
    });
    const check = newCheck();
    await client.withSession(settled((s) => s.setBandLock({ lte: [3, 20], nr: null, networkMode: null }, check)));
    assert.deepEqual([writes(r).slice(1).map((f) => f.get("lte_band_lock")), forms(check).at(-1)], [["3,20", "80004", "5"], ["restore", "applied"]]);
  });

  it("switches a data limit off again where no size had been set", async () => {
    const r = router({ ...MC801A, sim: true, values: { data_volume_limit_unit: "data", wan_auto_clear_flow_data_switch: "on", traffic_clear_date: "5" }, refuse: [] });
    const client = following(r, (fields) => {
      if (fields.get("goformId") === "DATA_LIMIT_SETTING" && fields.get("data_volume_limit_switch") === "1") r.state.values["data_volume_limit_size"] = "7_1024";
    });
    const check = newCheck();
    await client.withSession(settled((s) => cellularOf(s).setDataLimit({ enabled: true, bytes: 50 * 1024 ** 3, alertPercent: 90 }, check)));
    assert.equal(writes(r).at(-1)?.get("data_volume_limit_switch"), "0");
    assert.deepEqual([r.state.values["data_volume_limit_switch"], check.readback], ["0", "mismatch"]);
  });

  it("tries the short form, and says so, where only the warning share was ignored", async () => {
    const ask = { enabled: true, bytes: 20 * 1024 ** 3, alertPercent: 50 };
    const limit: ZteRouterOptions = { ...MC801A, wholeLimit: true, values: { data_volume_limit_switch: "1" } };
    const deaf = router({ ...limit, ignore: ["DATA_LIMIT_SETTING"] });
    const check = newCheck();
    await deaf.client.withSession(settled((s) => cellularOf(s).setDataLimit(ask, check)));
    assert.deepEqual([forms(check), check.readback], [[["whole", "no_effect"], ["short", "no_effect"]], "mismatch"]);
  });

  const PLACES = ["Z5g_lockcell_pci", "Z5g_lockcell_arfcn", "Z5g_lockcell_band", "Z5g_lockcell_scs"];
  const places = (r: Router): string[] => [r.state.values["nr5g_cell_lock"] ?? "", PLACES.map((key) => r.state.values[key]).join(",")];
  const NONE = "0,0,0,0";

  it("5G cell: puts each of the two places back", async () => {
    // The packed form refused, the other saved with another channel: that one is released, the earlier lock sent again
    const r = router({ publicNrForms: true, values: { nr5g_cell_lock: "211,650000,78,30" } });
    let first = true;
    const client = following(r, (fields) => {
      if (fields.has("Z5g_lockcell_pci")) r.state.values["Z5g_lockcell_arfcn"] = "650001";
      if (fields.has("nr5g_cell_lock") && first) {
        first = false;
        r.state.values["nr5g_cell_lock"] = "211,650000,78,30";
        return "failure";
      }
    });
    const check = newCheck();
    await client.withSession(settled((s) => s.setCellLock(NR_CELL, check)));
    assert.deepEqual([forms(check), places(r), check.readback], [[["packed", "refused"], ["fields", "differs"], ["restore", "applied"]], ["211,650000,78,30", NONE], "mismatch"]);
    // Both held a lock and both were left otherwise: each by its own form, nothing released
    const both = router({ publicNrForms: true, values: { nr5g_cell_lock: "211,650000,78,30", Z5g_lockcell_pci: "211", Z5g_lockcell_arfcn: "650000", Z5g_lockcell_band: "78", Z5g_lockcell_scs: "30" } });
    const odd = following(both, (fields) => {
      if (fields.get("nr5g_cell_lock") === "142,650000,78,30") both.state.values["nr5g_cell_lock"] = "142,650001,78,30";
      if (fields.get("Z5g_lockcell_pci") === "142") both.state.values["Z5g_lockcell_arfcn"] = "650001";
    });
    const twice = newCheck();
    await odd.withSession(settled((s) => s.setCellLock(NR_CELL, twice)));
    assert.deepEqual([forms(twice).at(-1), places(both)], [["restore", "applied"], ["211,650000,78,30", "211,650000,78,30"]]);
    assert.equal(writes(both).some((f) => f.get("nr5g_cell_lock") === NONE), false);
  });

  it("5G cell: does not take a lock while the other place holds a different one", async () => {
    const r = router({ publicNrForms: true, values: { nr5g_cell_lock: "211,650000,78,30" } });
    const client = following(r, (fields) => {
      // Neither the lock nor its release reaches the packed place
      if (!fields.has("nr5g_cell_lock")) return;
      r.state.values["nr5g_cell_lock"] = "211,650000,78,30";
      if (fields.get("nr5g_cell_lock") === NONE) Object.assign(r.state.values, { Z5g_lockcell_pci: "142", Z5g_lockcell_arfcn: "650000", Z5g_lockcell_band: "78", Z5g_lockcell_scs: "30" });
      return "failure";
    });
    const check = newCheck();
    await client.withSession(settled((s) => s.setCellLock(NR_CELL, check)));
    assert.deepEqual([forms(check), places(r), check.readback], [[["packed", "refused"], ["fields", "differs"], ["restore", "differs"]], ["211,650000,78,30", "142,650000,78,30"], "mismatch"]);
  });
});

describe("zte-goform forms: the access point", () => {
  const MANUAL = { mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "none", username: "", password: "" } as const;

  it("goes on to the prefixed names where the usual ones saved a profile without an access point", async () => {
    const r = router({ ...MC801A, prefixedForms: true, apn: { profiles: [zteApnProfile("Default", "internet")] } });
    const client = following(r, (fields) => {
      if (fields.get("goformId") !== "APN_PROC_EX" || !fields.has("pdp_type")) return;
      if (fields.get("apn_action") === "save") r.state.values["APN_configtmp1"] = zteApnProfile("FengSui", "");
      else Object.assign(r.state.values, { apn_mode: "manual", apn_Current_index: "1", apn_wan_apn: "" });
      return "success";
    });
    const { check, kept } = remembering();
    await client.withSession(settled((s) => cellularOf(s).setApn(MANUAL, check, noWait)));
    assert.deepEqual([forms(check), check.readback], [[["plain", "differs"], ["prefixed", "applied"]], "match"]);
    const auto = remembering();
    await client.withSession((s) => cellularOf(s).setApn({ mode: "auto" }, auto.check, noWait));
    assert.deepEqual([...kept, ...auto.kept].filter((entry) => entry.startsWith("apn")), ["apn-manual:prefixed", "apn-auto:bare"], "each keeps a memory of its own");
  });

  it("does not follow a form blind where the list of access points cannot be read after it", async () => {
    const r = router({ ...MC801A, apn: { profiles: [zteApnProfile("Default", "internet")] }, ignore: ["APN_PROC_EX/set_default_flag"] });
    const client = following(r, (fields) => {
      if (fields.get("apn_action") === "set_default") for (const key of ["APN_configtmp0", "APN_configtmp1"]) r.state.values[key] = "";
    });
    const check = newCheck();
    await client.withSession(settled((s) => cellularOf(s).setApn(MANUAL, check, noWait)));
    assert.deepEqual(forms(check), [["plain", "unknown"]]);
  });

  it("does not say it reads as before where FengSui's own profile, the one in use, was written over", async () => {
    const own: ZteRouterOptions = { ...MC801A, apn: { profiles: [zteApnProfile("FengSui", "internet")], mode: "manual" }, refuse: ["APN_PROC_EX/set_default_flag", "APN_PROC_EX/apn_pdp_type"] };
    const r = router(own);
    const { check, kept } = remembering();
    await r.client.withSession(settled((s) => cellularOf(s).setApn(MANUAL, check, noWait)));
    // It is in use with the new access point: done, though the router refused the second request
    assert.deepEqual([forms(check), kept.filter((entry) => entry.startsWith("apn"))], [[["plain", "applied"]], []]);
    assert.equal(ids(r).at(-1), "CONNECT_NETWORK");
    // Left with another access point: a mismatch, and no request that would only look like a way back
    const wrong = router(own);
    const client = following(wrong, (fields) => {
      if (fields.get("apn_action") === "save" && fields.has("pdp_type")) wrong.state.values["APN_configtmp0"] = zteApnProfile("FengSui", "wrong.apn");
    });
    const second = newCheck();
    await client.withSession(settled((s) => cellularOf(s).setApn(MANUAL, second, noWait)));
    assert.deepEqual([forms(second), second.readback], [[["plain", "differs"], ["prefixed", "differs"]], "mismatch"]);
  });
});

describe("zte-goform forms: a write of several parts asks the gate before each", () => {
  const many = Array.from({ length: 41 }, (_, i) => zteSms(i + 1, "+353830000001", "demo"));
  const indices = many.map((row) => row.id);
  const APN = { mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "none", username: "", password: "" } as const;
  const scan = "2,Three,27205,7";
  /** The parts in order; a reconnect is what every write that disconnected ends with, whatever the gate says. */
  const cases: Array<[string, ZteRouterOptions, string[], (s: DriverSession, check: WriteCheck) => Promise<unknown>]> = [
    ["4G bands, 5G bands and the mode", MC801A, ["BAND_SELECT", "WAN_PERFORM_NR5G_BAND_LOCK", "SET_BEARER_PREFERENCE"], (s, check) => s.setBandLock({ lte: [1], nr: [78], networkMode: "lte" }, check)],
    [
      "a whole unlock",
      { ...MC801A, values: { lte_band_lock: "0x1", nr5g_band_mask: "78", lte_pci_lock: "211", lte_earfcn_lock: "300", nr5g_cell_lock: "142,650000,78,30", net_select: "Only_LTE" } },
      ["BAND_SELECT", "WAN_PERFORM_NR5G_BAND_LOCK", "LTE_LOCK_CELL_SET", "NR5G_LOCK_CELL_SET", "SET_BEARER_PREFERENCE"],
      (s, check) => s.unlockAll(check),
    ],
    ["the access point", { ...MC801A, apn: { profiles: [zteApnProfile("Default", "internet")] } }, ["DISCONNECT_NETWORK", "APN_PROC_EX"], (s, check) => cellularOf(s).setApn(APN, check, noWait)],
    ["a search for networks", { ...MC801A, operators: { scan } }, ["DISCONNECT_NETWORK", "SCAN_NETWORK"], (s, check) => cellularOf(s).scanOperators?.(check, noWait) ?? Promise.resolve()],
    ["back to an automatic operator", { ...MC801A, operators: { scan } }, ["DISCONNECT_NETWORK", "SET_BEARER_PREFERENCE"], (s, check) => cellularOf(s).selectOperator({ mode: "auto" }, check, noWait)],
    ["messages marked as read", { ...MC801A, sms: many }, ["SET_MSG_READ", "SET_MSG_READ", "SET_MSG_READ"], (s, check) => fullSession(s).sms.markRead?.(indices, check) ?? Promise.resolve()],
    ["messages deleted", { ...MC801A, sms: many }, ["DELETE_SMS", "DELETE_SMS", "DELETE_SMS"], (s, check) => fullSession(s).sms.delete?.(indices, check) ?? Promise.resolve()],
  ];
  for (const [name, opts, parts, run] of cases) {
    it(name, async () => {
      for (let open = 1; open < parts.length; open += 1) {
        const r = router(opts);
        const check = newCheck();
        bindWriteGate(check, () => { if (ids(r).length >= open) throw new Error("switched off"); });
        await assert.rejects(r.client.withSession((s) => run(s, check)), /switched off/);
        assert.deepEqual(ids(r), [...parts.slice(0, open), ...(parts[0] === "DISCONNECT_NETWORK" ? ["CONNECT_NETWORK"] : [])]);
        if (parts[0] === "DISCONNECT_NETWORK") assert.equal(r.state.values["ppp_status"], "ppp_connected");
      }
    });
  }

  it("does not hold a write-back or the reconnect back", async () => {
    const r = router({ ...MC801A, apn: { profiles: [zteApnProfile("Default", "internet"), zteApnProfile("Second", "internet")], mode: "manual" }, refuse: ["APN_PROC_EX/apn_pdp_type"] });
    let wrong = true;
    const client = following(r, (fields) => {
      if (wrong && fields.get("apn_action") === "set_default") {
        wrong = false;
        r.state.values["Current_index"] = "1";
      }
    });
    const check = newCheck();
    bindWriteGate(check, () => { if (!wrong) throw new Error("switched off"); });
    await assert.rejects(client.withSession((s) => cellularOf(s).setApn(APN, check, noWait)), /switched off/);
    assert.deepEqual([forms(check), r.state.values["Current_index"], ids(r).at(-1)], [[["plain", "differs"], ["restore", "applied"]], "0", "CONNECT_NETWORK"]);
  });
});

describe("zte-goform: what a refused developer login leaves", () => {
  const LOGIN = "DEVELOPER_OPTION_LOGIN";
  const MC889: ZteRouterOptions = { hw: "MC889HW-1.0.0", model: "MC889" };
  // Its locks do not wait for the developer options, so that a lock shows as going out whatever the login came to
  const MC888: ZteRouterOptions = { serviceJs: 'a=hex_md5(rd0+rd1);c({nv:"RD"});d=hex_md5(a+b)', signs: "md5" };
  /** `MC888`, whose page does not say how it signs: the first guess is SHA-256, the router takes MD5. */
  const guessing: ZteRouterOptions = { signs: "md5" };
  const lock = (check: WriteCheck = newCheck()) => (s: DriverSession) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, check);
  /** The requests of a router in the order sent: `cmd` keys, or the action. */
  const wire = (r: Router): string[] => r.mock.requests.map((req) => (req.method === "POST" ? (new URLSearchParams(req.body).get("goformId") ?? "") : (req.query.get("cmd") ?? req.path)));
  const logins = (r: Router): number => wire(r).filter((name) => name === LOGIN).length;
  const locks = (r: Router): number => ids(r).filter((name) => name === "BAND_SELECT").length;
  /** The router answers the developer login with `result` (`null`: the connection breaks) and has `left` tries afterwards. */
  const answering = (r: Router, result: string | null, left?: string): DriverCpeClient =>
    following(r, (fields) => {
      if (fields.get("goformId") !== LOGIN) return;
      if (left !== undefined) r.state.values["psw_fail_num_str"] = left;
      if (result === null) throw new TypeError("connection reset");
      return result;
    });
  /** Runs a lock and says what its record holds of the developer login. */
  const noted = async (client: DriverCpeClient): Promise<Array<[string, string]>> => {
    const check = newCheck();
    await client.withSession(lock(check));
    assert.equal(check.readback, "match");
    assert.ok(!JSON.stringify(check).includes(ZTE_PASSWORD) && !/[0-9a-f]{32}/i.test(JSON.stringify(check)));
    assert.equal(check.endpoints.includes(`zte-goform:${LOGIN}`), (check.forms ?? []).every(({ form }) => !form.endsWith("-not-repeated") && !form.endsWith("-few-tries")));
    return (check.forms ?? []).filter(({ endpoint }) => endpoint.endsWith(LOGIN)).map(({ form, result }) => [form, result]);
  };
  const NOT_REPEATED = [["developer-login-not-repeated", "no_effect"]];

  it("notes one the router took, and sends it again in the next session", async () => {
    const r = router(MC889);
    assert.deepEqual([await noted(r.client), await noted(r.client), logins(r)], [[["developer-login", "applied"]], [["developer-login", "applied"]], 2]);
  });

  it("remembers a wrong password (`3`) and goes on locking without it", async () => {
    const r = router({ ...MC888, refuse: [LOGIN] });
    assert.deepEqual([await noted(r.client), await noted(r.client)], [[["developer-login-3", "refused"]], NOT_REPEATED]);
    await r.client.withSession((s) => s.setCellLock(LTE_CELL, newCheck()));
    assert.deepEqual([logins(r), ids(r)], [1, ["BAND_SELECT", "BAND_SELECT", "LTE_LOCK_CELL_SET"]]);
    assert.equal(wire(r).filter((name) => name === "LD").length, 4, "three logins and the one developer login: no nonce is fetched for one that is not sent");
    assert.equal(r.client.getCircuitBreakerState().tripped, false);
    // Also where the next session signs the other way: the signature was not what the router refused
    const other = router(guessing);
    const client = answering(other, "3", "5");
    assert.deepEqual([await noted(client), await noted(client), logins(other)], [[["developer-login-3", "refused"]], NOT_REPEATED, 1]);
  });

  it("goes by the digest a session signs with, and stops once both were refused", async () => {
    // Nothing this router accepts tells its digest: each session starts with the one the model is remembered by
    const r = router({ ...guessing, refuse: ["BAND_SELECT", "LOGOUT"] });
    const client = answering(r, "failure", "5");
    const sent: number[] = [];
    for (const known of ["md5", "md5", "sha256", "md5"]) {
      const check = newCheck();
      bindFormMemory(check, { known: () => known, took: () => undefined });
      await assert.rejects(client.withSession(lock(check)), CpeApiError);
      sent.push(logins(r));
    }
    assert.deepEqual(sent, [1, 1, 2, 2]);
  });

  it("sends none with a lock's rollback after a refusal", async () => {
    const r = router({ ...MC888, refuse: [LOGIN] });
    const fx = daemonOn("zte-goform", r.mock.fetchImpl, r.url, ZTE_PASSWORD);
    try {
      const held = await fx.core.controls.lockBands({ lteBands: [1] });
      assert.deepEqual([logins(r), r.state.values["lte_band_lock"]], [1, "0x1"]);
      r.state.values["ppp_status"] = "ppp_disconnected";
      await fx.core.controls.rollBackLocks(held.updatedAtIso, undefined, "band", () => true, true);
      assert.deepEqual([logins(r), locks(r)], [1, 2]);
      assert.notEqual(r.state.values["lte_band_lock"], "0x1");
      assert.ok(fx.core.scheduler.genericWrites.some((write) => write.forms?.some(({ form }) => form === "developer-login-not-repeated")));
      assert.ok(!fx.trail().includes(ZTE_PASSWORD) && !fx.trail().includes(sha256Hex(ZTE_PASSWORD)));
    } finally {
      await fx.cleanup();
    }
  });

  it("takes a refusal that cost a try for a wrong password, whichever way it was signed", async () => {
    const r = router(guessing);
    const client = answering(r, "failure", "4");
    assert.deepEqual([await noted(client), await noted(client), logins(r)], [[["developer-login-failure", "refused"]], NOT_REPEATED, 1]);
  });

  for (const [left, name] of [["5", "that cost none"], ["", "after which the count cannot be read"]] as const) {
    it(`sends one ${name} once more, signed the other way`, async () => {
      const r = router(guessing);
      const client = answering(r, "failure", left);
      assert.deepEqual(await noted(client), [["developer-login-failure", "refused"]]);
      // The lock settled MD5, so the next session signs with it
      r.state.values["psw_fail_num_str"] = "5";
      assert.deepEqual(await noted(client), [["developer-login-failure", "refused"]]);
      const signed = r.mock.requests.map((req) => new URLSearchParams(req.body)).filter((fields) => fields.get("goformId") === LOGIN).map(signedBy);
      assert.deepEqual(signed, ["sha256", "md5"]);
      assert.deepEqual([await noted(client), logins(r)], [NOT_REPEATED, 2], "both ways refused");
      // Signed the same way each time, once is all
      const same = router(MC888);
      const again = answering(same, "failure", left);
      assert.deepEqual([await noted(again), await noted(again), logins(same)], [[["developer-login-failure", "refused"]], NOT_REPEATED, 1]);
    });
  }

  it("keeps nothing of one that was not answered, and sends it once in that session", async () => {
    const r = router(MC888);
    const client = answering(r, null);
    await client.withSession(async (s) => {
      await lock()(s);
      await lock()(s);
    });
    assert.equal(logins(r), 1);
    assert.deepEqual([await noted(client), logins(r), locks(r)], [[], 2, 3]);
  });

  it("leaves the last two tries to the owner", async () => {
    for (const [left, sent] of [["2", 0], ["1", 0], ["3", 1], ["", 1]] as const) {
      const r = router({ ...MC888, values: { psw_fail_num_str: left } });
      assert.deepEqual([await noted(r.client), logins(r), locks(r)], [sent ? [["developer-login", "applied"]] : [["developer-login-few-tries", "no_effect"]], sent, 1], left);
    }
  });

  it("tries once more after a new password, a connection saved again or other firmware", async () => {
    const changes: Array<(r: Router) => void> = [
      (r) => {
        // Reloaded, the client keeps its connection; this router's own login takes any password
        r.client.reloadCredentials("another-password");
      },
      (r) => r.client.reconfigure({ cpeUrl: r.url, cpeUsername: "", cpePassword: ZTE_PASSWORD }),
      (r) => void (r.state.values["wa_inner_version"] = "BD_ZTE_MC888V1.0.0B06"),
    ];
    for (const [n, change] of changes.entries()) {
      const r = router({ ...MC888, refuse: [LOGIN], anyLogin: true });
      const run = () => r.client.withSession(lock()).catch(() => undefined);
      await run();
      await run();
      assert.equal(logins(r), 1);
      change(r);
      await run();
      await run();
      assert.equal(logins(r), 2, String(n));
    }
  });

  it("counts the tries left before it asks for the nonce, and sends the login on that nonce", async () => {
    const r = router(MC888);
    await r.client.withSession(lock());
    const sent = wire(r);
    const at = sent.indexOf(LOGIN);
    // `RD` signs the request, as before
    assert.deepEqual(sent.slice(at - 3, at + 1), ["psw_fail_num_str,login_lock_time", "LD", "RD", LOGIN]);
  });

  it("asks a model outside the list for nothing more than before", async () => {
    const r = router({ ...MC801A, serviceJs: MC888.serviceJs ?? "", signs: "md5" });
    await r.client.withSession(lock());
    // The lock's reads by their first key
    assert.deepEqual(wire(r).map((name) => name.split(",")[0]), ["psw_fail_num_str", "model_name", "/js/service.js", "LD", "LOGIN", "RD", "BAND_SELECT", "lte_band_lock", "nr5g_nsa_band_lock", "RD", "LOGOUT"]);
  });
});
