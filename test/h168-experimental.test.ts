import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { ApiErrorEnvelope, ExperimentalWritesResponse } from "../src/api-contract.ts";
import { type FengSuiRuntimeStack, createFengSuiRuntime, startServeDaemon } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { DeviceAccess } from "../src/device-access.ts";
import { DEVICE_PROBE_PATHS, experimentalProbePaths } from "../src/device-profile.ts";
import { CELLULAR_WRITE_FEATURES, type ControlAction, DEVICE_FEATURES, type DeviceFeature, FEATURES, type FeatureRecord, STATUS_READ_FEATURES, WRITE_FEATURES, type WriteFeature } from "../src/features.ts";
import { verificationCovers } from "../src/firmware.ts";
import type { LanSection } from "../src/lan-settings.ts";
import { ROUTER_FAMILY_FACTS } from "../src/router-family.ts";
import { DeviceNotIdentifiedError } from "../src/scheduler.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { withoutRegistrations } from "./helpers/registrations.ts";
import { type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * What came after the H168-383 was verified is an experimental write there, by the same rule as on any
 * model: on by default where the router shows what it needs, its owner can turn it off, sent once and
 * read back. What its verification covers stays verified, and goes by no evidence. Synthetic router only.
 */

const MODEL = "H168-383";
const TOKEN = "h168_full_token_v1";
const DATA_KEY = "h168_experimental_key";
const DEVICE = "00:00:5E:00:53:03";
/** The later writes this router (a strict H168-383 with its LAN pages) shows everything for. */
const OPEN = ["firewallMacFilter", "deviceNickname", "dhcpReservation", "ipFilter", "domainFilter", "portForward", "sipAlg"] as const satisfies ReadonlyArray<WriteFeature>;
// All seven are filed as verified on it since (issue #999). The rule for a write nobody filed yet holds for
// whatever comes next, so it is tested here with those entries taken off the list; the last block puts them back
const fileAgain = withoutRegistrations(MODEL, OPEN);

async function waitFor(what: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function hostList(names: ReadonlyMap<string, string>): string {
  const row = (n: number, name: string, ip: string, rest: object) => ({ ID: `unit.${n}.`, MACAddress: `00:00:5E:00:53:0${n}`, HostName: name, ActualName: names.get(`unit.${n}.`) ?? name, IPAddress: ip, Active: true, ...rest });
  return JSON.stringify([
    row(1, "nas", "192.168.8.10", { InterfaceType: "Ethernet", EthernetSpeed: 1000, IsLocalDevice: true }),
    row(2, "laptop", "127.0.0.1", { InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 }),
    row(3, "phone", "192.168.8.30", { InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 }),
  ]);
}

function h168(opts: { ussd?: "0" | "1"; fault?: (p: string, method: string) => StrictFault | undefined } = {}) {
  let names: ReadonlyMap<string, string> = new Map();
  const cpe = createStrictCpe({
    lan: true,
    fault: (p, method) => {
      const problem = opts.fault?.(p, method);
      if (problem || method !== "GET") return problem;
      if (p === "/api/system/HostInfo") return { body: hostList(names) };
      if (p === "/api/global/module-switch") return { body: `<response><fw_macfilter_enabled>1</fw_macfilter_enabled><ussd_enabled>${opts.ussd ?? "0"}</ussd_enabled></response>` };
      return undefined;
    },
  });
  names = cpe.router.nicknames;
  return cpe;
}

/** One run of the daemon on this data directory (a second one is a restart). */
async function run(cpe: ReturnType<typeof h168>, dir: string, opts: { start?: boolean; offline?: (path: string) => boolean } = {}) {
  const env: Record<string, string> = {
    CPE_URL: "http://192.168.8.1",
    CPE_PASSWORD: cpe.password,
    API_TOKEN: TOKEN,
    DATA_ENCRYPTION_KEY: DATA_KEY,
    WEB_HOST: "127.0.0.1",
    WEB_PORT: "0",
    ALLOWED_HOSTS: "127.0.0.1",
    STATE_FILE: path.join(dir, "data", "state.json"),
    STATIC_DIR: path.join(dir, "no-static"),
    POLL_INTERVAL_MS: "600000",
    NEIGHBOR_SCAN_INTERVAL_MS: "600000",
    SMS_ENABLED: "false",
  };
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const fetchImpl: typeof fetch = async (input, init) => {
    if (opts.offline?.(new URL(input instanceof Request ? input.url : String(input)).pathname)) throw new TypeError("fetch failed");
    return await cpe.fetchImpl(input, init);
  };
  const stack: FengSuiRuntimeStack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl, log: () => undefined });
  const bound = opts.start === false ? await stack.httpServer.listen() : await startServeDaemon(stack);
  assert.ok(bound);
  const base = `http://${bound.host}:${bound.port}`;
  const send = (p: string, body: object, auth: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
    fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base, ...auth }, body: JSON.stringify(body) });
  const idle = () => waitFor(() => stack.scheduler.getStatus().queueDepth === 0 && !cpe.isSlotTaken(), "no session open");
  return {
    stack,
    send,
    idle,
    device: stack.scheduler.device,
    identified: async () => {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null && ["enabled", "verified"].includes(stack.scheduler.device.writeState("sipAlg")) && !!stack.monitor.getCachedAccessControl()?.firewallMacFilter, "identified, and the firewall list read after it");
      await idle();
    },
    /** The owner's switch, from a signed-in console. */
    turn: async (feature: WriteFeature, enabled: boolean) => {
      const login = await send("/api/auth/login", { password: TOKEN }, {});
      const cookie = `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
      const res = await send("/api/console/experimental", { feature, enabled }, { Cookie: cookie });
      assert.equal(res.status, 200, feature);
      return (await res.json()) as ExperimentalWritesResponse;
    },
    revision: async (section: LanSection): Promise<string> => {
      const view = await stack.monitor.readLanSettings(section);
      assert.ok(view && "revision" in view && typeof view.revision === "string", section);
      return view.revision;
    },
  };
}

type Run = Awaited<ReturnType<typeof run>>;

async function withH168(fn: (fx: Run, cpe: ReturnType<typeof h168>) => Promise<void>, opts: Parameters<typeof h168>[0] = {}): Promise<void> {
  const dir = tempDir("fengsui-h168-exp-");
  const cpe = h168(opts);
  const fx = await run(cpe, dir);
  try {
    await fx.identified();
    await fn(fx, cpe);
  } finally {
    await fx.stack.close();
    removeTempDir(dir);
  }
}

/** One write of each: where it is asked for, where it goes, and the request a client makes after reading. */
const WRITES: Readonly<Record<(typeof OPEN)[number], { action: ControlAction; route: string; endpoint: string; body: (fx: Run) => Promise<object> }>> = {
  firewallMacFilter: {
    action: "set_firewall_mac_filter", route: "firewall-device-access", endpoint: "/api/security/mac-filter",
    body: async () => ({ action: "block", macAddress: DEVICE }),
  },
  deviceNickname: {
    action: "set_device_nickname", route: "device-nickname", endpoint: "/api/lan/changedevicename",
    body: async (fx) => {
      const topology = await fx.stack.monitor.refreshTopology({ ignoreCooldown: true });
      const nickname = topology?.hosts.find((host) => host.macAddress.toUpperCase() === DEVICE)?.nickname;
      assert.ok(nickname && nickname.mode === undefined, "the name goes to the router, not only into FengSui");
      return { revision: nickname.revision, nickname: "Desk" };
    },
  },
  dhcpReservation: {
    action: "set_dhcp_reservation", route: "dhcp-reservation", endpoint: "/api/dhcp/static-addr-info",
    body: async () => ({ action: "reserve", macAddress: DEVICE, ipAddress: "192.168.8.30", name: "Desk" }),
  },
  ipFilter: {
    action: "set_ip_filter", route: "ip-filter", endpoint: "/api/security/lan-ip-filter",
    body: async (fx) => ({ mode: "deny", revision: await fx.revision("ipFilter"), rules: [{ enabled: true, protocol: "tcp", lan: "192.0.2.34", wanPorts: "443" }] }),
  },
  domainFilter: {
    action: "set_domain_filter", route: "domain-filter", endpoint: "/api/security/url-filter",
    body: async (fx) => ({ mode: "deny", revision: await fx.revision("domainFilter"), rules: [{ enabled: true, domain: "media.example.org", macAddresses: [DEVICE] }] }),
  },
  portForward: {
    action: "set_port_forwarding", route: "port-forwarding", endpoint: "/api/security/virtual-servers",
    body: async (fx) => ({
      revision: await fx.revision("portForward"),
      rules: [{ enabled: false, name: "Desk", protocol: "tcp", lan: "192.168.8.30", remote: "198.51.100.20", macAddress: DEVICE, wanPorts: "9443", lanPorts: "443" }],
    }),
  },
  sipAlg: {
    action: "set_sip_alg", route: "sip-alg", endpoint: "/api/security/sip",
    body: async (fx) => ({ revision: await fx.revision("sipAlg"), enabled: true, port: 6000 }),
  },
};

describe("H168-383: what was not verified on it is experimental, and on by default", () => {
  it("opens each later write the router shows everything for, and leaves the verified ones verified", async () => {
    await withH168(async ({ device }) => {
      assert.deepEqual(WRITE_FEATURES.filter((feature) => device.writeState(feature) === "enabled"), WRITE_FEATURES.filter((feature) => (OPEN as ReadonlyArray<string>).includes(feature)));
      for (const feature of OPEN) assert.deepEqual([device.writeAccess(feature), device.writesGeneric(WRITES[feature].action)], ["experimental", true], feature);
      // Its protocol verification covers all three security switches, named or not: nothing is told apart there
      for (const switches of [undefined, ["upnp"], ["dmz"], ["firewall"], ["upnp", "dmz", "firewall"]] as const) {
        assert.deepEqual([device.writeState("securitySwitches", switches), device.actionAccess("set_security_switches", switches)], ["verified", "allowed"], String(switches));
      }
      assert.deepEqual([device.writesGeneric("set_security_switches"), device.verifiedSwitches, "verifiedSwitches" in device.snapshot()], [false, null, false]);
      assert.deepEqual(
        WRITE_FEATURES.filter((feature) => device.writeState(feature) === "verified").toSorted(),
        ["accessControl", "antenna", "bandLock", "cellLock", "mobileData", "networkMode", "operatorSelect", "reboot", "reconnect", "roaming", "securitySwitches", "smsWrite", "trafficReset", "wifi"]
      );
      assert.deepEqual(WRITE_FEATURES.filter((feature) => device.writeState(feature) === "not_implemented").toSorted(), ["airplaneSwitch", "apn", "dataLimit", "neighborScan", "simPin", "simSlot"]);
      assert.equal(device.unverifiedModel, false, "it is still the verified model");
    });
  });

  for (const feature of OPEN) {
    const { action, route, endpoint, body } = WRITES[feature];
    it(`sends ${feature} once, reads it back and keeps the result; turned off, it opens no session`, async () => {
      await withH168(async (fx, cpe) => {
        const request = await body(fx);
        await fx.idle();
        const sessions = cpe.stats.challengeCalls;
        assert.equal((await fx.send(`/api/control/${route}`, request)).status, 400, "not without confirm");
        assert.equal(cpe.stats.challengeCalls, sessions);

        const res = await fx.send(`/api/control/${route}`, { ...request, confirm: true });
        assert.equal(res.status, 200, await res.clone().text());
        assert.match(await res.text(), /"verified":true/);
        assert.equal(cpe.count(endpoint, "POST"), 1);
        assert.equal(cpe.stats.writes.length, 1, "nothing else was written");
        assert.deepEqual(fx.stack.scheduler.genericWrites.map((w) => [w.action, w.model, w.outcome, w.readback]), [[action, MODEL, "applied", "match"]]);

        await fx.idle();
        const view = await fx.turn(feature, false);
        assert.equal(view.device.features[feature], "disabled");
        const before = cpe.stats.challengeCalls;
        const refused = await fx.send(`/api/control/${route}`, { ...request, confirm: true });
        assert.equal(refused.status, 409);
        assert.equal(((await refused.json()) as ApiErrorEnvelope).errorCode, "DEVICE_WRITE_DISABLED");
        assert.deepEqual([cpe.stats.challengeCalls, cpe.stats.writes.length], [before, 1], "no session, no request");
        assert.equal((await fx.turn(feature, true)).device.features[feature], "enabled");
      });
    });
  }

  it("sends one of two renames made from the same list, and saves neither in FengSui", async () => {
    await withH168(async (fx, cpe) => {
      const request = await WRITES.deviceNickname.body(fx) as { revision: string };
      const edits = await Promise.allSettled(["Office", "Drawer"].map((nickname) => fx.stack.controls.setDeviceNickname({ revision: request.revision, nickname }, true)));
      assert.deepEqual(edits.map((edit) => edit.status), ["fulfilled", "rejected"]);
      assert.equal(cpe.count(WRITES.deviceNickname.endpoint, "POST"), 1);
      assert.deepEqual([[...cpe.router.nicknames.values()], fx.stack.stateStore.getState().localNicknames], [["Office"], []]);
    });
  });

  it("does not write a name to a router that took the place of the one it was chosen for", async () => {
    let modem = "test-radio-A";
    await withH168(
      async (fx, cpe) => {
        const { monitor, scheduler, controls, stateStore } = fx.stack;
        assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
        const router = scheduler.nicknameScope;
        assert.ok(router);
        await stateStore.saveNicknames([{ router, mac: DEVICE, name: "Study" }]);
        const phone = async () => (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.find((host) => host.macAddress.toUpperCase() === DEVICE);
        const row = await phone();
        assert.equal(row?.nickname?.mode, "conflict");
        modem = "test-radio-B";
        await assert.rejects(controls.setDeviceNickname({ revision: row.nickname.revision, resolve: "local" }, true));
        assert.equal(cpe.stats.writes.length, 0);
        assert.equal((await phone())?.displayName, "phone", "the former router's name is not shown on this one");
        assert.deepEqual(stateStore.getState().localNicknames.map((entry) => [entry.router, entry.name]), [[router, "Study"]]);
      },
      { fault: (p) => (p === "/api/device/information" ? { body: `<response><DeviceName>${MODEL}</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${modem}</Imei></response>` } : undefined) }
    );
  });

  it("alerts once when the router reads back something else, and never sends the write again", async () => {
    await withH168(
      async (fx, cpe) => {
        const res = await fx.send("/api/control/sip-alg", { ...(await WRITES.sipAlg.body(fx)), confirm: true });
        assert.match(await res.text(), /"verified":false/);
        assert.equal(cpe.count(WRITES.sipAlg.endpoint, "POST"), 1);
        assert.equal(fx.stack.scheduler.genericWrites.at(-1)?.readback, "mismatch");
        assert.equal(fx.stack.scheduler.getRecentAlerts().filter((alert) => alert.code === "WRITE_READBACK_MISMATCH").length, 1);
      },
      // Taken, and not kept
      { fault: (p, method) => (p === WRITES.sipAlg.endpoint && method === "POST" ? { body: "<response>OK</response>" } : undefined) }
    );
  });

  it("keeps a write the router shows nothing for closed, before any session: USSD goes by its switch", async () => {
    await withH168(async (fx, cpe) => {
      assert.equal(fx.device.writeState("ussd"), "unsupported");
      const sessions = cpe.stats.challengeCalls;
      const refused = await fx.send("/api/control/ussd", { code: "*100#", confirm: true });
      assert.equal(refused.status, 409);
      assert.equal(((await refused.json()) as ApiErrorEnvelope).errorCode, "DEVICE_UNVERIFIED_READ_ONLY");
      assert.equal(cpe.stats.challengeCalls, sessions);
    });
    await withH168(async (fx) => assert.deepEqual([fx.device.writeState("ussd"), fx.device.writeAccess("ussd")], ["enabled", "experimental"]), { ussd: "1" });
  });

  it("checks a list the owner reviewed before a verified firewall switch puts it in force", async () => {
    await withH168(async (fx, cpe) => {
      const expectedRevision = fx.stack.monitor.getCachedAccessControl()?.firewallMacFilter?.revision;
      assert.ok(expectedRevision);
      const activate = () => fx.send("/api/control/security", { firewall: { mainSwitch: true, urlFilterSwitch: true }, expectedRevision, confirm: true });
      cpe.router.lan.domains.mode = 1; // An empty allow list would cut everybody off
      assert.equal((await activate()).status, 400);
      assert.equal(cpe.stats.writes.length, 0);
      cpe.router.lan.domains.mode = 0;
      assert.equal((await activate()).status, 200);
      assert.equal(cpe.router.firewall.urlFilter, 1);
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 1);
    });
  });

  it("offers a domain list hidden behind its switch, says it is hidden, and turns the switch on unseen (2026-12-22)", async () => {
    const dir = tempDir("fengsui-h168-hidden-");
    const cpe = h168();
    cpe.router.lan.hidesDormant = ["domains"];
    const fx = await run(cpe, dir);
    try {
      await fx.identified();
      assert.deepEqual([fx.device.writeState("domainFilter"), fx.device.lanSections.includes("domainFilter")], ["enabled", true], "identified with the switch off");
      const read = async () => {
        const res = await fx.send("/api/lan-settings/refresh", { section: "domainFilter" });
        assert.equal(res.status, 200, await res.clone().text());
        return ((await res.json()) as { settings: { hidden?: boolean; active: boolean; deny: unknown[]; revision: string } }).settings;
      };
      const hidden = await read();
      assert.deepEqual([hidden.hidden, hidden.active], [true, false]);
      const rules = [{ enabled: false, domain: "media.example.org", macAddresses: [DEVICE] }];
      assert.equal((await fx.send("/api/control/domain-filter", { mode: "deny", revision: hidden.revision, rules, confirm: true })).status, 400);
      assert.equal(cpe.stats.writes.length, 0);

      const expectedRevision = fx.stack.monitor.getCachedAccessControl()?.firewallMacFilter?.revision;
      assert.ok(expectedRevision);
      const on = await fx.send("/api/control/security", { firewall: { urlFilterSwitch: true }, expectedRevision, confirm: true });
      assert.equal(on.status, 200, await on.clone().text());
      assert.equal(cpe.router.firewall.urlFilter, 1);
      const shown = await read();
      assert.deepEqual([shown.hidden, shown.active, shown.deny], [undefined, true, []]);
      const save = async (revision: string, list: unknown[]) => {
        const res = await fx.send("/api/control/domain-filter", { mode: "deny", revision, rules: list, confirm: true });
        const text = await res.text();
        assert.match(text, /"verified":true/);
        return (JSON.parse(text) as { settings: { revision: string } }).settings.revision;
      };
      await save(await save(shown.revision, rules), []);
      assert.equal(cpe.router.lan.domains.deny, "");
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("turns the firewall on over a hidden domain list whose switch is already on, with one write", async () => {
    await withH168(async (fx, cpe) => {
      cpe.router.lan.hidesDormant = ["domains"];
      Object.assign(cpe.router.firewall, { main: 0, ipFilter: 0, macFilter: 0, urlFilter: 1 });
      const res = await security(fx, { firewall: { mainSwitch: true } });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual([cpe.router.firewall.main, cpe.stats.writes.map((w) => w.path)], [1, ["/api/security/firewall-switch"]]);
    });
  });

  /** `POST /api/control/security` with the revision of the MAC list as it is now, or one sent earlier. */
  const security = async (fx: Run, change: object, reviewed?: string | null) => {
    const revision = reviewed === undefined ? (await fx.stack.monitor.refreshAccessControl({ ignoreCooldown: true }))?.firewallMacFilter?.revision : reviewed;
    assert.ok(revision !== undefined);
    return await fx.send("/api/control/security", { ...change, ...(revision === null ? {} : { expectedRevision: revision }), confirm: true });
  };

  it("turns the firewall on with every filter switch already on, once each list passed its check", async () => {
    await withH168(async (fx, cpe) => {
      Object.assign(cpe.router.firewall, { main: 0, ipFilter: 1, macFilter: 1, urlFilter: 1 });
      const on = { firewall: { mainSwitch: true } };
      const res = await security(fx, on);
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual([cpe.router.firewall.main, cpe.stats.writes.map((w) => w.path)], [1, ["/api/security/firewall-switch"]]);

      // A list its owner closed is not checked, so it is not put in force from a reviewed list; the plain request still works
      await fx.turn("ipFilter", false);
      cpe.router.firewall.main = 0;
      const refused = await security(fx, on);
      assert.deepEqual([refused.status, ((await refused.json()) as ApiErrorEnvelope).errorCode], [400, "VALIDATION_ERROR"]);
      assert.equal(cpe.stats.writes.length, 1);
      assert.equal((await security(fx, on, null)).status, 200);
      assert.equal(cpe.stats.writes.length, 2);
    });
  });

  it("looks at the MAC list only for a change that turns one of its switches on", async () => {
    await withH168(async (fx, cpe) => {
      await fx.turn("firewallMacFilter", false);
      const first = (await fx.stack.monitor.refreshAccessControl({ ignoreCooldown: true }))?.firewallMacFilter?.revision;
      assert.ok(first);
      await fx.idle();
      const from = cpe.stats.requests.length;
      const off = await fx.send("/api/control/security", { upnpEnabled: false, firewall: { mainSwitch: false }, expectedRevision: first, confirm: true });
      assert.equal(off.status, 200, await off.clone().text());
      // The write's own session does not look at the list. The settings read after it sees the firewall changed, and reads the list again for the cache
      const asked = cpe.stats.requests.slice(from).map((r) => `${r.method} ${r.path}`);
      const sent = asked.indexOf("POST /api/security/firewall-switch");
      assert.ok(sent > 0);
      assert.ok(!asked.slice(0, sent).includes("GET /api/security/mac-filter"));
      await fx.idle();
      const lists = cpe.count("/api/security/mac-filter", "GET");
      assert.equal((await security(fx, { upnpEnabled: true }, first)).status, 200);
      assert.equal(cpe.count("/api/security/mac-filter", "GET"), lists, "UPnP alone: nobody reads it");

      // Dormant either way while the firewall is off: compared with the reviewed list, and that takes no write of it
      assert.equal((await security(fx, { firewall: { macFilterSwitch: true } }, first)).status, 400, "reviewed with the firewall on");
      assert.equal((await security(fx, { firewall: { macFilterSwitch: true } })).status, 200);
      const writes = cpe.stats.writes.length;
      assert.equal((await security(fx, { firewall: { mainSwitch: true } })).status, 400, "this would put the list in force");
      assert.deepEqual([cpe.stats.writes.length, cpe.router.firewall.main], [writes, 0]);
    });
  });

  it("sends a reviewed change with no firewall switch in it as the verified requests, without reading the firewall", async () => {
    await withH168(async (fx, cpe) => {
      const revision = (await fx.stack.monitor.refreshAccessControl({ ignoreCooldown: true }))?.firewallMacFilter?.revision;
      assert.ok(revision);
      await fx.idle();
      const from = cpe.stats.requests.length;
      const res = await fx.send("/api/control/security", { upnpEnabled: false, expectedRevision: revision, confirm: true });
      assert.equal(res.status, 200, await res.clone().text());
      // UPnP puts no list in force: nothing is read for it before its own write
      const asked = cpe.stats.requests.slice(from).map((r) => `${r.method} ${r.path}`);
      const sent = asked.indexOf("POST /api/security/upnp");
      assert.ok(sent > 0, asked.join(", "));
      assert.deepEqual(asked.slice(0, sent).filter((line) => /firewall-switch|mac-filter/.test(line)), []);
    });
  });

  it("asks the gate once more before a reviewed switch is sent: a list turned off during the check stops it", async () => {
    let interrupt: (() => void) | null = null;
    await withH168(
      async (fx, cpe) => {
        const revision = fx.stack.monitor.getCachedAccessControl()?.firewallMacFilter?.revision;
        assert.ok(revision);
        interrupt = () => {
          interrupt = null;
          fx.device.setDisabledWrites([{ model: MODEL, feature: "domainFilter" }]);
        };
        const res = await security(fx, { upnpEnabled: false, firewall: { urlFilterSwitch: true } }, revision);
        assert.equal(interrupt, null);
        assert.deepEqual([res.status, ((await res.json()) as ApiErrorEnvelope).errorCode], [409, "DEVICE_WRITE_DISABLED"]);
        assert.equal(cpe.stats.writes.length, 0);
      },
      {
        fault: (p, method) => {
          if (p === "/api/security/url-filter" && method === "GET") interrupt?.();
          return undefined;
        },
      }
    );
  });
});

describe("H168-383: the order of the rule", () => {
  it("takes what is verified first: no missing evidence and no list of turned-off writes closes it", () => {
    const device = new DeviceAccess();
    device.see(MODEL, "4.4.0.1");
    device.noteEvidence(MODEL, Object.fromEntries(WRITE_FEATURES.map((feature) => [feature, false])), null);
    const verified = { bandLock: "lock_band", networkMode: "set_network_mode", securitySwitches: "set_security_switches", smsWrite: "sms_send" } as const;
    device.setDisabledWrites(Object.keys(verified).map((feature) => ({ model: MODEL, feature })));
    for (const [feature, action] of Object.entries(verified)) {
      assert.deepEqual([device.writeState(feature as WriteFeature), device.actionAccess(action), device.writesGeneric(action)], ["verified", "allowed", false], feature);
    }
    assert.deepEqual([device.writeState("sipAlg"), device.writesGeneric("set_sip_alg")], ["unsupported", true]);
  });

  it("turns a write nobody has heard of on by default as soon as the brand implements it", () => {
    const name = "futureWrite" as WriteFeature;
    const registry = FEATURES as unknown as Record<string, FeatureRecord>;
    const writes = ROUTER_FAMILY_FACTS.huawei.writes as WriteFeature[];
    const device = new DeviceAccess();
    device.see(MODEL, "4.4.0.1");
    registry[name] = { access: "write", column: "lan", actions: ["set_future"] };
    try {
      assert.equal(verificationCovers("huawei", MODEL, name), false, "nothing marks it as new, and still nobody verified it");
      assert.equal(device.writeState(name), "not_implemented", "the brand does not have it yet");
      writes.push(name);
      assert.deepEqual([device.writeState(name), device.writeAccess(name)], ["enabled", "experimental"]);
      device.setDisabledWrites([{ model: MODEL, feature: name }]);
      assert.deepEqual([device.writeState(name), device.writeAccess(name)], ["disabled", "disabled"]);
    } finally {
      const at = writes.indexOf(name);
      if (at >= 0) writes.splice(at, 1);
      delete registry[name];
    }
  });

  it("covers by its verification only what FengSui had then", () => {
    const covered = DEVICE_FEATURES.filter((feature) => verificationCovers("huawei", MODEL, feature, []));
    assert.deepEqual(
      covered,
      ["telemetry", "neighbors", "topology", "smsRead", "smsWrite", "bandLock", "cellLock", "reboot", "reconnect", "mobileData", "securitySwitches", "wifi", "antenna", "accessControl"]
    );
    // The closed list says what the marks in the registry said before it: these came later, and so did every status read and cellular setting
    const later: ReadonlyArray<DeviceFeature> = ["firewallMacFilter", "deviceNickname", "dhcpReservation", "ipFilter", "domainFilter", "portForward", "upnpMappings", "sipAlg", "routerLog"];
    for (const feature of [...later, ...STATUS_READ_FEATURES, ...CELLULAR_WRITE_FEATURES]) assert.ok(!covered.includes(feature), feature);
    assert.deepEqual(DEVICE_FEATURES.filter((feature) => verificationCovers("huawei", "B535-232", feature, [])), [], "of the verified model only");
  });
});

describe("H168-383: restarts and upgrades", () => {
  it("keeps a write its owner turned off that way after a restart, before and after it identified the router", async () => {
    const dir = tempDir("fengsui-h168-exp-");
    const cpe = h168();
    let fx = await run(cpe, dir);
    try {
      await fx.identified();
      const request = { ...(await WRITES.sipAlg.body(fx)), confirm: true };
      await fx.turn("sipAlg", false);
      await fx.stack.close();

      fx = await run(cpe, dir, { start: false });
      assert.equal(fx.device.writeState("sipAlg"), "disabled", "from the stored identification");
      assert.ok(await fx.stack.monitor.identifyDevice());
      assert.equal(fx.device.writeState("sipAlg"), "disabled");
      assert.equal(fx.device.writeState("ipFilter"), "enabled", "only that one");
      const sessions = cpe.stats.challengeCalls;
      const refused = await fx.send("/api/control/sip-alg", request);
      assert.equal(((await refused.json()) as ApiErrorEnvelope).errorCode, "DEVICE_WRITE_DISABLED");
      assert.deepEqual([refused.status, cpe.stats.challengeCalls, cpe.stats.writes.length], [409, sessions, 0]);
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("opens domain filtering from the identification an earlier build stored with that filter off", async () => {
    const dir = tempDir("fengsui-h168-exp-");
    const cpe = h168();
    cpe.router.lan.hidesDormant = ["domains"];
    let fx = await run(cpe, dir);
    try {
      await fx.identified();
      await fx.stack.monitor.identifyDevice();
      await fx.stack.close();
      // What was asked has not changed since f7cea5a4, only what it is taken to say
      const asked = cpe.stats.requests.length;
      const listReads = cpe.count("/api/security/url-filter");
      fx = await run(cpe, dir, { start: false });
      assert.equal(fx.stack.monitor.getDeviceProbe()?.endpoints.find((e) => e.path === "/api/security/url-filter")?.state, "unsupported");
      assert.equal(fx.device.writeState("domainFilter"), "enabled");
      assert.equal(cpe.stats.requests.length, asked, "from what is stored");
      // The list itself is offered once this run has seen the router, still without identifying it anew
      assert.ok(await fx.stack.monitor.refreshTelemetry({ ignoreCooldown: true }));
      assert.equal(fx.device.lanSections.includes("domainFilter"), true);
      assert.equal(cpe.count("/api/security/url-filter"), listReads);
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  /** A data directory as a version before v1.12.0 left it: its identification asked only the fixed list. */
  async function upgraded(cpe: ReturnType<typeof h168>, localName?: string): Promise<string> {
    const dir = tempDir("fengsui-h168-exp-");
    const before = await run(cpe, dir);
    await before.identified();
    const router = before.stack.scheduler.nicknameScope;
    assert.ok(router);
    await before.stack.close();
    const store = new EncryptedStateStore({ filePath: path.join(dir, "data", "state.json"), encryptionKey: DATA_KEY });
    const probe = store.load().deviceProbe;
    assert.ok(probe);
    const fixed: ReadonlyArray<string> = DEVICE_PROBE_PATHS;
    store.update({ deviceProbe: { ...probe, endpoints: probe.endpoints.filter((e) => fixed.includes(e.path)), observations: probe.observations.filter((o) => fixed.includes(o.path)) } });
    // Names could only be saved in FengSui on this model then
    if (localName) await store.saveNicknames([{ router, mac: DEVICE, name: localName }]);
    await store.flushAsync();
    return dir;
  }

  it("keeps a name saved only in FengSui across the upgrade: shown, never written by itself, sent once its owner picks it", async () => {
    const cpe = h168();
    const dir = await upgraded(cpe, "Study");
    let fx = await run(cpe, dir, { start: false });
    const phone = async () => {
      const topology = await fx.stack.monitor.refreshTopology({ ignoreCooldown: true });
      const row = topology?.hosts.find((host) => host.macAddress.toUpperCase() === DEVICE);
      assert.ok(row);
      return row;
    };
    const saved = () => fx.stack.stateStore.getState().localNicknames.map((entry) => entry.name);
    try {
      // Before the router is identified anew, and after
      assert.ok(await fx.stack.monitor.refreshTelemetry({ ignoreCooldown: true }));
      assert.equal(fx.device.writeState("deviceNickname"), "unknown");
      assert.equal((await phone()).displayName, "Study");
      assert.ok(await fx.stack.monitor.identifyDevice());
      assert.equal(fx.device.writeState("deviceNickname"), "enabled");
      for (let reads = 0; reads < 2; reads++) {
        const row = await phone();
        assert.deepEqual([row.displayName, row.routerDisplayName, row.nickname?.mode, row.nickname?.routerName], ["Study", "phone", "conflict", "phone"]);
      }
      assert.deepEqual([saved(), cpe.stats.writes.length], [["Study"], 0]);
      await fx.stack.close();

      // The daemon's own start and sweeps send nothing either
      fx = await run(cpe, dir);
      await fx.identified();
      const row = await phone();
      assert.ok(row.nickname);
      assert.deepEqual([row.displayName, saved(), cpe.stats.writes.length], ["Study", ["Study"], 0]);
      const chosen = await fx.send("/api/control/device-nickname", { revision: row.nickname.revision, resolve: "local", confirm: true });
      assert.equal(chosen.status, 200, await chosen.clone().text());
      assert.deepEqual([cpe.count(WRITES.deviceNickname.endpoint, "POST"), [...cpe.router.nicknames.values()], saved()], [1, ["Study"], []]);
      const after = await phone();
      assert.deepEqual([after.displayName, after.nickname?.mode], ["Study", undefined], "the router has it now: the next rename goes there");
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("does not call a write unsupported on an identification that never asked: unknown, then open once it has", async () => {
    const cpe = h168();
    const dir = await upgraded(cpe);
    const fx = await run(cpe, dir, { start: false });
    try {
      assert.deepEqual([fx.device.writeState("sipAlg"), fx.device.writeReason("sipAlg"), fx.device.writeState("bandLock")], ["unknown", "unknown", "verified"]);
      // A write asked for before that is not sent on a guess
      await assert.rejects(
        fx.stack.controls.setSecurityRules({ section: "sipAlg", enabled: true, port: 6000, revision: "a".repeat(64) }, { requesterIp: null, confirm: true }),
        DeviceNotIdentifiedError
      );
      assert.equal(cpe.stats.writes.length, 0);

      const asked = cpe.count("/api/security/sip");
      await fx.stack.start();
      await fx.identified();
      for (const feature of OPEN) assert.equal(fx.device.writeState(feature), "enabled", feature);
      assert.ok(cpe.count("/api/security/sip") > asked, "from the router's own answer");
      const paths = new Set(fx.stack.monitor.getDeviceProbe()?.endpoints.map((e) => e.path));
      for (const p of experimentalProbePaths(MODEL)) assert.ok(paths.has(p), p);
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("keeps a write open when an identification got no answer to its question, across a restart too, and closes it once the router says no", async () => {
    const SIP = "/api/security/sip";
    const dir = tempDir("fengsui-h168-exp-");
    const lost = new Set<string>();
    let sip: StrictFault | undefined;
    const cpe = h168({ fault: (p, method) => (p === SIP && method === "GET" ? sip : undefined) });
    let asked = 0;
    const offline = (p: string): boolean => {
      if (p === SIP) asked += 1;
      return lost.has(p);
    };
    let fx = await run(cpe, dir, { offline });
    const state = () => [fx.device.writeState("sipAlg"), fx.device.writeReason("sipAlg"), fx.device.lanSections.includes("sipAlg")];
    const again = async () => {
      const before = asked;
      assert.ok(await fx.stack.monitor.identifyDevice());
      assert.equal(asked, before + 1, "an identification of its own, not one still being saved");
      return state();
    };
    const kept = () => fx.stack.monitor.getDeviceProbe()?.endpoints.filter((e) => e.kept).map((e) => e.path);
    try {
      await fx.identified();
      // The start's identification opens the writes before it is saved, and a request for one meanwhile joins it: let it end first
      await fx.stack.monitor.identifyDevice();
      lost.add(SIP).add("/config/global/config.xml");
      assert.deepEqual(await again(), ["enabled", "open", true]);
      assert.deepEqual(kept()?.toSorted(), [SIP, "/config/global/config.xml"], "on record as an earlier answer");
      await fx.stack.close();

      fx = await run(cpe, dir, { start: false, offline });
      assert.equal(fx.device.writeState("sipAlg"), "enabled", "from what is stored");
      assert.deepEqual(await again(), ["enabled", "open", true]);
      lost.clear();
      assert.deepEqual(await again(), ["enabled", "open", true]);
      assert.deepEqual(kept(), [], "answered again");

      // The router's own answers count as they are now
      for (const [answer, reason] of [[{ cpeError: "100002" }, "unsupported"], [{ cpeError: "100003" }, "insufficient"], [{ body: "<response><Other>1</Other></response>" }, "insufficient"]] as const) {
        sip = answer;
        assert.deepEqual(await again(), ["unsupported", reason, false], reason);
        sip = undefined;
        assert.deepEqual(await again(), ["enabled", "open", true]);
      }
      sip = { cpeError: "100002" };
      await again();
      lost.add(SIP);
      assert.deepEqual(await again(), ["unsupported", "insufficient", false], "no earlier yes left to keep");
      assert.equal(cpe.stats.writes.length, 0);
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("leaves renaming open while the device list is empty, and settles it from the list it reads anyway", async () => {
    const LIST = "/api/system/HostInfo";
    const dir = tempDir("fengsui-h168-exp-");
    let list: string | undefined = "[]";
    const cpe = h168({ fault: (p, method) => (p === LIST && method === "GET" && list !== undefined ? { body: list } : undefined) });
    let fx = await run(cpe, dir, { start: false });
    const told = () => [fx.device.writeState("deviceNickname"), fx.device.writeReason("deviceNickname")];
    /** What one read of the connected devices asks the router. */
    const read = async () => {
      const from = cpe.stats.requests.length;
      const topology = await fx.stack.monitor.refreshTopology({ ignoreCooldown: true });
      await fx.idle();
      return { topology, asked: cpe.stats.requests.slice(from).map((r) => `${r.method} ${r.path}`) };
    };
    const rename = { revision: "a".repeat(64), nickname: "Desk", confirm: true };
    try {
      assert.ok(await fx.stack.monitor.refreshTelemetry({ ignoreCooldown: true }));
      assert.ok(await fx.stack.monitor.identifyDevice());
      assert.deepEqual(told(), ["unknown", "unknown"], "an empty list is no answer to whether it can be renamed");
      assert.equal(fx.device.writeState("dhcpReservation"), "enabled", "the list itself answered");
      const refused = await fx.send("/api/control/device-nickname", rename);
      assert.deepEqual([refused.status, ((await refused.json()) as ApiErrorEnvelope).errorCode], [409, "DEVICE_NOT_IDENTIFIED"]);
      const empty = await read();
      assert.deepEqual(told(), ["unknown", "unknown"]);

      list = undefined;
      const filled = await read();
      assert.deepEqual(told(), ["enabled", "open"]);
      assert.deepEqual(filled.asked, empty.asked, "the same requests");
      assert.deepEqual((await read()).asked, empty.asked);
      const row = filled.topology?.hosts.find((host) => host.macAddress.toUpperCase() === DEVICE);
      assert.ok(row?.nickname && row.nickname.mode === undefined, "offered from that same read");
      await fx.stack.close();

      // On record after a restart; neither an empty list nor one without IDs, read in passing, takes it back
      fx = await run(cpe, dir, { start: false });
      assert.deepEqual(told(), ["enabled", "open"]);
      assert.ok(await fx.stack.monitor.refreshTelemetry({ ignoreCooldown: true }));
      const unnamed = JSON.stringify([{ MACAddress: DEVICE, HostName: "phone", IPAddress: "192.168.8.30", Active: true, InterfaceType: "Wireless" }]);
      for (list of ["[]", unnamed]) {
        await read();
        assert.deepEqual(told(), ["enabled", "open"]);
      }
      list = "[]";
      assert.ok(await fx.stack.monitor.identifyDevice());
      assert.deepEqual(told(), ["enabled", "open"], "identified again right after a power cut");
      assert.equal(fx.stack.monitor.getDeviceProbe()?.endpoints.find((e) => e.path === LIST)?.kept, true);

      // Records, and none with an ID to name: the router's own no, and only an identification says it
      list = unnamed;
      assert.ok(await fx.stack.monitor.identifyDevice());
      assert.deepEqual(told(), ["unsupported", "unsupported"]);
      assert.equal(cpe.stats.writes.length, 0);
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("catches up after the first read that gets in when the router was unreachable at the start", async () => {
    const cpe = h168();
    const dir = await upgraded(cpe);
    let offline = true;
    const fx = await run(cpe, dir, { offline: () => offline });
    try {
      await fx.idle();
      assert.equal(fx.device.writeState("sipAlg"), "unknown", "nothing was learnt, and nothing is claimed");
      offline = false;
      assert.ok(await fx.stack.monitor.refreshTelemetry({ ignoreCooldown: true }));
      await waitFor(() => fx.device.writeState("sipAlg") === "enabled", "identified after the first read");
      for (const feature of OPEN) assert.equal(fx.device.writeState(feature), "enabled", feature);
      await fx.idle();
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });
});

describe("H168-383: the later writes once filed as verified (#999)", () => {
  /** The requests one write sends, from its login to its logout. */
  const session = async (feature: (typeof OPEN)[number]) => {
    let sent: string[] = [];
    let state: string | null = null;
    let record: unknown = null;
    await withH168(async (fx, cpe) => {
      const { action, route, endpoint, body } = WRITES[feature];
      const request = await body(fx);
      await fx.idle();
      const start = cpe.stats.requests.length;
      const writes = cpe.stats.writes.length;
      const res = await fx.send(`/api/control/${route}`, { ...request, confirm: true });
      assert.equal(res.status, 200, await res.clone().text());
      assert.match(await res.text(), /"verified":true/);
      await fx.idle();
      const all = cpe.stats.requests.slice(start).map((r) => `${r.method} ${r.path}`);
      // The write's own session: a poll may have had one just before or after it
      const post = all.indexOf(`POST ${endpoint}`);
      sent = all.slice(all.lastIndexOf("GET /api/user/state-login", post), all.indexOf("POST /api/user/logout", post) + 1);
      assert.equal(cpe.stats.writes.length - writes, 1, "sent once");
      state = fx.device.writeState(feature);
      record = fx.stack.scheduler.genericWrites.map((w) => [w.action, w.model, w.outcome, w.readback]);
      assert.deepEqual(record, [[action, MODEL, "applied", "match"]], "its read-back is kept, as for the cellular settings");
    });
    return { sent, state };
  };

  for (const feature of OPEN) {
    it(`sends ${feature} with the requests it was checked with, the router's identity first`, async () => {
      const before = await session(feature);
      assert.equal(before.state, "enabled");
      fileAgain();
      try {
        const after = await session(feature);
        assert.equal(after.state, "verified");
        assert.deepEqual(after.sent, before.sent);
        const post = after.sent.indexOf(`POST ${WRITES[feature].endpoint}`);
        assert.ok(post > 0 && after.sent.slice(0, post).includes("GET /api/device/information"), "the same router is confirmed before the write");
      } finally {
        withoutRegistrations(MODEL, OPEN);
      }
    });
  }

  it("is verified without evidence, keeps the shared implementation and has no switch", async () => {
    fileAgain();
    try {
      const device = new DeviceAccess();
      device.see(MODEL, "4.4.0.1");
      device.setDisabledWrites(OPEN.map((feature) => ({ model: MODEL, feature })));
      for (const feature of OPEN) assert.deepEqual([device.writeState(feature), device.actionAccess(WRITES[feature].action), device.writesGeneric(WRITES[feature].action), device.switchable(feature)], ["verified", "allowed", true, false], feature);
      assert.equal(device.hasExperimentalWrites, false, "nothing on it is experimental any more");
    } finally {
      withoutRegistrations(MODEL, OPEN);
    }
  });
});
