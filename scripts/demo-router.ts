import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type FengSuiRuntimeStack, createFengSuiRuntime, startServeDaemon } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { type TokenPermission, permissionsForScope } from "../src/console-policy.ts";
import { FIBERHOME_PASSWORD, FIBERHOME_URL, fiberhomeRouter } from "../test/helpers/fiberhome-router.ts";
import { createCpeFamily } from "../test/helpers/cpe-family.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";
import { Nros2 } from "../test/helpers/nradio-nros2.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "../test/helpers/nradio-router.ts";
import { OPENWRT_PASSWORD, openwrtRouter } from "../test/helpers/openwrt-router.ts";
import { PINSU_PASSWORD, PINSU_URL, pinsuRouter } from "../test/helpers/pinsu-router.ts";
import { TOZED_PASSWORD, TOZED_URL, tozedRouter } from "../test/helpers/tozed-router.ts";
import { decoRouter } from "../test/helpers/tplink-deco-router.ts";
import { TPLINK_PASSWORD, TPLINK_URL, tplinkRouter } from "../test/helpers/tplink-router.ts";
import { ZTE_PASSWORD, zteRouter } from "../test/helpers/zte-goform-router.ts";
import { ZWRT_PASSWORD, zwrtRouter } from "../test/helpers/zte-zwrt-router.ts";
import type { RouterFamily } from "../src/router-family.ts";
import { ConsoleSettings } from "../src/console-settings.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { behindOwnCertificate } from "../test/helpers/https-router.ts";
import { DEMO_BOT_TOKEN, DEMO_CPE_PASSWORD, DLINK_DEMO_URL, type DemoRouter, ZTE_DEMO_URL, createDemoRouter, createDlinkDemoRouter, createUnverifiedDemoRouter, createZteDemoRouter, offlineTelegram } from "../web/src/demo/worlds.ts";

/**
 * The real daemon in front of one of the demo's routers (web/src/demo/worlds.ts), in this process:
 * `npm run demo`, the screenshots and the browser tests start it. The live demo assembles the same
 * services in its page instead (web/src/demo/runtime.ts). No request ever leaves the process, the
 * project's .env is never read, and every identifier is an RFC / reserved placeholder (AGENTS.md 铁律二).
 */

/** A router the browser tests use only: no household, the driver's mock as it is. */
function bareRouter(fetchImpl: typeof fetch): DemoRouter {
  return {
    cpe: null,
    human: { loginSameIp: () => undefined, logout: () => undefined },
    fetchImpl,
    base: { lteRsrpDbm: -90, lteRsrqDb: -9, lteSinrDb: 10, lteRssiDbm: -65, nr: null, temperatureCelsius: null },
    advance: () => undefined,
    pushOtp: () => undefined,
    setLatencyScale: () => undefined,
  };
}

/** A world of another brand: its router, and the connection the console would have saved for it. */
interface BrandWorld {
  router: DemoRouter;
  connection: { url: string; username: string; password: string; family: RouterFamily };
  /** A router that also answers over HTTPS with a certificate of its own: how the daemon trusts and looks at it. */
  certificate?: Pick<ReturnType<typeof behindOwnCertificate>, "trust" | "peekCertificate">;
}

/** The fingerprint of the certificate the `https` scenario's router presents. */
export const DEMO_CERT_FINGERPRINT = "C4".repeat(32);

/**
 * The worlds of other brands. `zte` and `dlink` are the live demo's (`?router=zte`, `?router=dlink`:
 * the second a brand whose interface has no band or cell lock); `nradio` (its antenna and
 * module bridge) and `openwrt` (a DHCP lease list, which does not say how a device is linked) are for
 * the browser tests of what only those brands show.
 */
/** What the operator answers a USSD code with on the bare worlds that take one (made up, AGENTS.md 铁律二). */
const USSD_ANSWER = "Your balance is 10.00";

/**
 * The routers of every other brand and form, as the driver's mock router has it: for the browser
 * tests and the walk of every route and tool (test/brand-walk.test.ts), not for the demo's households.
 */
const BARE_WORLDS = {
  "zte-reqproc": () => ({ fetchImpl: zteRouter({ reqproc: true, sim: true, ussd: { text: USSD_ANSWER } }).mock.fetchImpl, connection: { url: "http://192.168.0.1", username: "admin", password: ZTE_PASSWORD, family: "zte-goform" } }),
  "zte-zwrt": () => ({ fetchImpl: zwrtRouter().mock.fetchImpl, connection: { url: "http://192.168.0.1", username: "", password: ZWRT_PASSWORD, family: "zte-zwrt" } }),
  pinsu: () => ({ fetchImpl: pinsuRouter().mock.fetchImpl, connection: { url: PINSU_URL, username: "admin", password: PINSU_PASSWORD, family: "pinsu" } }),
  tozed: () => ({ fetchImpl: tozedRouter().mock.fetchImpl, connection: { url: TOZED_URL, username: "admin", password: TOZED_PASSWORD, family: "tozed" } }),
  fiberhome: () => ({ fetchImpl: fiberhomeRouter().mock.fetchImpl, connection: { url: FIBERHOME_URL, username: "admin", password: FIBERHOME_PASSWORD, family: "fiberhome" } }),
  "nradio-nros2": () => {
    const web = new Nros2();
    web.simForm = "mode";
    web.apns = [];
    web.sms = [{ index: 0, contact: "DemoBank", at: 1_794_000_000, text: "Your code is 482913", fresh: true }];
    return { fetchImpl: nradioRouter({ pages: new NradioPages(), nros2: web }).mock.fetchImpl, connection: { url: NRADIO_URL, username: "root", password: NRADIO_PASSWORD, family: "nradio" } };
  },
  "tplink-mr": () => ({ fetchImpl: tplinkRouter({ ussdAnswer: USSD_ANSWER }).mock.fetchImpl, connection: { url: TPLINK_URL, username: "", password: TPLINK_PASSWORD, family: "tplink" } }),
  "tplink-ex": () => ({ fetchImpl: tplinkRouter({ form: "ex", ussdAnswer: USSD_ANSWER }).mock.fetchImpl, connection: { url: TPLINK_URL, username: "", password: TPLINK_PASSWORD, family: "tplink" } }),
  "tplink-deco": () => ({ fetchImpl: decoRouter().mock.fetchImpl, connection: { url: TPLINK_URL, username: "", password: TPLINK_PASSWORD, family: "tplink" } }),
  "openwrt-fibocom": () => ({ fetchImpl: openwrtRouter({ brand: "fibocom" }).mock.fetchImpl, connection: { url: "http://192.168.1.1", username: "root", password: OPENWRT_PASSWORD, family: "openwrt" } }),
} satisfies Record<string, () => { fetchImpl: typeof fetch; connection: BrandWorld["connection"] }>;

/** B1/B3/B7/B8/B20/B32 and B66: the LTE bands the `hilink-shared` router advertises (placeholders). */
const HILINK_SHARED_LTE_MASK = "200000000800800C5";

/**
 * `hilink-shared`, for the browser tests only (not a world of the live demo): a HiLink model nobody
 * verified whose identification finds the H168-383's lock-freq (4G and 5G), switches, Wi-Fi 7, antenna
 * and Wi-Fi MAC filter, as the H165-383 of #71 does. The driver tests' family mock with those
 * endpoints (`FamilyWrites.shared`); every identifier is a placeholder.
 */
function hilinkSharedRouter(lockFreq: "both" | "lte" = "both"): typeof fetch {
  const cpe = createCpeFamily({
    login: "sha256",
    tokenFlow: "token",
    password: DEMO_CPE_PASSWORD,
    model: "H158-381",
    firmware: "4.0.0.1(H1000SP1C00)",
    endpoints: {
      "/api/net/net-mode-list": `<response><LTEBandList><LTEBand><Name>LTE</Name><Value>${HILINK_SHARED_LTE_MASK}</Value></LTEBand></LTEBandList></response>`,
      "/api/net/net-mode": `<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>${HILINK_SHARED_LTE_MASK}</LTEBand></response>`,
      "/api/monitoring/traffic-statistics": "<response><CurrentConnectTime>3600</CurrentConnectTime></response>",
      "/api/security/nat": "<response><NATType>1</NATType></response>",
      "/api/security/bridgemode": "<response><bridgemode>0</bridgemode></response>",
      "/api/wlan/multi-macfilter-settings-ex":
        "<response><Ssids><Ssid><wifimacwhitelist></wifimacwhitelist><Index>0</Index><wifimacblacklist></wifimacblacklist></Ssid></Ssids><wifimacfilterstatus>2</wifimacfilterstatus><enable>0</enable></response>",
      "/api/wlan/wifi-feature-switch": "<response><wifimaxmacfilternum>64</wifimaxmacfilternum></response>",
      "/api/system/HostInfo": JSON.stringify([{ MACAddress: "02:00:5E:10:00:01", HostName: "nas", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", IsLocalDevice: true }]),
    },
    writes: { shared: { lockFreq } },
  });
  return cpe.fetchImpl;
}

/**
 * `hilink-h165`, for the browser tests only: an H165-383 as #71 reports it, its preferred network mode
 * (auto, 4G, 5G) apart from its 5G mode (`networkOption`: 0 NSA, 1 SA, 2 SA+NSA). A mode write must
 * carry both band masks as read; any other answers -1. Every identifier is a placeholder.
 */
function hilinkH165Router(): typeof fetch {
  const cpe = createCpeFamily({
    login: "sha256",
    tokenFlow: "token",
    password: DEMO_CPE_PASSWORD,
    model: "H165-383",
    firmware: "4.4.0.1(H1600SP1C983)",
    endpoints: {
      "/api/net/net-mode": "<response><NetworkMode>00</NetworkMode><NetworkBand>03</NetworkBand><LTEBand>05</LTEBand><networkOption>2</networkOption><LTEBandOption>0</LTEBandOption></response>",
      "/api/net/net-mode-list": "<response><AccessList><Access>00</Access><Access>03</Access><Access>08</Access></AccessList></response>",
      "/api/monitoring/traffic-statistics": "<response><CurrentConnectTime>3600</CurrentConnectTime></response>",
    },
    writes: {
      cellular: {},
      modelWrite: (path, xml, settings) => {
        if (path !== "/api/net/net-mode") return undefined;
        const mode = getXmlTag(xml, "NetworkMode") ?? "";
        const option = getXmlTag(xml, "networkOption") ?? "";
        if (!["00", "03", "08"].includes(mode) || !["0", "1", "2"].includes(option) || getXmlTag(xml, "LTEBand") !== settings["LTEBand"] || getXmlTag(xml, "NetworkBand") !== settings["NetworkBand"]) return "-1";
        Object.assign(settings, { NetworkMode: mode, networkOption: option });
        return true;
      },
    },
  });
  return cpe.fetchImpl;
}

/** A router of every brand and form FengSui has a driver for, besides the demo's households. */
export type BareWorld = keyof typeof BARE_WORLDS;

/** Every world of a brand other than Huawei: the demo's households, then the bare ones. */
export const BRAND_SCENARIOS = ["zte", "dlink", "nradio", "openwrt", ...(Object.keys(BARE_WORLDS) as BareWorld[])] as const;

function brandWorld(scenario: DemoDaemonOptions["scenario"]): BrandWorld | null {
  if (scenario !== undefined && Object.hasOwn(BARE_WORLDS, scenario)) {
    const bare = BARE_WORLDS[scenario as BareWorld]();
    return { router: bareRouter(bare.fetchImpl), connection: bare.connection };
  }
  // `hilink-shared-lte`: the same router, its lock-freq with a 4G side only
  if (scenario === "hilink-shared" || scenario === "hilink-shared-lte") {
    return { router: bareRouter(hilinkSharedRouter(scenario === "hilink-shared" ? "both" : "lte")), connection: { url: "http://192.168.8.1", username: "admin", password: DEMO_CPE_PASSWORD, family: "huawei" } };
  }
  if (scenario === "hilink-h165") {
    return { router: bareRouter(hilinkH165Router()), connection: { url: "http://192.168.8.1", username: "admin", password: DEMO_CPE_PASSWORD, family: "huawei" } };
  }
  if (scenario === "zte") return { router: createZteDemoRouter(), connection: { url: ZTE_DEMO_URL, username: "", password: DEMO_CPE_PASSWORD, family: "zte-goform" } };
  if (scenario === "dlink") return { router: createDlinkDemoRouter(), connection: { url: DLINK_DEMO_URL, username: "", password: DEMO_CPE_PASSWORD, family: "dlink" } };
  if (scenario === "nradio") {
    const nradio = nradioRouter({ password: DEMO_CPE_PASSWORD });
    return { router: bareRouter(nradio.mock.fetchImpl), connection: { url: NRADIO_URL, username: "root", password: DEMO_CPE_PASSWORD, family: "nradio" } };
  }
  if (scenario === "https") {
    // An OpenWrt router that answers on HTTP and, with a certificate it signed itself, on HTTPS
    const openwrt = openwrtRouter({ brand: "quectel" });
    const gate = behindOwnCertificate(openwrt.mock.fetchImpl, { fingerprint: DEMO_CERT_FINGERPRINT });
    return { router: bareRouter(gate.fetchImpl), connection: { url: "http://192.168.1.1", username: "root", password: OPENWRT_PASSWORD, family: "openwrt" }, certificate: gate };
  }
  if (scenario === "openwrt") {
    const openwrt = openwrtRouter({ brand: "quectel", leases: { dhcp_leases: [{ macaddr: "02:00:5E:10:00:07", hostname: "printer", ipaddr: "192.168.1.70", expires: 43000 }] } });
    return { router: bareRouter(openwrt.mock.fetchImpl), connection: { url: "http://192.168.1.1", username: "root", password: OPENWRT_PASSWORD, family: "openwrt" } };
  }
  return null;
}

/**
 * What the token of `npm run demo` may do: read the router and SMS. With `DEMO_MCP_WRITES=true`,
 * everything: the AI agent tools that change the router are then listed and work, against the
 * simulated router only (nothing leaves the process). A directory's check (Glama) lists the server's
 * full set of tools this way. Only exactly `true` counts.
 */
export function demoTokenPermissions(env: Readonly<Record<string, string | undefined>>): TokenPermission[] {
  return permissionsForScope(env["DEMO_MCP_WRITES"] === "true" ? "full" : "read");
}

export interface DemoDaemonOptions {
  /** `0` picks a free port. */
  port: number;
  token: string;
  /**
   * `breaker`: a wrong CPE password, so the anti-lockout breaker trips; `unverified`: another Huawei
   * model, with experimental writes; `zte`: a ZTE mobile router, through FengSui's ZTE driver;
   * `dlink`: a D-Link 4G router, a brand without locks; `nradio`, `openwrt`: routers of those brands
   * for the browser tests (`brandWorld`); `https`: an OpenWrt router that also answers over HTTPS with
   * a certificate of its own; the others (`BareWorld`): a router of each other brand and form, the
   * driver's mock router as it is.
   */
  scenario?: "security" | "normal" | "yield" | "breaker" | "unverified" | "hilink-shared" | "hilink-shared-lte" | "hilink-h165" | "zte" | "dlink" | "nradio" | "openwrt" | "https" | BareWorld;
  /** What `token` may do; left out, what an install gives the token it imports. */
  tokenPermissions?: ReadonlyArray<TokenPermission>;
  /** Settings to override in the daemon's configuration (`MCP_SMS_SEND_POLICY`, say). */
  env?: Readonly<Record<string, string>>;
  /**
   * Run the Telegram bot against an in-process stand-in for the Bot API (nothing leaves the process),
   * with `TELEGRAM_CHAT_IDS=1003`: FengSui settings → Telegram can then link, list and unlink chats.
   */
  telegram?: boolean;
  /** Stand in front of the mock router: a browser test records its requests, or holds and answers one itself. */
  inFront?: (router: typeof fetch) => typeof fetch;
  log?: (line: string) => void;
}

export interface DemoDaemon {
  router: DemoRouter;
  stack: FengSuiRuntimeStack;
  baseUrl: string;
  dataDir: string;
  close(): Promise<void>;
}

/** The real daemon (scheduler, monitor, SMS, SSE, REST, MCP, web UI) against the demo router. */
export async function startDemoDaemon(opts: DemoDaemonOptions): Promise<DemoDaemon> {
  const brand = brandWorld(opts.scenario);
  const router = brand?.router ?? (opts.scenario === "unverified" ? createUnverifiedDemoRouter() : createDemoRouter({ security: opts.scenario === "security" }));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fengsui-demo-"));
  const envFile = path.join(dataDir, "demo.env");
  fs.writeFileSync(envFile, "# generated by scripts/demo-router.ts\n", { mode: 0o600 });
  const config = loadConfig({
    envPath: envFile,
    ignoreProcessEnv: true,
    overrides: {
      CPE_URL: brand?.connection.url ?? "http://192.168.8.1",
      CPE_PASSWORD: opts.scenario === "breaker" ? "not-the-router-password" : DEMO_CPE_PASSWORD,
      DATA_ENCRYPTION_KEY: crypto.randomBytes(24).toString("hex"),
      API_TOKEN: opts.token,
      WEB_HOST: "127.0.0.1",
      WEB_PORT: String(opts.port),
      STATE_FILE: path.join(dataDir, "state.json"),
      POLL_INTERVAL_MS: "5000",
      NEIGHBOR_SCAN_INTERVAL_MS: "60000",
      SMS_SEND_STATUS_TIMEOUT_MS: "8000",
      // The household runs self-healing (the static demo shows the same): its WAN never drops, so it never writes
      LOCK_ROLLBACK_AFTER_MIN: "10",
      WAN_AUTO_RECONNECT_AFTER_MIN: "3",
      TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...opts.env,
    },
  });
  // Belt and braces: nothing in this process may notify or announce itself (a bot, if asked for, talks to a stand-in)
  const demoConfig = {
    ...config,
    telegramBotToken: opts.telegram ? DEMO_BOT_TOKEN : "",
    telegramChatIds: opts.telegram ? ["1003"] : [],
    webhookUrl: "",
    webhookSecret: "",
    peerDiscoveryEnabled: false,
  };

  // The household is no new install: its token does not expire, however long the demo runs. A router of
  // another brand: the connection saved with its family, as the console saves one (no .env names a brand)
  if (brand || !fs.existsSync(demoConfig.settingsFile)) {
    const settings = new ConsoleSettings({ filePath: demoConfig.settingsFile, cipher: new StorageCipher(demoConfig.dataEncryptionKey) });
    settings.importFromEnv(demoConfig);
    if (brand) settings.setCpe({ ...brand.connection });
    await settings.flush();
  }

  const stack = createFengSuiRuntime({
    config: demoConfig,
    envPath: envFile,
    fetchImpl: opts.inFront?.(router.fetchImpl) ?? router.fetchImpl,
    ...(brand?.certificate ? { certificateTrust: brand.certificate.trust, peekCertificate: brand.certificate.peekCertificate } : {}),
    notifyFetchImpl: offlineTelegram(),
    log: opts.log ?? (() => undefined),
  });
  // The household is set up already: no first-run review over the dashboard
  stack.settings.markReviewed();
  const [imported] = stack.settings.listTokens();
  if (opts.tokenPermissions && imported) stack.settings.setTokenPermissions(imported.id, [...opts.tokenPermissions]);
  let address: { host: string; port: number } | null;
  try {
    address = await startServeDaemon(stack);
  } catch (err) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
  return {
    router,
    stack,
    baseUrl: `http://${address?.host ?? "127.0.0.1"}:${address?.port ?? opts.port}`,
    dataDir,
    close: async () => {
      await stack.close().catch(() => undefined);
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
