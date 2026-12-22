import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLinkChange } from "../src/cellular.ts";
import { CellularMcpTools } from "../src/mcp-cellular-tools.ts";
import { EphemeralCpeSession, HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";
import { type FamilyWrites, createCpeFamily } from "./helpers/cpe-family.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";

const MODE = "/api/net/net-mode";
const DIAL = "/api/dialup/dial";
const modelWrite: NonNullable<FamilyWrites["modelWrite"]> = (path, xml, settings) => {
  if (path === DIAL) return /^<request><Action>[01]<\/Action><\/request>$/.test(xml) ? true : "100005";
  if (path !== MODE) return undefined;
  const mode = getXmlTag(xml, "NetworkMode");
  const option = getXmlTag(xml, "networkOption");
  if (!mode || !["00", "03", "08"].includes(mode) || !option || !["0", "1", "2"].includes(option)
    || getXmlTag(xml, "LTEBand") !== settings.LTEBand || getXmlTag(xml, "NetworkBand") !== settings.NetworkBand) return "-1";
  Object.assign(settings, { NetworkMode: mode, networkOption: option });
  return true;
};
function router(onRequest?: (path: string, method: string, body: string, reply: Response) => Response) {
  const mock = createCpeFamily({ model: "H165-383", login: "sha256", tokenFlow: "token", writes: { cellular: {}, modelWrite }, endpoints: {
    [MODE]: "<response><NetworkMode>00</NetworkMode><NetworkBand>03</NetworkBand><LTEBand>05</LTEBand><networkOption>0</networkOption><LTEBandOption>0</LTEBandOption></response>",
    "/api/net/net-mode-list": "<response><AccessList><Access>03</Access><Access>00</Access><Access>08</Access></AccessList></response>",
    "/api/net/net-feature-switch": "<response><reconnect_switch>1</reconnect_switch></response>",
  } });
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (target, init) => {
    const reply = await mock.fetchImpl(target, init);
    const path = new URL(String(target)).pathname;
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    if (path === DIAL || path === "/api/net/reconnect" || path === "/api/user/logout") calls.push(path + " " + (getXmlTag(body, "Action") ?? ""));
    return onRequest?.(path, method, body, reply) ?? reply;
  };
  return { ...daemonOn("huawei", fetchImpl, "http://192.168.8.1", mock.password), mock, calls };
}

describe("H165-383 cellular controls (#71)", () => {
  it("reports the roaming switch through MCP even before a poll can tell whether the SIM is roaming (#71)", async () => {
    const fx = router((path, method, _body, reply) => path === "/api/dialup/connection" && method === "GET"
      ? new Response("<response><RoamAutoConnectEnable>0</RoamAutoConnectEnable></response>", { headers: reply.headers }) : reply);
    try {
      await fx.core.monitor.identifyDevice();
      const tools = new CellularMcpTools({ core: fx.core });
      const read = (refresh: boolean) => tools.execute("get_cellular_settings", { refresh });
      assert.equal((await read(false))["roaming"], null);
      assert.deepEqual((await read(true))["roaming"], { active: null, dataAllowed: false });
      const requests = fx.mock.stats.requests.length;
      assert.deepEqual((await read(false))["roaming"], { active: null, dataAllowed: false });
      assert.equal(fx.mock.stats.requests.length, requests);
    } finally { await fx.cleanup(); }
  });

  it("reads the H165 monthly plan in bytes independently of the display unit, with no plan write (#71)", async () => {
    const path = "/api/monitoring/start_date";
    let response = "<response><SetMonthData>1</SetMonthData><DataLimit>12GB</DataLimit><trafficmaxlimit>12884901888</trafficmaxlimit><MonthThreshold>75</MonthThreshold></response>";
    const fx = router((url, method, _body, reply) => url === path && method === "GET" ? new Response(response, { headers: reply.headers }) : reply);
    try {
      await fx.core.monitor.identifyDevice();
      const read = async () => (await fx.core.controls.readCellular())?.dataLimit;
      assert.deepEqual(await read(), { enabled: true, bytes: 12 * 1024 ** 3, alertPercent: 75 });
      response = "<response><SetMonthData>0</SetMonthData><trafficmaxlimit>0</trafficmaxlimit><MonthThreshold>101</MonthThreshold></response>";
      assert.deepEqual(await read(), { enabled: false, bytes: null, alertPercent: null });
      response = "<response><SetMonthData>2</SetMonthData><trafficmaxlimit>9007199254740992</trafficmaxlimit><MonthThreshold>0</MonthThreshold></response>";
      assert.equal(await read(), null);
      response = "<error><code>100002</code></error>";
      const settings = await fx.core.controls.readCellular();
      assert.equal(settings?.dataLimit, null);
      assert.equal(settings?.networkMode?.current, "auto");
      assert.equal(fx.core.scheduler.device.writeState("dataLimit"), "not_implemented");
      assert.equal(fx.mock.stats.writes.length, 0);
    } finally { await fx.cleanup(); }
  });

  it("uses the reported preferred modes, keeps the band masks and can restore the independent 5G preference", async () => {
    const fx = router();
    try {
      await fx.core.monitor.identifyDevice();
      const view = (await fx.core.controls.readCellular())?.networkMode;
      assert.equal(view?.current, "auto");
      assert.deepEqual(view?.options.toSorted(), ["auto", "lte", "nr_sa"]);
      await assert.rejects(fx.core.controls.setNetworkMode("lte_tdd", { confirm: true }), /offers no/);
      await fx.core.controls.setNetworkMode("nr_sa", { confirm: true });
      const first = fx.mock.stats.writes.filter(w => w.path === MODE);
      assert.equal(first.length, 1);
      const body = first[0]?.body ?? "";
      for (const [key, value] of Object.entries({ NetworkMode: "08", NetworkBand: "03", LTEBand: "05", networkOption: "1" })) assert.equal(getXmlTag(body, key), value);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
      const change = fx.linkChanges.at(-1)?.change;
      assert.deepEqual(change, { kind: "network_mode", previous: "auto", previous5gOption: "0" });
      assert.ok(isLinkChange(change));
      assert.equal(isLinkChange({ ...change, previous5gOption: "9" }), false);
      fx.mock.setConnectionStatus("902");
      await fx.core.controls.revertLinkChange(change);
      assert.equal(fx.mock.settings.netMode.NetworkMode, "00");
      assert.equal(fx.mock.settings.netMode.networkOption, "0");
    } finally { await fx.cleanup(); }
  });

  it("opens no link watch for the mode it is in already: an outage would not be that write's doing", async () => {
    const fx = router();
    try {
      await fx.core.monitor.identifyDevice();
      const same = await fx.core.controls.setNetworkMode("auto", { confirm: true });
      assert.equal(same.readback, "match");
      assert.equal(fx.mock.stats.writes.filter(w => w.path === MODE).length, 1, "still sent once");
      assert.deepEqual(fx.linkChanges, []);
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      assert.equal(fx.linkChanges.length, 1);
    } finally { await fx.cleanup(); }
  });

  it("sets the 5G mode (SA, NSA, SA+NSA) with the mode in one write, puts it back on rollback, and refuses NSA in 5G only (#71)", async () => {
    const fx = router();
    try {
      await fx.core.monitor.identifyDevice();
      const view = (await fx.core.controls.readCellular())?.networkMode;
      assert.deepEqual(view?.fiveGMode, { current: "nsa", options: ["sa", "nsa", "sa_nsa"] });
      // SA for SMS, still automatic: one write, the band masks kept
      await fx.core.controls.setNetworkMode("auto", { confirm: true, fiveGMode: "sa" });
      const writes = fx.mock.stats.writes.filter((w) => w.path === MODE);
      assert.equal(writes.length, 1);
      for (const [key, value] of Object.entries({ NetworkMode: "00", NetworkBand: "03", LTEBand: "05", networkOption: "1" })) assert.equal(getXmlTag(writes[0]?.body ?? "", key), value);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
      const change = fx.linkChanges.at(-1)?.change;
      assert.deepEqual(change, { kind: "network_mode", previous: "auto", previous5gOption: "0" });
      assert.deepEqual((await fx.core.controls.readCellular())?.networkMode?.fiveGMode?.current, "sa");
      // The WAN stays down: the 5G mode from before comes back
      fx.mock.setConnectionStatus("902");
      await fx.core.controls.revertLinkChange(change);
      assert.equal(fx.mock.settings.netMode.networkOption, "0");
      fx.mock.setConnectionStatus("901");
      // 4G only hides the 5G mode on the router's page, and 5G only is SA: either refuses another before sending
      const sent = fx.mock.stats.requests.length;
      await assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true, fiveGMode: "sa_nsa" }), /only with the automatic network mode/);
      await assert.rejects(fx.core.controls.setNetworkMode("nr_sa", { confirm: true, fiveGMode: "nsa" }), /NSA needs a 4G anchor/);
      assert.equal(fx.mock.stats.requests.length, sent, "refused before any login");
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      // In 4G only the option the router keeps is stale: not reported as the 5G mode in use
      assert.equal((await fx.core.controls.readCellular())?.networkMode?.fiveGMode?.current, null);
      await fx.core.controls.setNetworkMode("nr_sa", { confirm: true, fiveGMode: "sa" });
      assert.deepEqual([fx.mock.settings.netMode.NetworkMode, fx.mock.settings.netMode.networkOption], ["08", "1"]);
    } finally { await fx.cleanup(); }
  });

  it("rolls back to 5G only whatever 5G mode the router reported with it: 5G only is written as SA", async () => {
    const fx = router();
    try {
      await fx.core.monitor.identifyDevice();
      Object.assign(fx.mock.settings.netMode, { NetworkMode: "08", networkOption: "2" });
      await fx.core.controls.setNetworkMode("auto", { confirm: true });
      const change = fx.linkChanges.at(-1)?.change;
      assert.deepEqual(change, { kind: "network_mode", previous: "nr_sa", previous5gOption: "2" });
      fx.mock.setConnectionStatus("902");
      await fx.core.controls.revertLinkChange(change);
      assert.deepEqual([fx.mock.settings.netMode.NetworkMode, fx.mock.settings.netMode.networkOption], ["08", "1"]);
    } finally { await fx.cleanup(); }
  });

  it("reports the 5G mode the router keeps for the automatic mode while it is in 4G or 5G only", async () => {
    const fx = router();
    try {
      await fx.core.monitor.identifyDevice();
      Object.assign(fx.mock.settings.netMode, { NetworkMode: "03", networkOption: "1" });
      assert.deepEqual((await fx.core.controls.readCellular())?.networkMode?.fiveGMode, { current: null, kept: "sa", options: ["sa", "nsa", "sa_nsa"] });
    } finally { await fx.cleanup(); }
  });

  it("sets a 5G mode while the model waits to be confirmed again, as after a pause or a visit to the router's page", async () => {
    const fx = router();
    try {
      await fx.core.monitor.identifyDevice();
      fx.core.scheduler.device.forget();
      await fx.core.controls.setNetworkMode("auto", { confirm: true, fiveGMode: "sa" });
      assert.equal(fx.mock.settings.netMode.networkOption, "1");
    } finally { await fx.cleanup(); }
  });

  it("refuses a 5G mode on another HiLink model before anything is written", async () => {
    const mock = createCpeFamily({ model: "H155-381", login: "sha256", tokenFlow: "token", writes: { cellular: {} }, endpoints: {
      [MODE]: "<response><NetworkMode>00</NetworkMode><NetworkBand>03</NetworkBand><LTEBand>05</LTEBand></response>",
      "/api/net/net-mode-list": "<response><AccessList><Access>00</Access><Access>03</Access></AccessList></response>",
    } });
    const fx = daemonOn("huawei", mock.fetchImpl, "http://192.168.8.1", mock.password);
    try {
      await fx.core.monitor.identifyDevice();
      const sent = mock.stats.requests.length;
      await assert.rejects(fx.core.controls.setNetworkMode("auto", { confirm: true, fiveGMode: "sa" }), /no 5G mode FengSui can set/);
      assert.equal(mock.stats.requests.length, sent, "refused before any login");
    } finally { await fx.cleanup(); }
  });

  it("checks a mode write that returned -1 after registration settles, without repeating the POST", async () => {
    const fx = router((path, method, _body, reply) => path === MODE && method === "POST"
      ? new Response("<error><code>-1</code></error>", { headers: reply.headers }) : reply);
    try {
      await fx.core.monitor.identifyDevice();
      await fx.core.controls.setNetworkMode("lte", { confirm: true });
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "match");
      assert.equal(fx.mock.stats.writes.filter(w => w.path === MODE).length, 1);
    } finally { await fx.cleanup(); }
  });

  it("waits for the H165 masks and 5G preference to settle even when the mode has already changed (#71)", async (t) => {
    const waits: number[] = [];
    t.mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => { waits.push(ms); });
    for (const [field, value, persistent, expected] of [
      ["networkOption", "0", false, "match"],
      ["LTEBand", "01", true, "mismatch"],
      ["NetworkBand", "", true, "unknown"],
    ] as const) {
      let written = false;
      let reads = 0;
      const fx = router((path, method, _body, reply) => {
        if (path === "/api/user/logout") written = false; // The settings refresh has its own session.
        if (path !== MODE) return reply;
        if (method === "POST") written = true;
        else if (written && (++reads === 1 || persistent)) {
          const fields = { NetworkMode: "08", NetworkBand: "03", LTEBand: "05", networkOption: "1", [field]: value };
          return new Response("<response>" + Object.entries(fields).map(([key, text]) => `<${key}>${text}</${key}>`).join("") + "</response>", { headers: reply.headers });
        }
        return reply;
      });
      try {
        await fx.core.monitor.identifyDevice();
        await fx.core.controls.setNetworkMode("nr_sa", { confirm: true });
        assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, expected, field);
        assert.equal(reads, 2);
        assert.equal(fx.mock.stats.writes.filter((w) => w.path === MODE).length, 1);
      } finally { await fx.cleanup(); }
    }
    assert.deepEqual(waits, [15_000, 15_000, 15_000]);
  });

  it("reports a refused write when the settled mode is unchanged, with the original code", async () => {
    const fx = router((path, method, _body, reply) => {
      if (path === MODE && method === "GET") return new Response("<response><NetworkMode>00</NetworkMode><NetworkBand>03</NetworkBand><LTEBand>05</LTEBand><networkOption>0</networkOption></response>", { headers: reply.headers });
      return path === MODE && method === "POST" ? new Response("<error><code>-1</code></error>", { headers: reply.headers }) : reply;
    });
    try {
      await fx.core.monitor.identifyDevice();
      await assert.rejects(fx.core.controls.setNetworkMode("lte", { confirm: true }), /-1/);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.code, "-1");
      assert.equal(fx.mock.stats.writes.filter(w => w.path === MODE).length, 1);
    } finally { await fx.cleanup(); }
  });

  it("completes a redial before logout if the session is cancelled after disconnect", async () => {
    const mock = createCpeFamily({ model: "H165-383", login: "sha256", tokenFlow: "token", writes: { modelWrite } });
    const steps: string[] = [];
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: mock.password, fetchImpl: async (target, init) => {
      const reply = await mock.fetchImpl(target, init);
      const path = new URL(String(target)).pathname;
      if (path === DIAL) {
        const action = getXmlTag(String(init?.body), "Action");
        steps.push("dial " + action);
        if (action === "0") client.abortActiveSession(new Error("stop during disconnect"));
      }
      if (path === "/api/user/logout") steps.push("logout");
      return reply;
    } });
    await assert.rejects(client.withSession(async s => { await s.postXmlPair(DIAL, { Action: 0 }, { Action: 1 }); }), /stop during disconnect/);
    assert.deepEqual(steps, ["dial 0", "dial 1", "logout"]);
  });

  it("disconnects and dials once in the same session, including when a disconnect answer is lost", async () => {
    for (const loseAnswer of [false, true]) {
      const fx = router((path, _method, body, reply) => {
        if (loseAnswer && path === DIAL && getXmlTag(body, "Action") === "0") throw new Error("reply lost");
        return reply;
      });
      try {
        await fx.core.monitor.identifyDevice();
        fx.calls.length = 0;
        const redial = fx.core.controls.reconnectCellular();
        if (loseAnswer) await assert.rejects(redial);
        else { await redial; assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "pending"); }
        assert.deepEqual(fx.calls.slice(0, 3), [DIAL + " 0", DIAL + " 1", "/api/user/logout "]);
      } finally { await fx.cleanup(); }
    }
  });
});
