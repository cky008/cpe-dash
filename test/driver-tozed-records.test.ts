import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CpeApiError } from "../src/session-errors.ts";
import type { NetworkMode } from "../src/cellular.ts";
import { cellularOf, daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { TOZED_PASSWORD, TOZED_URL, tozedRouter } from "./helpers/tozed-router.ts";

/**
 * What public projects written against ZLT routers record of the `http.cgi` interface beyond the
 * VN007+ notes: the answers and fields these tests' router gives are theirs. Mock router only.
 */

type Router = ReturnType<typeof tozedRouter>;

/** Command and method of every request, in order. */
function commands(router: Router): string[] {
  return router.mock.requests.map((r) => {
    const body = JSON.parse(r.body) as { cmd: number; method: string };
    return `${body.method} ${body.cmd}`;
  });
}

const writes = (router: Router, cmd: number): Array<Record<string, unknown>> => router.posts.filter((p) => p["cmd"] === cmd);

describe("tozed: the network mode where the router keeps it (218 or 256)", () => {
  it("reads and writes 256 in hexadecimal on a router whose 218 is another page, and never writes 218 there", async () => {
    const router = tozedRouter({ x28pro: true });
    assert.deepEqual(await router.client.withSession((s) => cellularOf(s).read()), { networkMode: "auto" });
    for (const [mode, code] of [["lte", "4"], ["nr_sa", "10"], ["nr_nsa", "C"], ["wcdma", "2"], ["auto", "1C"]] as const) {
      const check = newCheck();
      await router.client.withSession((s) => cellularOf(s).setNetworkMode(mode, check));
      const sent = writes(router, 256).at(-1) ?? {};
      assert.deepEqual([sent["networkMode"], "mode5g" in sent, typeof sent["token"]], [code, false, "string"], mode);
      assert.deepEqual(check, { endpoints: ["tozed:cmd256"], readback: "match", reason: null }, mode);
    }
    assert.equal(writes(router, 256).length, 5, "each sent once");
    assert.deepEqual(writes(router, 218), []);
  });

  it("uses 256 for the mode of a band lock and of an unlock as well", async () => {
    const router = tozedRouter({ x28pro: true });
    const lock = newCheck();
    await router.client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: null, networkMode: "lte" }, lock));
    assert.deepEqual(lock, { endpoints: ["tozed:cmd161", "tozed:cmd256"], readback: "match", reason: null });
    assert.equal((await router.client.withSession((s) => s.lockState()))?.networkMode, "lte");
    const unlock = newCheck();
    await router.client.withSession((s) => s.unlockAll(unlock));
    assert.deepEqual(unlock, { endpoints: ["tozed:cmd161", "tozed:cmd256"], readback: "match", reason: null });
    assert.equal(router.state[256]?.["networkMode"], "1C");
    assert.deepEqual(writes(router, 218), []);
  });

  it("takes a firmware's other automatic codes as automatic, and leaves a code FengSui has no name for unread", async () => {
    const router = tozedRouter({ x28pro: true });
    for (const [code, mode] of [["1E", "auto"], ["e", "auto"], ["40", null]] as Array<[string, NetworkMode | null]>) {
      router.state[256] = { networkMode: code };
      assert.equal((await router.client.withSession((s) => cellularOf(s).read()))?.networkMode, mode, code);
    }
  });

  it("does not ask 256 where 218 holds the mode, nor uses it where neither read shows one", async () => {
    const vn007 = tozedRouter();
    await vn007.client.withSession((s) => cellularOf(s).setNetworkMode("lte", newCheck()));
    assert.ok(!commands(vn007).some((c) => c.endsWith(" 256")));
    const refused = tozedRouter({ refuseGet: 218 });
    refused.state[256] = { networkMode: "1C" };
    assert.equal((await refused.client.withSession((s) => cellularOf(s).read()))?.networkMode, "auto", "a refused 218 is no mode either");
    const neither = tozedRouter({ x28pro: true, refuseGet: 256 });
    await neither.client.withSession((s) => cellularOf(s).setNetworkMode("lte", newCheck()));
    assert.deepEqual([writes(neither, 218).length, writes(neither, 256).length], [1, 0], "today's write stays");
    const odd = tozedRouter({ x28pro: true });
    odd.state[256] = { networkMode: "131" };
    await odd.client.withSession((s) => cellularOf(s).setNetworkMode("lte", newCheck()));
    assert.deepEqual([writes(odd, 218).length, writes(odd, 256).length], [1, 0], "a value that is not one of its codes");
  });
});

describe("tozed: a refused login in the fields the router uses", () => {
  const code = (wanted: string, waitTime: number | null) => (err: unknown): boolean => err instanceof CpeApiError && err.code === wanted && err.waitTime === waitTime;

  it("tells a wrong password from a locked login, although the answer says success", async () => {
    const wrong = tozedRouter({ login: { success: true, cmd: 100, login_fail: "fail", login_times: "1", login_time: "0" } });
    await assert.rejects(wrong.client.withSession((s) => s.telemetry()), code("108006", null));
    const locked = tozedRouter({ login: { success: true, cmd: 100, login_fail: "fail", login_fail2: "fail", login_times: "3", login_time: "180" } });
    await assert.rejects(locked.client.withSession((s) => s.telemetry()), code("108007", 180));
    // The password went out once, and nothing goes out again until someone acts
    for (const router of [wrong, locked]) {
      await assert.rejects(router.client.withSession((s) => s.telemetry()));
      assert.deepEqual(commands(router), ["GET 232", "POST 100"]);
    }
  });

  it("does not take a session id in such an answer for a session", async () => {
    const wrong = tozedRouter({ login: { success: true, cmd: 100, login_fail: "fail", sessionId: "ab".repeat(32) } });
    await assert.rejects(wrong.client.withSession((s) => s.telemetry()), code("108006", null));
    assert.equal(wrong.mock.requests.length, 2);
  });
});

describe("tozed: a reboot the router answers with nothing", () => {
  it("counts as taken, is sent once, and nothing follows it", async () => {
    const router = tozedRouter({ empty: [6] });
    const check = newCheck();
    await router.client.withSession((s) => s.reboot(check));
    assert.deepEqual([check.readback, writes(router, 6).length, commands(router).at(-1)], ["pending", 1, "POST 6"]);
  });

  it("still fails on an answer that says no", async () => {
    const router = tozedRouter({ refuse: 6 });
    await assert.rejects(router.client.withSession((s) => s.reboot(newCheck())), (err: unknown) => err instanceof CpeApiError && err.code === "cmd6");
    assert.equal(writes(router, 6).length, 1);
  });
});

describe("tozed: a cell lock the modem failed", () => {
  it("is not reported as locked, on either radio, and can still be cleared", async () => {
    const router = tozedRouter({ cellLockFails: true });
    const nr = newCheck();
    await router.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, nr));
    assert.deepEqual([nr.readback, nr.reason], ["mismatch", "differs"]);
    const lte = newCheck();
    await router.client.withSession((s) => s.setCellLock({ rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null }, lte));
    assert.equal(lte.readback, "mismatch");
    const state = await router.client.withSession((s) => s.lockState());
    assert.deepEqual([state?.lteCell, state?.nrCell], [{ locked: false }, { locked: false }]);
    // A failed setting left in the router (both radios): an unlock clears it. FengSui itself puts the 5G one back
    router.state[160] = { ...router.state[160], nr_lock_sw: "1", nr_lock_freq: "650000", nr_lock_pci: "142", lock_5g_flag: "-1" };
    const unlock = newCheck();
    await router.client.withSession((s) => s.unlockAll(unlock));
    assert.deepEqual(unlock, { endpoints: ["tozed:cmd160.0", "tozed:cmd160.1"], readback: "match", reason: null });
    assert.deepEqual([router.state[160]?.["lte_lock_sw"], router.state[160]?.["nr_lock_sw"]], ["0", "0"]);
  });

  it("goes by the setting where the flag says anything else, or is not there", async () => {
    const router = tozedRouter();
    for (const flag of ["1", "0", undefined]) {
      router.state[160] = { lte_lock_sw: "1", lte_lock_freq: "300", lte_lock_pci: "211", nr_lock_sw: "0", lock_4g_flag: flag };
      assert.equal((await router.client.withSession((s) => s.lockState()))?.lteCell?.locked, true, String(flag));
    }
  });
});

describe("tozed: why the router refused", () => {
  const messageOf = (router: Router): Promise<string> =>
    router.client.withSession((s) => s.setCellLock({ rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null }, newCheck())).then(
      () => "taken",
      (err: unknown) => (err instanceof CpeApiError && err.code === "cmd160" ? err.message : `unexpected: ${String(err)}`)
    );

  it("says the account has too few rights and to use another one", async () => {
    const router = tozedRouter({ refuse: 160, refuseMessage: "LIMITED_ACCESS" });
    const message = await messageOf(router);
    assert.match(message, /too few rights/);
    assert.match(message, /settings → Router/);
    assert.match(message, /root/);
    assert.equal(writes(router, 160).length, 1, "another form would not help: sent once");
  });

  it("puts the other answers on record into words, and repeats nothing it does not know", async () => {
    for (const [said, words] of [
      ["NO_AUTH", /no longer signed in/],
      ["LOGIN_TIMEOUT", /no longer signed in/],
      ["token error", /write token/],
      ["Invalid CSRF Token", /write token/],
      ["BUSY", /busy/],
      ["Parameters of the CMD can't identify", /does not know this command/],
    ] as const) {
      assert.match(await messageOf(tozedRouter({ refuse: 160, refuseMessage: said })), words, said);
    }
    assert.match(await messageOf(tozedRouter({ refuse: 160, refuseMessage: "something 860000000000000" })), /cmd 160 refused$/);
  });
});

describe("tozed: a band lock the router answers with nothing", () => {
  const target = { lte: [1, 3], nr: [78], networkMode: null };

  it("lets the read-back decide: the bands are there", async () => {
    const router = tozedRouter({ empty: [161] });
    const check = newCheck();
    await router.client.withSession((s) => s.setBandLock(target, check));
    // The same lock again, which is when a router on record answers this way
    const again = newCheck();
    await router.client.withSession((s) => s.setBandLock(target, again));
    for (const c of [check, again]) assert.deepEqual(c, { endpoints: ["tozed:cmd161"], readback: "match", reason: null });
    const unlock = newCheck();
    await router.client.withSession((s) => s.unlockAll(unlock));
    assert.equal(unlock.readback, "match");
    assert.equal(writes(router, 161).length, 3, "each sent once");
  });

  it("lets the read-back decide: nothing changed", async () => {
    const router = tozedRouter({ empty: [161], ignore: [161] });
    const check = newCheck();
    await router.client.withSession((s) => s.setBandLock(target, check));
    assert.deepEqual([check.readback, writes(router, 161).length], ["mismatch", 1]);
  });

  it("does not take an empty answer to any other write", async () => {
    const router = tozedRouter({ empty: [218] });
    await assert.rejects(router.client.withSession((s) => cellularOf(s).setNetworkMode("lte", newCheck())), /empty/);
    assert.equal(writes(router, 218).length, 1);
  });
});

describe("tozed: the operator", () => {
  const read = async (signal: Record<string, unknown>): Promise<Array<string | null | undefined>> => {
    const t = await tozedRouter({ signal }).client.withSession((s) => s.telemetry());
    return [t?.operatorName, t?.plmn];
  };

  it("shows the name where the router gives one, with the code from its PLMN field", async () => {
    assert.deepEqual(await read({ network_operator: "Example Mobile", PLMN: "27201" }), ["Example Mobile", "27201"]);
    assert.deepEqual(await read({ network_operator: "Example Mobile" }), ["Example Mobile", null]);
  });

  it("goes on naming the operator from a code, and shows nothing for a placeholder", async () => {
    assert.deepEqual(await read({ network_operator: "46001" }), ["CUCC", "46001"]);
    assert.deepEqual(await read({ network_operator: "", PLMN: "46001" }), ["CUCC", "46001"]);
    assert.deepEqual(await read({ network_operator: "NULL", PLMN: "NULL" }), [null, null]);
    assert.deepEqual(await read({ network_operator: "0" }), [null, null]);
  });
});

describe("tozed: the mobile data switch", () => {
  it("switches data off and on with 222, once each, and reads it back", async () => {
    const router = tozedRouter();
    assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), true);
    for (const on of [false, true]) {
      const check = newCheck();
      await router.client.withSession((s) => fullSession(s).data.set(on, check, noWait));
      const sent = writes(router, 222).at(-1);
      assert.deepEqual([sent?.["dialMode"], typeof sent?.["token"]], [on ? "1" : "0", "string"]);
      assert.deepEqual(check, { endpoints: ["tozed:cmd222"], readback: "match", reason: null });
      assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), on);
    }
    assert.equal(writes(router, 222).length, 2);
  });

  it("reports a switch that did not follow", async () => {
    const router = tozedRouter({ ignore: [222] });
    const check = newCheck();
    await router.client.withSession((s) => fullSession(s).data.set(false, check, noWait));
    assert.deepEqual([check.readback, writes(router, 222).length], ["mismatch", 1]);
  });

  it("reads it from the dialling page (218) on a router that answers 222 without it", async () => {
    const router = tozedRouter({ x28pro: true, refuseGet: 222 });
    assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), true);
    router.state[218] = { ...router.state[218], dialMode: "0" };
    assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), false);
  });

  it("sends nothing where neither read shows a switch, and says it is unknown", async () => {
    const router = tozedRouter({ refuseGet: 222 });
    assert.equal(await router.client.withSession((s) => fullSession(s).data.enabled()), null);
    await assert.rejects(router.client.withSession((s) => fullSession(s).data.set(false, newCheck(), noWait)), /nothing was sent/);
    assert.deepEqual(writes(router, 222), []);
  });

  it("is a write people can use, through the same control as every other brand's", async () => {
    const router = tozedRouter();
    const fx = daemonOn("tozed", router.mock.fetchImpl, TOZED_URL, TOZED_PASSWORD, "admin");
    try {
      await fx.core.monitor.identifyDevice();
      assert.equal(fx.core.scheduler.getStatus().device.features.mobileData, "enabled");
      assert.equal((await fx.core.controls.setMobileData(false)).mobileDataEnabled, false);
      assert.equal(router.state[222]?.["dialMode"], "0");
      assert.equal(fx.applied.at(-1)?.check?.readback, "match");
    } finally {
      await fx.cleanup();
    }
  });
});
