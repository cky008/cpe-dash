import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stopFengSuiCore } from "../src/core.ts";
import { DeviceAccess, newWriteCheck } from "../src/device-access.ts";
import { DriverRouterSession } from "../src/drivers/adapter.ts";
import { DriverCpeClient, sessionTransport } from "../src/drivers/client.ts";
import { CounterRates } from "../src/drivers/snapshot.ts";
import type { DriverSession } from "../src/drivers/types.ts";
import { zteGoformProtocol } from "../src/drivers/zte/goform.ts";
import { LanHttp, deadlineSignal } from "../src/protocols/transport.ts";
import { SchedulerStoppedError } from "../src/scheduler.ts";
import { CpeApiError, CpeSessionDeadlineError } from "../src/session-errors.ts";
import { type SessionAttempt, SessionClient } from "../src/session-client.ts";
import { DLINK_PASSWORD, DLINK_URL, dlinkRouter } from "./helpers/dlink-router.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { LanRouterMock } from "./helpers/lan-router.ts";
import { prepareSmsSubmission } from "../src/sms/submission.ts";
import { createBrandSmsFixture, smsWritesOf } from "./helpers/sms-brand-fixture.ts";
import { openwrtRouter } from "./helpers/openwrt-router.ts";
import { ZTE_PASSWORD, zteRouter, zteSms } from "./helpers/zte-goform-router.ts";
import { ZWRT_PASSWORD, zwrtRouter } from "./helpers/zte-zwrt-router.ts";
import { zteZwrtProtocol } from "../src/drivers/zte/zwrt.ts";

/**
 * A session cut short: its deadline passed, or the daemon is stopping. Whatever the work was in the
 * middle of, a request the session owes the router (the connect after a disconnect) still goes out,
 * once, before the logout; and nothing of the work goes out once the session is over. Mock routers
 * only.
 */

const SCAN = '2,"DemoNet","27201",7,1;1,"Three","27202",7,1';

/** Wait until `seen` holds (the mock routers answer within a tick). */
async function until(seen: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400 && !seen(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(seen(), what);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A transport on a router that answers everything, with the session's own signal to cut it by. */
function transport() {
  const sent: string[] = [];
  let calls = 0;
  const session = new AbortController();
  const fetchImpl: typeof fetch = async (input, init) => {
    calls += 1;
    if (init?.signal?.aborted) throw init.signal.reason;
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return new Response("{}", { status: 200 });
  };
  const http = new LanHttp({ baseUrl: "http://192.168.0.1", fetchImpl, timeoutMs: 1000, signal: session.signal });
  return { http, session, sent, calls: (): number => calls };
}

describe("a session's transport: what the session owes, and its end", () => {
  it("sends an owed request once however often it is asked for, and keeps a refusal as its answer", async () => {
    const { http, sent } = transport();
    assert.equal(http.owes, false);
    const connect = http.owe(async () => {
      await http.request({ method: "POST", path: "/connect" });
    });
    assert.equal(http.owes, true, "owed from the moment it is taken on");
    await Promise.all([connect(), connect()]);
    await connect();
    assert.deepEqual(sent, ["POST /connect"]);
    assert.equal(http.owes, false);
    await http.settleOwed();
    assert.deepEqual(sent, ["POST /connect"], "nothing is left for the session's end to send");

    // One the router refused was sent: it is not sent again, by the work or at the session's end
    let tries = 0;
    const refused = http.owe(async () => {
      tries += 1;
      throw new Error("refused by the router");
    });
    await assert.rejects(refused(), /refused by the router/);
    await assert.rejects(refused(), /refused by the router/);
    await http.settleOwed();
    assert.equal(tries, 1);
  });

  it("counts a send that died with the session as not sent, and sends it at the session's end, once", async () => {
    const { http, session, sent } = transport();
    const connect = http.owe(async () => {
      await http.request({ method: "POST", path: "/connect" });
    });
    session.abort(new Error("the deadline passed"));
    await assert.rejects(connect(), /the deadline passed/);
    assert.deepEqual(sent, [], "it never left");
    assert.equal(http.owes, true, "so it is still owed");

    // The session's end: a signal of its own, and what is owed first
    const bound = deadlineSignal(1000);
    http.retarget(bound.signal);
    await http.settleOwed();
    bound.clear();
    assert.deepEqual(sent, ["POST /connect"]);
    // Work that wakes late asks for the same send, not another
    await connect();
    await http.settleOwed();
    assert.deepEqual(sent, ["POST /connect"]);
  });

  it("settles what is owed in the order it was taken on, and never throws", async () => {
    const { http, session, sent } = transport();
    http.owe(async () => {
      await http.request({ method: "POST", path: "/first" });
    });
    http.owe(() => Promise.reject(new Error("the router is gone")));
    http.owe(async () => {
      await http.request({ method: "POST", path: "/third" });
    });
    session.abort(new Error("stopping"));
    const bound = deadlineSignal(1000);
    http.retarget(bound.signal);
    await http.settleOwed();
    bound.clear();
    assert.deepEqual(sent, ["POST /first", "POST /third"]);
  });

  it("takes on nothing once the session is cut short: no disconnect can go out then, so no connect is owed", async () => {
    const { http, session, sent } = transport();
    session.abort(new Error("the deadline passed"));
    assert.throws(
      () =>
        http.owe(async () => {
          await http.request({ method: "POST", path: "/connect" });
        }),
      /the deadline passed/
    );
    assert.equal(http.owes, false);
    const bound = deadlineSignal(1000);
    http.retarget(bound.signal);
    await http.settleOwed();
    bound.clear();
    assert.deepEqual(sent, [], "the session's end sends nothing either");
  });

  it("waits inside the session only as long as the session lasts", async () => {
    const { http, session } = transport();
    const startedAt = performance.now();
    await http.sleep(20);
    assert.ok(performance.now() - startedAt >= 15);
    const waiting = http.sleep(60_000);
    session.abort(new Error("stopping"));
    await assert.rejects(waiting, /stopping/);
    await assert.rejects(http.sleep(1), /stopping/, "nothing waits in a session that is over");
  });

  it("lets nothing out once the session is over, not even as far as the socket", async () => {
    const { http, sent, calls } = transport();
    await http.request({ method: "GET", path: "/status" });
    http.close();
    await assert.rejects(http.request({ method: "GET", path: "/status" }), /session is over/);
    await assert.rejects(http.request({ method: "POST", path: "/connect" }), /session is over/);
    assert.deepEqual(sent, ["GET /status"]);
    assert.equal(calls(), 1, "no request was handed to fetch after the end");
  });
});

describe("the session client: work that a cut leaves behind", () => {
  /** A protocol whose logout notes when it runs, on a transport of a plain list. */
  function recordingClient(events: string[], sessionMaxHoldMs: number) {
    return new SessionClient<{ name: string }>(
      {
        retryOccupiedLogin: false,
        attempt(): SessionAttempt<{ name: string }> {
          return {
            precheck: () => Promise.resolve(null),
            login: () => Promise.resolve(),
            session: { name: "session" },
            logout: () => {
              events.push("logout");
              return Promise.resolve(1);
            },
          };
        },
      },
      { cpeUrl: "http://192.168.0.1", cpeUsername: "admin", cpePassword: "session_cut_password", sessionMaxHoldMs }
    );
  }

  it("lets work that ends with the cut finish before the logout begins", async () => {
    const events: string[] = [];
    const client = recordingClient(events, 60);
    // Work that waits on the session and cleans up when the wait is cut, as a driver's does
    const cutShort = client.withSession(
      () =>
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            events.push("work unwinding");
            // A few turns of the event loop, as an aborted request and a finally block take
            setTimeout(() => {
              events.push("work ended");
              reject(new Error("cut"));
            }, 20);
          }, 60);
        })
    );
    await assert.rejects(cutShort, CpeSessionDeadlineError);
    assert.deepEqual(events, ["work unwinding", "work ended", "logout"]);
  });

  it("does not wait long for work that never ends: the slot is freed all the same", async () => {
    const events: string[] = [];
    const client = recordingClient(events, 60);
    const startedAt = performance.now();
    await assert.rejects(client.withSession(() => new Promise<never>(() => undefined)), CpeSessionDeadlineError);
    assert.deepEqual(events, ["logout"]);
    assert.ok(performance.now() - startedAt < 1500, "bounded: a hung piece of work never pins the slot");
  });
});

/** The posts a ZTE router took that matter here, in order. */
const zteSteps = (state: { posts: Array<{ goformId: string }> }): string[] => state.posts.map((post) => post.goformId).filter((id) => id.endsWith("_NETWORK") || id === "LOGOUT");

/** After its disconnect the router never says the connection went down: whoever waits for that, waits. */
function neverReportsDown(mock: LanRouterMock, state: { posts: Array<{ goformId: string }> }): void {
  const answer = mock.handler;
  mock.handler = (req) => {
    const between = state.posts.some((post) => post.goformId === "DISCONNECT_NETWORK") && !state.posts.some((post) => post.goformId === "CONNECT_NETWORK");
    if (between && req.method === "GET" && (req.query.get("cmd") ?? "").includes("ppp_status")) return new Promise(() => undefined);
    return answer(req);
  };
}

describe("a driver session: its transport ends with it", () => {
  it("hands the work the session's transport, and closes it once the session has signed out", async () => {
    const { client, state, mock } = zteRouter();
    let kept: LanHttp | null = null;
    await client.withSession(async (session) => {
      kept = sessionTransport(session);
      assert.ok(kept, "a session the client opened has its transport");
      assert.equal(kept.cut.aborted, false);
      assert.equal(kept.owes, false);
    });
    assert.equal(state.loggedIn, false);
    const held = kept as LanHttp | null;
    assert.ok(held);
    // Whoever kept hold of it (work a cut left behind) sends nothing in a session that is over
    const requests = mock.requests.length;
    await assert.rejects(held.request({ method: "GET", path: "/goform/goform_get_cmd_process" }), /session is over/);
    assert.equal(mock.requests.length, requests);
    // A stand-in session no client opened has none: nothing can cut it short
    assert.equal(sessionTransport({} as never), null);
  });

  it("does not let an owed request the router never answers keep the logout from its turn", async () => {
    const { state, mock } = zteRouter();
    const client = new DriverCpeClient({ protocol: zteGoformProtocol, cpeUrl: "http://192.168.0.1", cpePassword: ZTE_PASSWORD, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000, sessionMaxHoldMs: 150, logoutTimeoutMs: 300 });
    const startedAt = performance.now();
    await assert.rejects(
      client.withSession(async (session) => {
        const http = sessionTransport(session);
        assert.ok(http);
        // Owed, and whatever sends it never comes back
        http.owe(() => new Promise<void>(() => undefined));
        await http.sleep(60_000);
      }),
      CpeSessionDeadlineError
    );
    assert.equal(state.loggedIn, false, "signed out all the same");
    assert.ok(performance.now() - startedAt < 1500, "after half of the logout's time at most");
  });

  it("redials a session no client opened as off, then on, each once, also when the off is refused", async () => {
    const sent: boolean[] = [];
    let refuseOff = false;
    const standIn = {
      family: "zte-goform",
      open: true,
      data: {
        enabled: () => Promise.resolve(null),
        set: (on: boolean): Promise<void> => {
          sent.push(on);
          return !on && refuseOff ? Promise.reject(new Error("refused by the router")) : Promise.resolve();
        },
      },
    } as unknown as DriverSession;
    const session = new DriverRouterSession(standIn, { device: new DeviceAccess({ family: "zte-goform" }), noteRouterModel: () => undefined, readSection: (_section, read) => read(), latestTelemetry: () => null }, new CounterRates());
    const write = { generic: true, lteBands: null, check: newWriteCheck() };
    assert.equal((await session.reconnect(write)).reconnecting, true);
    assert.deepEqual(sent, [false, true]);
    assert.equal(write.check.readback, "pending", "the polls that follow tell whether a new connection came up");
    refuseOff = true;
    sent.length = 0;
    await assert.rejects(session.reconnect({ generic: true, lteBands: null, check: newWriteCheck() }), /refused by the router/);
    assert.deepEqual(sent, [false, true], "connected again all the same, once");
  });
});

describe("zte-goform: a redial cut short between its disconnect and its connect", () => {
  it("sends the connect it owes before signing out when the session's deadline passes, and nothing afterwards", async () => {
    const { state, mock } = zteRouter();
    neverReportsDown(mock, state);
    const fx = daemonOn("zte-goform", mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD, "", { connection: { sessionMaxHoldMs: 400 } });
    try {
      await assert.rejects(fx.core.controls.reconnectCellular(), CpeSessionDeadlineError);
      assert.deepEqual(zteSteps(state), ["DISCONNECT_NETWORK", "CONNECT_NETWORK", "LOGOUT"], "connected again, then signed out");
      assert.equal(state.values["ppp_status"], "ppp_connected", "the router is not left offline");
      assert.equal(state.loggedIn, false);
      // The work that was cut is over: nothing of it wakes later and reaches the router
      const requests = mock.requests.length;
      await pause(1300);
      assert.equal(mock.requests.length, requests, "not one request after the session ended");
      assert.deepEqual(zteSteps(state), ["DISCONNECT_NETWORK", "CONNECT_NETWORK", "LOGOUT"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("sends the connect it owes before signing out when the daemon stops in the middle", async () => {
    const { state, mock } = zteRouter();
    neverReportsDown(mock, state);
    const fx = daemonOn("zte-goform", mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD, "", { stopGraceMs: 30 });
    try {
      const redialing = assert.rejects(fx.core.controls.reconnectCellular(), SchedulerStoppedError);
      await until(() => state.posts.some((post) => post.goformId === "DISCONNECT_NETWORK"), "the disconnect went out");
      await stopFengSuiCore(fx.core);
      await redialing;
      assert.deepEqual(zteSteps(state), ["DISCONNECT_NETWORK", "CONNECT_NETWORK", "LOGOUT"]);
      assert.equal(state.values["ppp_status"], "ppp_connected");
    } finally {
      await fx.cleanup();
    }
  });

  it("connects again as well when a search for networks, made with the connection down, is cut by a stop", async () => {
    // A search that never ends: the router's page waits for it with the connection down
    const { state, mock } = zteRouter({ operators: { scan: SCAN, busy: 100_000 } });
    const fx = daemonOn("zte-goform", mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD, "", { stopGraceMs: 30 });
    try {
      const searching = assert.rejects(fx.core.controls.scanOperators({ confirm: true }), SchedulerStoppedError);
      await until(() => state.posts.some((post) => post.goformId === "SCAN_NETWORK"), "the search began, with the connection down");
      assert.equal(state.values["ppp_status"], "ppp_disconnected");
      await stopFengSuiCore(fx.core);
      await searching;
      assert.deepEqual(zteSteps(state), ["DISCONNECT_NETWORK", "SCAN_NETWORK", "CONNECT_NETWORK", "LOGOUT"]);
      assert.equal(state.values["ppp_status"], "ppp_connected");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("d-link: a restart of the data connection cut short", () => {
  it("sends the connect it owes before signing out when the daemon stops between the two", async () => {
    const { state, writes, mock } = dlinkRouter({ autoConnect: false });
    // After the disconnect the router's status never answers: the restart waits for the connection to go down
    const answer = mock.handler;
    mock.handler = (req) => {
      const between = writes.some((write) => write["CfgType"] === "connect_btn" && write["connect"] === 0) && !writes.some((write) => write["CfgType"] === "connect_btn" && write["connect"] === 1);
      if (between && req.method === "GET" && req.query.get("DynUpdate") === "up_5s") return new Promise(() => undefined);
      return answer(req);
    };
    const fx = daemonOn("dlink", mock.fetchImpl, DLINK_URL, DLINK_PASSWORD, "admin", { stopGraceMs: 30 });
    try {
      const changing = assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true }), SchedulerStoppedError);
      await until(() => writes.some((write) => write["CfgType"] === "connect_btn" && write["connect"] === 0), "the disconnect went out");
      await stopFengSuiCore(fx.core);
      await changing;
      assert.deepEqual(
        writes.filter((write) => write["CfgType"] === "connect_btn").map((write) => write["connect"]),
        [0, 1],
        "connected again, once"
      );
      assert.equal(state.connected, true, "the router is not left offline");
      assert.equal(state.sid, null, "and signed out");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("zte-goform: a message to several recipients cut short", () => {
  it("sends the recipients still to come nothing once the session is cut, and reports what the router took as submitted", async () => {
    // The router takes each message and then never says whether it went out
    const { state, mock } = zteRouter({ sendStatus: "1" });
    const fx = createBrandSmsFixture({
      family: "zte-goform",
      cpeUrl: "http://192.168.0.1",
      username: "",
      password: ZTE_PASSWORD,
      fetchImpl: mock.fetchImpl,
      // The router is asked once a second, as the daemon does: the session's deadline passes while the first wait runs
      service: { sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), sendStatusTimeoutMs: 45_000 },
      connection: { sessionMaxHoldMs: 500 },
    });
    try {
      const outcome = await fx.service.send({ phones: ["+353830000001", "+353830000002"], content: "hello", source: "web" });
      assert.equal(outcome.result.submitted, true, "the router took the first message: not a failed send, so nobody sends it again");
      const sends = (): string[] => state.posts.filter((post) => post.goformId === "SEND_SMS").map((post) => post.fields.get("Number") ?? "");
      assert.deepEqual(sends(), ["+353830000001"], "the second recipient was not reached");
      assert.equal(state.loggedIn, false, "signed out");
      // The loop that was cut is over: no later turn of it reaches the router, signed in or not
      const requests = mock.requests.length;
      await pause(1300);
      assert.equal(mock.requests.length, requests, "not one request after the session ended");
      assert.deepEqual(sends(), ["+353830000001"]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("a message the router took, then an error", () => {
  const standInFor = (send: (phone: string, onAccepted: () => void) => Promise<{ state: "sent" | "failed" | "unconfirmed"; code: string | null }>) => {
    const sent: string[] = [];
    const standIn = {
      family: "openwrt",
      open: true,
      sms: {
        keepsSent: false,
        list: () => Promise.resolve([]),
        counters: () => Promise.resolve({ localUnread: 0, localInbox: 0, localOutbox: 0, localDraft: 0, localMax: 0, newest: 0 }),
        send: (phone: string, _content: string, _check: unknown, options: { onAccepted: () => void }) => {
          sent.push(phone);
          return send(phone, options.onAccepted);
        },
      },
    } as unknown as DriverSession;
    const session = new DriverRouterSession(standIn, { device: new DeviceAccess({ family: "openwrt" }), noteRouterModel: () => undefined, readSection: (_section, read) => read(), latestTelemetry: () => null }, new CounterRates());
    return { session, sent };
  };

  it("counts only confirmed recipients across sent, unconfirmed and refused results in one submission", async () => {
    const { session, sent } = standInFor(async (phone, onAccepted) => {
      if (phone.endsWith("3")) return { state: "failed", code: "refused" };
      onAccepted();
      if (phone.endsWith("4")) throw new Error("the final status read failed");
      return { state: phone.endsWith("1") ? "sent" : "unconfirmed", code: null };
    });
    let count = 0;
    const numbers = [1, 2, 3, 4].map(n => `+35383000000${n}`);
    const outcome = await session.sendSms(prepareSmsSubmission(numbers, "example"), {
      onConfirmed: n => { count += n; },
    }, { generic: true, lteBands: null, check: newWriteCheck() });
    assert.equal(count, 1);
    assert.deepEqual(sent, numbers);
    assert.equal(outcome.result.timedOutWaitingStatus, false);
    assert.equal(outcome.result.sentPhones.length, 3, "a caller should not retry accepted submissions");
  });

  it("counts the recipient the router took as submitted, not failed, when an error follows; the ones after it are not tried", async () => {
    const { session, sent } = standInFor(async (phone, onAccepted) => {
      onAccepted();
      if (phone === "+353830000001") throw new Error("the status read failed");
      return { state: "sent", code: null };
    });
    const write = { generic: true, lteBands: null, check: newWriteCheck() };
    const outcome = await session.sendSms(prepareSmsSubmission(["+353830000001", "+353830000002"], "hello"), { sleep: async () => undefined }, write);
    assert.deepEqual(sent, ["+353830000001"], "the second recipient was not tried");
    assert.deepEqual(outcome.result.sentPhones, ["+353830000001"], "the router took the first message: nobody sends it again");
    assert.deepEqual(outcome.result.failedPhones, ["+353830000002"]);
    assert.equal(outcome.result.ok, false);
  });

  it("still refuses the send as a whole when the router took nothing", async () => {
    const { session, sent } = standInFor(async () => {
      throw new Error("refused by the router");
    });
    const write = { generic: true, lteBands: null, check: newWriteCheck() };
    await assert.rejects(session.sendSms(prepareSmsSubmission(["+353830000001", "+353830000002"], "hello"), { sleep: async () => undefined }, write), /refused by the router/);
    assert.deepEqual(sent, ["+353830000001"]);
  });

  it("calls a long message unconfirmed when the modem refuses a later part: its first part went out", async () => {
    let parts = 0;
    const { client } = openwrtRouter({
      sms: [],
      qmodem: true,
      // The first part goes out, the second is refused
      get sendAnswer(): string | undefined {
        parts += 1;
        return parts === 1 ? undefined : "+CMS ERROR: 38";
      },
    });
    let accepted = 0;
    const outcome = await client.withSession((s) => {
      const send = s.sms?.send;
      assert.ok(send);
      return send("+353830000001", "x".repeat(200), newWriteCheck(), { statusTimeoutMs: 3000, sleep: async () => undefined, onAccepted: () => (accepted += 1) });
    });
    assert.equal(parts, 2, "a message of two parts");
    assert.equal(accepted, 1);
    assert.deepEqual(outcome, { state: "unconfirmed", code: null }, "not failed: sending it again would send its first part twice");
  });
});

describe("a band lock on a router whose LTE bands read back as none", () => {
  it("takes an empty list as unread: a lock of 5G bands alone is refused before anything is sent", async () => {
    const written: unknown[] = [];
    const standIn = {
      family: "openwrt",
      open: true,
      lockState: () => Promise.resolve({ lteBands: [], nrBands: [78], lteCell: null, nrCell: null, networkMode: null, supportedLte: null, supportedNr: null }),
      setBandLock: (target: unknown) => {
        written.push(target);
        return Promise.resolve();
      },
    } as unknown as DriverSession;
    const session = new DriverRouterSession(standIn, { device: new DeviceAccess({ family: "openwrt" }), noteRouterModel: () => undefined, readSection: (_section, read) => read(), latestTelemetry: () => null }, new CounterRates());
    const write = { generic: true, lteBands: null, check: newWriteCheck() };
    await assert.rejects(
      session.lockBands({ lteBands: undefined, nrBands: [78] } as never, { previousLock: () => ({ mode: "unlocked", updatedAtIso: "", lteBands: "all", nrBands: [], cellLock: null }), cachedTelemetry: () => null }, write),
      /LTE bands could not be read/
    );
    assert.deepEqual(written, [], "no band list of none is written");
  });
});

describe("zte-zwrt: a delete cut short while it waits for the router to say it is done", () => {
  it("ends the wait with the session, so none of it reaches the router once the logout has begun", async () => {
    const { mock, state } = zwrtRouter({ sms: [zteSms(1, "DemoBank", "hello", "0", "26,11,09,08,00,00,+0")] });
    const client = new DriverCpeClient({ protocol: zteZwrtProtocol, cpeUrl: "http://192.168.0.1", cpePassword: ZWRT_PASSWORD, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
    const original = mock.handler;
    let stopped = false;
    mock.handler = async (req) => {
      // A router that takes its time to sign the session out
      if (req.body.includes("web_logout")) await pause(200);
      const reply = await original(req);
      // It takes the delete and never says it is done
      if (req.body.includes("zwrt_wms_delete_sms")) state.smsStatus["6"] = "1";
      // The daemon stops just after the first answer to "is it done?", as the wait for the next ask begins
      if (req.body.includes("zwrt_wms_get_cmd_status") && !stopped) {
        stopped = true;
        setTimeout(() => client.abortActiveSession(new SchedulerStoppedError()), 15);
      }
      return reply;
    };
    await assert.rejects(
      client.withSession((s) => smsWritesOf(s).delete([1], newWriteCheck())),
      SchedulerStoppedError
    );
    // Long enough for the wait the stop cut short to have ended, had it gone on
    await pause(600);
    const bodies = mock.requests.map((request) => request.body);
    const logout = bodies.findIndex((body) => body.includes("web_logout"));
    assert.ok(logout >= 0, "signed out");
    assert.deepEqual(bodies.slice(logout + 1), [], "not one request once the logout began");
    assert.equal(bodies.filter((body) => body.includes("zwrt_wms_get_cmd_status")).length, 1, "asked once, before the stop");
  });
});

describe("self-healing's redial cut short before it began", () => {
  it("sends no connect to a router whose data was switched off on purpose when the stop comes while the switch is read", async () => {
    const router = zwrtRouter();
    const fx = daemonOn("zte-zwrt", router.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD, "", { stopGraceMs: 30 });
    try {
      // The owner switched mobile data off: the WAN is down on purpose
      await fx.core.controls.setMobileData(false);
      const writes = (): unknown[] => router.calls.filter((call) => call.method === "set_wwaniface").map((call) => call.args["enable"]);
      assert.deepEqual(writes(), [0]);
      // The repair's session reads the data call twice: in the telemetry, then as the switch. The daemon stops while
      // the router takes its time over the second
      const original = router.mock.handler;
      let reads = 0;
      // Set inside the handler, so typed by hand: the compiler would otherwise read it as always `null`
      let stopping = null as Promise<void> | null;
      router.mock.handler = async (req) => {
        if (req.body.includes("get_wwaniface") && ++reads === 2) {
          stopping = stopFengSuiCore(fx.core);
          await pause(200);
        }
        return await original(req);
      };
      await assert.rejects(fx.core.controls.reconnectWan(), SchedulerStoppedError);
      await stopping;
      await pause(100);
      assert.deepEqual(writes(), [0], "nothing switched the data on again");
      assert.equal(router.state.wwan["enable"], "0");
      assert.equal(reads, 2, "the stop came while the switch was read, and nothing was read after it");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("a wrong password whose refusal is read as the session is cut short", () => {
  it("still latches the breaker, so the next session sends no password", async () => {
    const { mock } = zteRouter();
    const client = new DriverCpeClient({ protocol: zteGoformProtocol, cpeUrl: "http://192.168.0.1", cpePassword: "a wrong password", fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
    const logins = (): number => mock.requests.filter((req) => req.method === "POST" && LanRouterMock.form(req).get("goformId") === "LOGIN").length;
    const original = mock.handler;
    mock.handler = async (req) => {
      // The router refused the password; the daemon stops while it is asked what the refusal was (attempts left, a lock)
      if (logins() > 0 && req.method === "GET" && (req.query.get("cmd") ?? "").includes("psw_fail_num_str")) {
        client.abortActiveSession(new SchedulerStoppedError());
        await pause(50);
      }
      return await original(req);
    };
    await assert.rejects(client.withSession(async () => "work"));
    assert.equal(logins(), 1);
    assert.equal(client.getCircuitBreakerState().tripped, true, "latched on the refusal that came in as the session ended");
    await assert.rejects(
      client.withSession(async () => "work"),
      (err: unknown) => err instanceof CpeApiError && err.isCircuitBreakerFatal
    );
    assert.equal(logins(), 1, "the same password is never tried again");
  });
});
