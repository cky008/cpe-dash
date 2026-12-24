import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { type FengSuiCore, createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { type StrictCpe, type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";

function setup(fault?: (p: string, method: string) => StrictFault | undefined): { cpe: StrictCpe; core: FengSuiCore; close: () => Promise<void> } {
  const cpe = createStrictCpe({ fault });
  const dir = tempDir("fengsui-fidelity-");
  const core = createFengSuiCore({
    connection: mockConnection(cpe, { requestTimeoutMs: 3000 }),
    stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "fidelity_key" }),
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    pollIntervalMs: 60_000,
  });
  core.monitor.init();
  return {
    cpe,
    core,
    close: async () => {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    },
  };
}

const settingsWrites = (cpe: StrictCpe): string[] =>
  cpe.stats.writes.map((w) => w.path).filter((p) => p.startsWith("/api/security/") || p === "/api/wlan/wlandbho");

describe("telemetry snapshots never fabricate data from failed reads", () => {
  it("fails the whole refresh on a transport error in a core endpoint instead of caching zeros", async () => {
    let broken = false;
    const fx = setup((p) => (broken && p === "/api/monitoring/traffic-statistics" ? "transport" : undefined));
    try {
      const good = await fx.core.monitor.refreshTelemetry();
      assert.ok(good && good.traffic.downloadBps > 0);
      const pointsBefore = fx.core.monitor.queryTimeSeries({ preset: "1h" }).points.length;

      broken = true;
      await assert.rejects(() => fx.core.monitor.refreshTelemetry(), /fetch failed/);
      assert.equal(fx.core.monitor.getCachedTelemetry()?.capturedAtMs, good.capturedAtMs, "cache keeps the last real snapshot");
      const points = fx.core.monitor.queryTimeSeries({ preset: "1h" }).points;
      assert.equal(points.length, pointsBefore);
      assert.ok(points.every((pt) => pt.dlAvgBps !== null && pt.dlAvgBps > 0), "no 0 bps sample from a broken session");
      assert.equal(fx.core.scheduler.getStatus().mode, "cpe_unreachable");
      assert.equal(fx.cpe.isSlotTaken(), false, "the failed session still logged out");
    } finally {
      await fx.close();
    }
  });

  it("records read sessions, browser yields, time on air and applied writes with no message or address", async () => {
    let bad = false;
    const fx = setup(p => bad && p === "/api/device/signal" ? { cpeError: "100003" } : undefined);
    const { monitor, controls } = fx.core;
    try {
      await monitor.refreshTelemetry();
      await monitor.refreshTopology();
      await monitor.refreshNeighbors();
      fx.cpe.human.loginSameIp();
      assert.equal(await monitor.refreshTelemetry(), null);
      fx.cpe.human.logout();
      bad = true;
      await assert.rejects(monitor.refreshTelemetry(), /100003/);
      bad = false;
      await controls.setMobileData(false);
      const days = monitor.timeseries.journal.days(Date.now());
      const total = (key: "reads" | "yields" | "readOK" | "writes") => days.reduce((n,r) => n + (r.service?.[key] ?? 0), 0);
      assert.equal(total("yields"), 1);
      assert.equal(total("reads"), 4);
      assert.equal(total("readOK"), 3);
      assert.equal(total("writes"), 1);
      assert.ok(days.some(r => r.devices && r.devices.peak >= 1));
      assert.ok(days.some(r => r.traffic?.dl?.sum));
      assert.ok(days.some(r => r.cells?.neighbors.length));
      assert.ok(days.some(r => r.signal?.lte));
    } finally { await fx.close(); }
  });

  it("keeps a missing HiLink rate and malformed counter out of history", async () => {
    const fx = setup(p => {
      if (p === "/api/monitoring/traffic-statistics") return { body: "<response><CurrentDownloadRate>0</CurrentDownloadRate></response>" };
      if (p === "/api/monitoring/month_statistics") return { body: "<response><CurrentMonthDownload>unknown</CurrentMonthDownload></response>" };
      return undefined;
    });
    try {
      await fx.core.monitor.refreshTelemetry();
      const ring = fx.core.monitor.timeseries;
      const day = ring.journal.days(Date.now())[0]!;
      assert.equal(day.traffic?.dl?.sum, 0);
      assert.equal(day.traffic?.ul, undefined);
      assert.equal(day.cycles, undefined);
      assert.equal(ring.toSnapshot().fineSlots[0]?.ul.count, 0);
    } finally { await fx.close(); }
  });

  it("keeps the two connection times of a HiLink router only where it reported them", async () => {
    const kept = async (total: string, month: string) => {
      const fx = setup(p => {
        if (p === "/api/monitoring/traffic-statistics") return { body: `<response><CurrentDownloadRate>0</CurrentDownloadRate>${total}</response>` };
        if (p === "/api/monitoring/month_statistics") return { body: `<response><CurrentMonthDownload>7</CurrentMonthDownload><CurrentMonthUpload>3</CurrentMonthUpload>${month}</response>` };
        return undefined;
      });
      try {
        await fx.core.monitor.refreshTelemetry();
        const [cycle] = fx.core.monitor.timeseries.journal.days(Date.now())[0]!.cycles!;
        return [cycle!.bytes, cycle!.connectedSec, cycle!.totalConnectedSec];
      } finally { await fx.close(); }
    };
    assert.deepEqual(await kept("<TotalConnectTime>3547601</TotalConnectTime>", "<MonthDuration>2036051</MonthDuration>"), ["10", 2036051, 3547601]);
    assert.deepEqual(await kept("<TotalConnectTime>0</TotalConnectTime>", "<MonthDuration>0</MonthDuration>"), ["10", 0, 0]);
    // The settings show 0 for these; history says nothing
    assert.deepEqual(await kept("", ""), ["10", undefined, undefined]);
    assert.deepEqual(await kept("<TotalConnectTime>unknown</TotalConnectTime>", "<MonthDuration></MonthDuration>"), ["10", undefined, undefined]);
  });

  it("requires the core endpoints even when the router answers them with an error code", async () => {
    const fx = setup((p) => (p === "/api/device/signal" ? { cpeError: "100003" } : undefined));
    try {
      await assert.rejects(() => fx.core.monitor.refreshTelemetry(), /100003/);
      assert.equal(fx.core.monitor.getCachedTelemetry(), null);
    } finally {
      await fx.close();
    }
  });

  it("degrades optional endpoints only on router error codes, never on transport failures", async () => {
    const unsupported = setup((p) => (p === "/api/device/ri" ? { cpeError: "100002" } : undefined));
    try {
      const snap = await unsupported.core.monitor.refreshTelemetry();
      assert.ok(snap);
      assert.equal(snap.rf.lteMimoRank, null, "unsupported optional endpoint degrades to null");
      assert.equal(snap.rf.lteRsrpDbm, -87);
    } finally {
      await unsupported.close();
    }
    const dropped = setup((p) => (p === "/api/device/ri" ? "transport" : undefined));
    try {
      await assert.rejects(() => dropped.core.monitor.refreshTelemetry(), /fetch failed/);
    } finally {
      await dropped.close();
    }
  });

  it("reads router settings all-or-nothing", async () => {
    const fx = setup((p) => (p === "/api/security/nat" ? { cpeError: "100003" } : undefined));
    try {
      await assert.rejects(() => fx.core.monitor.refreshSettings(), /100003/);
      assert.equal(fx.core.monitor.getCachedSettings(), null, "no snapshot with guessed switch states");
    } finally {
      await fx.close();
    }
  });
});

describe("telemetry listeners", () => {
  it("hands every snapshot to every listener even when one registered before them throws", async () => {
    const fx = setup();
    try {
      fx.core.monitor.on("telemetry", () => {
        throw new Error("a listener registered first fails");
      });
      let heard = 0;
      fx.core.monitor.on("telemetry", () => {
        heard += 1;
      });
      assert.ok(await fx.core.monitor.refreshTelemetry());
      assert.equal(heard, 1, "self-healing and the SMS counters listen after the event stream");
    } finally {
      await fx.close();
    }
  });
});

describe("stale keep-alive sockets (UND_ERR_SOCKET) on the real router", () => {
  it("retries an idempotent GET on a closed reused socket instead of failing the snapshot", async () => {
    const hits = new Map<string, number>();
    const fx = setup((p, method) => {
      const n = (hits.get(p) ?? 0) + 1;
      hits.set(p, n);
      if (method === "GET" && (p === "/api/monitoring/month_statistics" || p === "/api/sms/sms-count") && n <= 2) return "stale-socket";
      if (method === "GET" && p === "/api/user/state-login" && n === 1) return "stale-socket";
      return undefined;
    });
    try {
      const snap = await fx.core.monitor.refreshTelemetry();
      assert.ok(snap, "two stale sockets in a row are absorbed");
      assert.equal(snap.traffic.monthTotalBytes > 0, true);
      assert.equal(hits.get("/api/monitoring/month_statistics"), 3);
      assert.equal(fx.core.scheduler.getStatus().mode, "idle");
    } finally {
      await fx.close();
    }
  });

  it("keeps at most six GETs of a session in flight, in the order they were asked for", async () => {
    const cpe = createStrictCpe();
    let inFlight = 0;
    let most = 0;
    const started: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      if ((init?.method ?? "GET") !== "GET" || !p.startsWith("/api/burst/")) return cpe.fetchImpl(input, init);
      started.push(p);
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response("<response><n>1</n></response>", { status: 200 });
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl });
    const paths = Array.from({ length: 13 }, (_, i) => `/api/burst/${i}`);
    const outcome = await client.withSessionDetailed((session) => Promise.all(paths.map((p) => session.get(p))));
    assert.equal(outcome.status, "ok");
    assert.ok(most <= 6, `${most} at once`);
    assert.deepEqual(started, paths);
  });

  it("waits before it resends a GET on a closed socket, so a router short of connections gets a moment", async () => {
    const times: number[] = [];
    const fx = setup((p, method) => {
      if (method !== "GET" || p !== "/api/monitoring/start_date") return undefined;
      times.push(performance.now());
      return times.length <= 3 ? "stale-socket" : undefined;
    });
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry(), "three closed sockets in a row are absorbed");
      assert.equal(times.length, 4);
      const gaps = times.slice(1).map((at, i) => at - (times[i] ?? 0));
      assert.ok((gaps[0] ?? 0) >= 140 && (gaps[1] ?? 0) >= 440 && (gaps[2] ?? 0) >= 990, gaps.join());
      assert.equal(fx.core.scheduler.getStatus().mode, "idle");
    } finally {
      await fx.close();
    }
  });

  it("gives up after the retry budget with a CpeTransportError naming the endpoint and cause", async () => {
    const fx = setup((p, method) => (method === "GET" && p === "/api/device/signal" ? "stale-socket" : undefined));
    try {
      await assert.rejects(
        () => fx.core.monitor.refreshTelemetry(),
        (err: unknown) =>
          err instanceof Error &&
          err.name === "CpeTransportError" &&
          /^GET \/api\/device\/signal: fetch failed \(UND_ERR_SOCKET: other side closed\)$/.test(err.message)
      );
      assert.equal(fx.cpe.count("/api/device/signal"), 4, "one request plus three retries");
      assert.equal(fx.cpe.isSlotTaken(), false);
    } finally {
      await fx.close();
    }
  });

  it("aborts a request its session left running once logout begins, so a stale socket never resends it", async () => {
    const cpe = createStrictCpe();
    let logoutBegan = false;
    let sentAfterLogout = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      if (p === "/api/user/logout") logoutBegan = true;
      if (p !== "/api/device/signal") return cpe.fetchImpl(input, init);
      if (logoutBegan) sentAfterLogout += 1;
      // In flight until logout begins, then the reused socket turns out closed, unless the request was aborted first
      await new Promise<void>((resolve, reject) => {
        const poll = setInterval(() => {
          if (!logoutBegan) return;
          clearInterval(poll);
          resolve();
        }, 1);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(poll);
          reject(init.signal?.reason);
        }, { once: true });
      });
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl });
    let abandoned: Promise<unknown> = Promise.resolve();
    const outcome = await client.withSessionDetailed(async (session) => {
      // Work that does not wait for its own request: the request outlives the session
      abandoned = session.get("/api/device/signal").catch((err: unknown) => err);
      return "returned early";
    });
    assert.equal(outcome.status, "ok");
    await abandoned;
    assert.equal(sentAfterLogout, 0, "no request with the old cookie after logout began");
    assert.equal(cpe.isSlotTaken(), false);
  });

  it("yields at once to an occupied slot while it respects the browser, whatever retry count it is given", async () => {
    const cpe = createStrictCpe();
    cpe.human.loginCrossIp();
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl });
    const outcome = await client.withSessionDetailed(async () => "never runs", { respectBrowserSession: true, retriesOnOccupied: 2, occupiedRetryDelayMs: 1 });
    assert.equal(outcome.status, "yielded");
    assert.equal(cpe.stats.challengeCalls, 1, "one login attempt, no retry against the person in the router's page");
  });

  it("never retries a POST, even on a stale socket", async () => {
    const fx = setup((p, method) => (method === "POST" && p === "/api/security/upnp" ? "stale-socket" : undefined));
    try {
      await assert.rejects(() => fx.core.controls.setSecuritySwitches({ upnpEnabled: false }), /POST \/api\/security\/upnp/);
      assert.equal(fx.cpe.count("/api/security/upnp", "POST"), 1, "a write is sent at most once");
    } finally {
      await fx.close();
    }
  });
});

describe("read-modify-write controls never write guessed values", () => {
  it("aborts a firewall change before any write when the current switches cannot be read", async () => {
    for (const fault of ["transport", { cpeError: "100003" }, { body: "<response></response>" }] satisfies StrictFault[]) {
      const fx = setup((p, method) => (p === "/api/security/firewall-switch" && method === "GET" ? fault : undefined));
      try {
        await assert.rejects(() =>
          fx.core.controls.setSecuritySwitches({ upnpEnabled: false, firewall: { wanPortPingSwitch: true } })
        );
        assert.deepEqual(settingsWrites(fx.cpe), [], `no UPnP or firewall write after a failed read (${JSON.stringify(fault)})`);
        assert.equal(fx.cpe.router.firewall.macFilter, 0);
      } finally {
        await fx.close();
      }
    }
  });

  it("aborts a DMZ change before the UPnP write when the current DMZ host cannot be read", async () => {
    const fx = setup((p, method) => (p === "/api/security/dmz" && method === "GET" ? "transport" : undefined));
    try {
      await assert.rejects(() => fx.core.controls.setSecuritySwitches({ upnpEnabled: true, dmz: { enabled: false } }));
      assert.deepEqual(settingsWrites(fx.cpe), []);
    } finally {
      await fx.close();
    }
  });

  it("aborts a Wi-Fi 7 toggle when the current MLO/DBHO state cannot be read or parsed", async () => {
    for (const fault of ["transport", { body: "<html>not json</html>" }, { body: '{"MloEnable":true}' }] satisfies StrictFault[]) {
      const fx = setup((p, method) => (p === "/api/wlan/wlandbho" && method === "GET" ? fault : undefined));
      try {
        await assert.rejects(() => fx.core.controls.setWifi7Settings({ mloEnable: false }));
        assert.deepEqual(settingsWrites(fx.cpe), [], `no Wi-Fi write after ${JSON.stringify(fault)}`);
        assert.deepEqual(fx.cpe.router.wifi, { MloEnable: true, DbhoEnable: true });
      } finally {
        await fx.close();
      }
    }
  });

  it("keeps the untouched switches when the reads succeed", async () => {
    const fx = setup();
    try {
      fx.cpe.router.firewall.macFilter = 1;
      await fx.core.controls.setSecuritySwitches({ firewall: { wanPortPingSwitch: true } });
      assert.deepEqual(fx.cpe.router.firewall, { main: 1, ipFilter: 1, wanPing: 1, macFilter: 1, urlFilter: 0 });
      await fx.core.controls.setWifi7Settings({ dbhoEnable: false });
      assert.deepEqual(fx.cpe.router.wifi, { MloEnable: true, DbhoEnable: false });
      assert.deepEqual(fx.cpe.stats.writes.filter((w) => w.path === "/api/wlan/wlandbho").map((w) => w.body), ['{"data":{"DbhoEnable":false}}'], "the other switch is not sent along");
    } finally {
      await fx.close();
    }
  });
});
