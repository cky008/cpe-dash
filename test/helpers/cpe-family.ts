import crypto from "node:crypto";
import { aesGcmDecrypt, aesGcmEncrypt, computeScram, curve25519Mul } from "../../src/protocols/hilink/crypto.ts";
import { getXmlTag } from "../../src/protocols/hilink/xml.ts";
import { WLANDBHO_ACCEPTED, wlandbhoChange } from "./wlandbho.ts";

/**
 * Strict mock routers for the Huawei models FengSui has NOT verified, built from the facts in
 * docs/dev/protocol.md appendix A (none of them checked on a real device). One factory, four
 * login methods and two token flows; the H168-383 itself stays modelled by `strict-cpe.ts`, the only
 * verified behaviour.
 *
 * What every variant enforces, like the firmware the facts describe:
 * - One admin slot: a login while any admin session is active gets `108003`.
 * - Session-bound CSRF tokens on every POST (`125001` otherwise); single-use unless `rotateTokens` is off.
 * - Authenticated endpoints need the active admin session's cookie (`100003`).
 * - Every password submission (`authentication_login` or `user/login`) counts: a wrong one answers
 *   `108006` with the attempts left, the third `108007`, and logins stay locked.
 * - The SCRAM challenge carries no password: refusing it never costs an attempt.
 *
 * All identifiers are RFC/test placeholders.
 */

export type FamilyLogin = "scram" | "scram-ecc" | "sha256" | "base64";
export type FamilyTokenFlow = "token" | "sestokinfo";
/** How a router without SCRAM answers `challenge_login`. */
export type ScramProbeAnswer = "100002" | "100003" | "not-a-challenge";

export const FAMILY_LOGINS: ReadonlyArray<FamilyLogin> = ["scram", "scram-ecc", "sha256", "base64"];
export const FAMILY_TOKEN_FLOWS: ReadonlyArray<FamilyTokenFlow> = ["token", "sestokinfo"];

export interface CpeFamilyOptions {
  login: FamilyLogin;
  tokenFlow: FamilyTokenFlow;
  password?: string;
  username?: string;
  /** `password_type` in `state-login`; `null` leaves the tag out. Default `0` for base64, `4` otherwise. */
  passwordType?: string | null;
  /** Default `100002`. */
  scramProbe?: ScramProbeAnswer;
  /** A refused SCRAM probe still carries a fresh token in its answer. Default `false`. */
  probeRotatesToken?: boolean;
  /** POST answers carry the next token; when off, tokens stay valid for the session and none come back. Default `true`. */
  rotateTokens?: boolean;
  /** `device/basic_information` answers without a login. Default `true`. */
  basicInformationPublic?: boolean;
  model?: string;
  firmware?: string;
  /** `spreadname_en` of `device/basic_information`; `null` leaves the tag out. Default `HUAWEI 5G CPE Lab`. */
  marketingName?: string | null;
  /** Extra GETs needing a login (feature switches, optional interfaces); unlisted ones answer `100002`. */
  endpoints?: Readonly<Record<string, string | { cpeError: string }>>;
  /** A wrong password's answer says how many attempts are left. Default `true`. */
  reportRemainCount?: boolean;
  /** `ConnectionStatus` of `monitoring/status` (default `901`, connected); `setConnectionStatus` changes it. */
  connectionStatus?: string;
  /**
   * A plaintext SMS store (`GET sms/sms-count`, `POST sms/sms-list`, the HiLink listing of appendix
   * A.10); without it both answer `100002`. Listing is a read: it never counts as a write.
   */
  sms?: ReadonlyArray<FamilySms>;
  /**
   * Model the generic writes of appendix A.11 (net-mode, mobile data, redial, reboot, plaintext SMS
   * send / set-read / delete) strictly: a body in any other form answers `100005`, an unmodelled
   * POST `100002`. Without it every POST is accepted and only recorded, as before.
   */
  writes?: FamilyWrites;
}

/** What the router's cellular settings start as (see `FamilyWrites.cellular`). */
export interface FamilyCellular {
  /** The `<Network>` entries `net/plmn-list` answers with (left out: `100002`). */
  networks?: string;
  /** The tags of `dialup/connection` (left out: `100002`). */
  connection?: Record<string, string>;
  /** What the operator answers a USSD code with, after `busyPolls` polls of `ussd/status` that report the router busy (`never`: always busy). */
  ussd?: { content: string; busyPolls?: number | "never" };
}

/** How the family models the generic writes (see `CpeFamilyOptions.writes`). */
export interface FamilyWrites {
  /** Optional model-specific form. A test can apply the write, refuse it with a code, or defer to the standard forms. */
  modelWrite?: (path: string, xml: string, netMode: Record<string, string>) => true | string | undefined;
  /** The router answers OK but changes nothing (a firmware that ignores the request). */
  ignore?: boolean;
  /** POST paths the router refuses with this error code. */
  errors?: Readonly<Record<string, string>>;
  /**
   * The cellular settings of appendix A.12 (`net/register`, `net/plmn-list`, `dialup/connection`,
   * `monitoring/clear-traffic`, `ussd/*`); left out, each of them answers `100002`.
   */
  cellular?: FamilyCellular;
  /**
   * What `sms/send-status` reports once a send settles; `never` keeps reporting it pending, `silent`
   * names no recipient at all (a firmware whose status has other fields), `partial` lists only the
   * first recipient as delivered. Default `sent`.
   */
  smsOutcome?: "sent" | "failed" | "never" | "silent" | "partial";
  /**
   * The H168-383's lock, router switch, Wi-Fi 7 and antenna endpoints, as another model of the same web
   * interface answers them (the H165-383 in #71): reads report the state, a write in exactly the
   * H168-383's form changes it, anything else answers `100005` (Wi-Fi 7: success, and nothing changes,
   * see `wlandbho.ts`). UPnP, the DMZ and the firewall take
   * only the whole setting back, every key the read reported (as the HiLink page writes them).
   * `lockFreq`: the sides `net/lock-freq` reports (default both). Left out: none of them answers.
   * `allBands`: the one written form of `all_bands` this router reads (a hexadecimal band mask, or a
   * comma list of band numbers); a lock whose `all_bands` does not name its bands in that form answers
   * `-1` and changes nothing. Left out: either form.
   */
  shared?: { lockFreq?: "both" | "lte"; allBands?: "mask" | "decimal" };
}

/** A side of `net/lock-freq` in the family mock (`shared`). */
export interface FamilyLockSide {
  mode: number;
  entries: Array<{ band: number; freq?: number; pci?: number }>;
  /** `all_bands` as the router reports it; left out, the entries' bands (none unless a band lock). */
  allBands?: string;
}

export interface FamilySms {
  index: number;
  phone: string;
  content: string;
  date: string;
  /** `0` unread, `1` read, `3` sent. */
  smstat: string;
  box: 1 | 2;
}

const SALT_HEX = "cd".repeat(32);
const ITERATIONS = 100;
const SERVER_ECC_PRIV = BigInt("0x0b223344556677889900aabbccddeeff00112233445566778899aabbccddeef3");
const SERVER_ECC_PUB = curve25519Mul(SERVER_ECC_PRIV, 9n).toString(16).padStart(64, "0");

const sha256Hex = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** `Password` of `user/login`, written from the appendix A.4 formula (not from any other code). */
export function familyLegacyPassword(login: "sha256" | "base64", username: string, password: string, token: string): string {
  return login === "sha256" ? base64(sha256Hex(`${username}${base64(sha256Hex(password))}${token}`)) : base64(password);
}

/** Install a global `fetch` that throws, so a test proves it never reaches a network; returns the undo. */
export function blockNetwork(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    throw new Error(`network access attempted in a test: ${String(input)}`);
  };
  return () => {
    globalThis.fetch = original;
  };
}

interface AdminSession {
  sid: string;
  owner: "fengsui" | "human";
}

export function createCpeFamily(opts: CpeFamilyOptions) {
  const password = opts.password ?? "family_mock_password";
  const username = opts.username ?? "admin";
  const scram = opts.login === "scram" || opts.login === "scram-ecc";
  const passwordType = opts.passwordType === undefined ? (opts.login === "base64" ? "0" : "4") : opts.passwordType;
  const rotateTokens = opts.rotateTokens ?? true;
  const model = opts.model ?? "H122-373";
  const sms: FamilySms[] | null = opts.sms ? opts.sms.map((m) => ({ ...m })) : null;
  const firmware = opts.firmware ?? "10.0.2.1(H195SP3C983)";
  const marketingName = opts.marketingName === undefined ? "HUAWEI 5G CPE Lab" : opts.marketingName;
  const basicInformation = `<response><devicename>${model}</devicename>${marketingName === null ? "" : `<spreadname_en>${marketingName}</spreadname_en>`}</response>`;
  let adminSession: AdminSession | null = null;
  let humanCrossIp = false;
  let failedLogins = 0;
  let locked = false;
  /** Every cookie session the router knows (pre-login and admin) with its valid tokens. */
  const sessions = new Map<string, Set<string>>();
  const pendingChallenges = new Map<string, { firstNonce: string; serverNonce: string }>();

  // The settings the generic writes change (`writes`), seeded from the router's own answers
  const seeded = typeof opts.endpoints?.["/api/net/net-mode"] === "string" ? (opts.endpoints["/api/net/net-mode"] as string) : "";
  const netMode: Record<string, string> = {
    NetworkMode: getXmlTag(seeded, "NetworkMode") ?? "00",
    NetworkBand: getXmlTag(seeded, "NetworkBand") ?? "3FFFFFFF",
    LTEBand: getXmlTag(seeded, "LTEBand") ?? "800800C5",
  };
  // A 5G router of the two-field kind (its seeded answer reports networkOption): as the H168-383 did on 2026-11-13
  const twoField = getXmlTag(seeded, "networkOption") !== null;
  if (twoField) Object.assign(netMode, { networkOption: getXmlTag(seeded, "networkOption") ?? "2", LTEBandOption: getXmlTag(seeded, "LTEBandOption") ?? "0" });
  /** The total connected time `monitoring/traffic-statistics` reports (a clear starts it over). */
  let connectedSeconds = 86_400;
  let dataSwitch = "1";
  // The cellular settings (`writes.cellular`)
  const register = { Mode: "0", Plmn: "", Rat: "" };
  const connection: Record<string, string> = { ...opts.writes?.cellular?.connection };
  const ussd = { sent: [] as string[], polls: 0 };
  let connectionStatus = opts.connectionStatus ?? "901";
  let sending: { phones: string[]; polls: number } | null = null;
  let nextSmsIndex = 50_000;
  // The H168-383's endpoints on another model (`writes.shared`)
  const shared = opts.writes?.shared;
  const lockFreq: { lte: FamilyLockSide; nr: FamilyLockSide | null } = {
    lte: { mode: 0, entries: [] },
    nr: shared?.lockFreq === "lte" ? null : { mode: 0, entries: [] },
  };
  const switches: Record<"upnp" | "dmz" | "firewall", Record<string, string>> = {
    upnp: { UpnpStatus: "1" },
    dmz: { DmzStatus: "0", DmzIPAddress: "192.168.8.100" },
    // Two settings FengSui never writes, which a write of the whole setting must keep
    firewall: {
      FirewallMainSwitch: "1",
      FirewallIPFilterSwitch: "0",
      FirewallWanPortPingSwitch: "1",
      firewallmacfilterswitch: "0",
      firewallurlfilterswitch: "0",
      firewallportfilterswitch: "0",
      FirewallVirtualServiceSwitch: "1",
    },
  };
  const wifi7 = { MloEnable: false, DbhoEnable: true };
  let antennaSet = "0";
  const sharedPaths: Readonly<Record<string, "upnp" | "dmz" | "firewall">> = { "/api/security/upnp": "upnp", "/api/security/dmz": "dmz", "/api/security/firewall-switch": "firewall" };
  /** A band lock's bands as `all_bands` reports them: a list, or a mask on a router that reads only masks. */
  const bandsAsRead = (bands: ReadonlyArray<number>): string =>
    shared?.allBands === "mask" ? bands.reduce((mask, band) => mask | (1n << BigInt(band - 1)), 0n).toString(16) : bands.join(",");
  const lockSideXml = (tag: string, side: FamilyLockSide): string =>
    `<${tag}><lock_mode>${side.mode}</lock_mode><freq_infos>${side.entries
      .map((e) => `<freq_info><band>${e.band}</band>${e.freq === undefined ? "" : `<freq>${e.freq}</freq>`}${e.pci === undefined ? "" : `<pci>${e.pci}</pci>`}</freq_info>`)
      .join("")}</freq_infos><all_bands>${side.allBands ?? (side.mode === 3 ? bandsAsRead(side.entries.map((e) => e.band)) : "")}</all_bands></${tag}>`;
  /** A read of the shared endpoints, or `null` for any other path. */
  const sharedRead = (p: string): string | null => {
    if (!shared) return null;
    if (p === "/api/net/lock-freq") return `<response>${lockSideXml("lte_info", lockFreq.lte)}${lockFreq.nr ? lockSideXml("nr_info", lockFreq.nr) : ""}</response>`;
    const key = sharedPaths[p];
    if (key) return `<response>${Object.entries(switches[key]).map(([k, v]) => `<${k}>${v}</${k}>`).join("")}</response>`;
    if (p === "/api/wlan/wlandbho") return JSON.stringify(wifi7);
    if (p === "/api/device/antenna_set_type") return `<response><antennasettype>${antennaSet}</antennasettype></response>`;
    // The antenna each port uses (0 internal, 1 external); auto picks the external one here
    if (p === "/api/device/antenna_type") {
      const port = antennaSet === "1" ? "0" : "1";
      return `<response><antenna1type>${port}</antenna1type><antenna2type>${port}</antenna2type></response>`;
    }
    return null;
  };
  /** Whether a band lock's `all_bands` names its bands: a hexadecimal mask (the H168-383) or a decimal list (the H155-381's page). */
  const namesBands = (raw: string, bands: ReadonlyArray<number>): boolean => {
    const want = [...new Set(bands)].sort((a, b) => a - b);
    // A decimal list may add bands used only as secondary carriers (cpe-band-scan, H155-381)
    if (/^\d{1,3}(?:,\d{1,3})*$/.test(raw) && want.every((band) => raw.split(",").map(Number).includes(band))) return true;
    if (!/^[0-9A-Fa-f]*$/.test(raw)) return false;
    const mask = BigInt(`0x${raw || "0"}`);
    return [...Array(raw.length * 4).keys()].filter((bit) => ((mask >> BigInt(bit)) & 1n) === 1n).map((bit) => bit + 1).join(",") === want.join(",");
  };
  /** Whether `raw` names exactly `bands` in the one form a router that reads a single form takes (`shared.allBands`). */
  const readsAllBands = (raw: string, bands: ReadonlyArray<number>, form: "mask" | "decimal"): boolean => {
    const want = [...new Set(bands)].sort((a, b) => a - b).join(",");
    if (form === "decimal") return /^\d{1,3}(?:,\d{1,3})*$/.test(raw) && [...new Set(raw.split(",").map(Number))].sort((a, b) => a - b).join(",") === want;
    if (!/^[0-9A-Fa-f]{1,64}$/.test(raw)) return false;
    const mask = BigInt(`0x${raw}`);
    return [...Array(raw.length * 4).keys()].filter((bit) => ((mask >> BigInt(bit)) & 1n) === 1n).map((bit) => bit + 1).join(",") === want;
  };
  /** A side of a lock-freq write: what it locks, or `null` for a form the H168-383 never sends. */
  const lockSideOf = (xml: string | undefined): FamilyLockSide | null => {
    // Cut at the tags' positions, not with a repeated lazy group: one regex over every entry can backtrack exponentially
    const side = xml ?? "";
    const head = /^<lock_mode>([0-3])<\/lock_mode><freq_infos>/.exec(side);
    const close = side.lastIndexOf("</freq_infos>");
    if (!head || close < head[0].length) return null;
    const tail = /^<\/freq_infos><all_bands>([0-9A-Fa-f]*|\d{1,3}(?:,\d{1,3})*)<\/all_bands>$/.exec(side.slice(close));
    if (!tail) return null;
    const mode = Number(head[1]);
    const allBands = tail[1] ?? "";
    const entries: FamilyLockSide["entries"] = [];
    const infos = side.slice(head[0].length, close).split("</freq_info>");
    // Every entry ends with its closing tag: nothing may follow the last one
    if (infos.pop() !== "") return null;
    for (const info of infos) {
      const e = /^<freq_info><band>(\d{1,3})<\/band>(?:<freq>(\d{1,7})<\/freq>(?:<pci>(\d{1,4})<\/pci>)?)?$/.exec(info);
      if (!e) return null;
      entries.push({ band: Number(e[1]), ...(e[2] === undefined ? {} : { freq: Number(e[2]) }), ...(e[3] === undefined ? {} : { pci: Number(e[3]) }) });
    }
    // 0 names nothing, 1 one channel, 2 one cell, 3 at least one band and nothing else
    const fits =
      mode === 0 ? entries.length === 0 && allBands === "" :
      mode === 3 ? entries.length > 0 && entries.every((e) => e.freq === undefined) && namesBands(allBands, entries.map((e) => e.band)) :
      entries.length === 1 && entries[0]?.freq !== undefined && (entries[0].pci !== undefined) === (mode === 2);
    // all_bands kept as written where it is not the entries' own list
    const own = mode === 3 ? entries.map((e) => e.band).join(",") : "";
    return fits ? { mode, entries, ...(mode === 3 && allBands !== own && allBands.includes(",") ? { allBands } : {}) } : null;
  };
  /** A write of the shared endpoints: applied, refused with a code, or `undefined` for any other path. */
  const sharedWrite = (p: string, body: string, headers: Headers, ignore: boolean): true | string | undefined => {
    if (!shared) return undefined;
    if (p === "/api/net/lock-freq") {
      // Either side may be left out (the H155-381's page does in 4G or 5G only), not both
      const m = /^<request>(?:<lte_info>(.*?)<\/lte_info>)?(?:<nr_info>(.*?)<\/nr_info>)?<\/request>$/.exec(body);
      const lte = m?.[1] === undefined ? undefined : lockSideOf(m[1]);
      const nr = m?.[2] === undefined ? undefined : lockSideOf(m[2]);
      if (!m || lte === null || nr === null || (lte === undefined && nr === undefined) || (nr !== undefined && !lockFreq.nr)) return "100005";
      // A router that reads one form of all_bands refuses a lock that names its bands in the other
      for (const [side, xml] of [[lte, m[1]], [nr, m[2]]] as const) {
        const raw = /<all_bands>([^<]*)<\/all_bands>$/.exec(xml ?? "")?.[1] ?? "";
        if (shared.allBands && side && side.mode !== 0 && !readsAllBands(raw, side.entries.map((e) => e.band), shared.allBands)) return "-1";
      }
      if (!ignore) {
        if (lte) lockFreq.lte = lte;
        if (nr && lockFreq.nr) lockFreq.nr = nr;
      }
      return true;
    }
    const key = sharedPaths[p];
    if (key) {
      const sent = [...body.matchAll(/<([A-Za-z]+)>([^<]*)<\/\1>/g)];
      const whole = /^<request>(?:<[A-Za-z]+>[^<]*<\/[A-Za-z]+>)+<\/request>$/.test(body) && sent.map((t) => t[1]).join() === Object.keys(switches[key]).join();
      if (!whole || sent.some((t) => !/^[01]$/.test(t[2] ?? "") && t[1] !== "DmzIPAddress")) return "100005";
      if (!ignore) for (const t of sent) switches[key][t[1] ?? ""] = t[2] ?? "";
      return true;
    }
    if (p === "/api/wlan/wlandbho") {
      if (!ignore) Object.assign(wifi7, wlandbhoChange(body, headers));
      return true;
    }
    if (p === "/api/device/antenna_set_type") {
      const m = /^<request><antennasettype>([0-2])<\/antennasettype><\/request>$/.exec(body);
      if (!m) return "100005";
      if (!ignore) antennaSet = m[1] ?? "0";
      return true;
    }
    return undefined;
  };

  const stats = {
    /** Generic writes the router acted on (`writes`): `reconnect` and `reboot` count, the rest change state. */
    reconnects: 0,
    reboots: 0,
    trafficClears: 0,
    requests: [] as Array<{ path: string; method: string }>,
    /** `challenge_login` calls: username and a nonce, never a password. */
    scramProbes: 0,
    /** `authentication_login` and `user/login` calls: each one carries the password in some form. */
    passwordSubmissions: 0,
    logins: 0,
    logouts: 0,
    overlapLoginAttempts: 0,
    tokenRejections: 0,
    staleSessionRequests: 0,
    writes: [] as Array<{ path: string; body: string }>,
  };

  const newSession = (): string => {
    const sid = crypto.randomBytes(12).toString("hex");
    sessions.set(sid, new Set());
    return sid;
  };
  const issueToken = (sid: string): string => {
    const token = crypto.randomBytes(16).toString("hex");
    sessions.get(sid)?.add(token);
    return token;
  };
  const fail = (): { code: string; extra: string } => {
    failedLogins += 1;
    if (failedLogins >= 3) {
      locked = true;
      return { code: "108007", extra: "<waittime>600</waittime>" };
    }
    return { code: "108006", extra: opts.reportRemainCount === false ? "" : `<remaincount>${3 - failedLogins}</remaincount>` };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const p = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers);
    stats.requests.push({ path: p, method });

    const cookieSid = /(?:^|;\s*)SessionID=([^;]+)/.exec(headers.get("cookie") ?? "")?.[1] ?? null;
    const knownSid = cookieSid !== null && sessions.has(cookieSid) ? cookieSid : null;
    /** `tokens`: `pair` (a login), `one` (an ordinary POST answer) or `none`. */
    const reply = (payload: string, extra: { setSid?: string; tokens?: "pair" | "one" | "none" } = {}): Response => {
      const h = new Headers({ "Content-Type": "text/html; charset=utf-8" });
      if (extra.setSid) h.set("Set-Cookie", `SessionID=${extra.setSid}; Path=/; HttpOnly`);
      const tokenSid = extra.setSid ?? knownSid;
      const kind = extra.tokens ?? (method === "POST" && rotateTokens ? "one" : "none");
      if (tokenSid && kind === "pair") {
        h.set("__RequestVerificationTokenone", issueToken(tokenSid));
        h.set("__RequestVerificationTokentwo", issueToken(tokenSid));
      } else if (tokenSid && kind === "one") {
        h.set("__RequestVerificationToken", issueToken(tokenSid));
      }
      return new Response(payload, { status: 200, headers: h });
    };
    const xmlError = (code: string, extraTags = "", tokens: "one" | "none" = "none"): Response =>
      reply(`<error><code>${code}</code><message></message>${extraTags}</error>`, { tokens });

    // ── Login-free ───────────────────────────────────────────────────────────
    if (method === "GET" && p === "/api/user/state-login") {
      const visible = adminSession !== null && !(adminSession.owner === "human" && humanCrossIp);
      const type = passwordType === null ? "" : `<password_type>${passwordType}</password_type>`;
      return reply(
        `<response><State>${visible ? "0" : "-1"}</State><lockstatus>${locked ? 1 : 0}</lockstatus><remainwaittime>${locked ? 600 : 0}</remainwaittime>${type}<firstlogin>0</firstlogin></response>`
      );
    }
    if (method === "GET" && p === "/api/monitoring/status") {
      // A test may give the answer's body; the cookie and token handling below stay the family's
      const given = opts.endpoints?.[p];
      const status = typeof given === "string" ? given : `<response><ConnectionStatus>${connectionStatus}</ConnectionStatus><SignalIcon>4</SignalIcon><SimStatus>1</SimStatus></response>`;
      // The webserver/token family hands out the cookie here; the SesTokInfo family only in SesTokInfo
      if (headers.get("update-cookie") && opts.tokenFlow === "token") return reply(status, { setSid: newSession(), tokens: "none" });
      return reply(status);
    }
    if (method === "GET" && p === "/api/device/basic_information" && opts.basicInformationPublic !== false) {
      return reply(basicInformation);
    }
    if (method === "GET" && p === "/api/webserver/token") {
      if (opts.tokenFlow !== "token") return xmlError("100002");
      if (!knownSid) return xmlError("100003");
      return reply(`<response><token>${issueToken(knownSid)}</token></response>`);
    }
    if (method === "GET" && p === "/api/webserver/SesTokInfo") {
      if (opts.tokenFlow !== "sestokinfo") return xmlError("100002");
      const sid = knownSid ?? newSession();
      return reply(`<response><SesInfo>SessionID=${sid}</SesInfo><TokInfo>${issueToken(sid)}</TokInfo></response>`);
    }

    // ── Every POST needs a token of its own cookie session ──────────────────
    if (method === "POST") {
      const token = headers.get("__requestverificationtoken") ?? "";
      const pool = knownSid ? sessions.get(knownSid) : undefined;
      if (!pool?.has(token)) {
        stats.tokenRejections += 1;
        return xmlError("125001");
      }
      if (rotateTokens) pool.delete(token);
    }

    if (p === "/api/user/challenge_login") {
      stats.scramProbes += 1;
      if (locked) return xmlError("108007", "<waittime>600</waittime>");
      if (!scram) {
        const rotate = opts.probeRotatesToken === true ? "one" : "none";
        const answer = opts.scramProbe ?? "100002";
        return answer === "not-a-challenge" ? reply("<response>OK</response>", { tokens: rotate }) : xmlError(answer, "", rotate);
      }
      if (adminSession !== null) {
        if (adminSession.owner === "fengsui") stats.overlapLoginAttempts += 1;
        return xmlError("108003");
      }
      const firstNonce = getXmlTag(body, "firstnonce") ?? "";
      const serverNonce = `${firstNonce}${crypto.randomBytes(32).toString("hex")}`;
      pendingChallenges.set(knownSid ?? "", { firstNonce, serverNonce });
      return reply(`<response><salt>${SALT_HEX}</salt><iterations>${ITERATIONS}</iterations><servernonce>${serverNonce}</servernonce><modeselected>1</modeselected></response>`, { tokens: "pair" });
    }
    if (p === "/api/user/authentication_login") {
      stats.passwordSubmissions += 1;
      if (!scram) return xmlError("100002");
      const challenge = pendingChallenges.get(knownSid ?? "");
      pendingChallenges.delete(knownSid ?? "");
      const expected = challenge ? computeScram(password, SALT_HEX, ITERATIONS, challenge.firstNonce, challenge.serverNonce) : null;
      if (!expected || (getXmlTag(body, "clientproof") ?? "").toLowerCase() !== expected.clientProofHex) {
        const { code, extra } = fail();
        return xmlError(code, extra);
      }
      if (adminSession !== null) {
        if (adminSession.owner === "fengsui") stats.overlapLoginAttempts += 1;
        return xmlError("108003");
      }
      failedLogins = 0;
      const sid = newSession();
      adminSession = { sid, owner: "fengsui" };
      stats.logins += 1;
      const ecc =
        opts.login === "scram-ecc"
          ? `<ecc_server_pubkey>${SERVER_ECC_PUB}</ecc_server_pubkey><ecc_pubkey_signature>${crypto.createHmac("sha256", expected.serverKey).update(Buffer.from(SERVER_ECC_PUB, "hex")).digest("hex")}</ecc_pubkey_signature>`
          : "";
      return reply(`<response><serversignature>${expected.expectedServerSig}</serversignature>${ecc}</response>`, { setSid: sid, tokens: rotateTokens ? "pair" : "none" });
    }
    if (p === "/api/user/login") {
      stats.passwordSubmissions += 1;
      if (locked) return xmlError("108007", "<waittime>600</waittime>");
      const token = headers.get("__requestverificationtoken") ?? "";
      const sentType = getXmlTag(body, "password_type");
      const legacy = opts.login === "sha256" || opts.login === "base64" ? opts.login : null;
      const wantType = legacy === "sha256" ? "4" : passwordType === "3" ? "3" : "0";
      // SCRAM-only firmware refuses the legacy hash as a wrong password (appendix A.4) and counts it
      const right =
        legacy !== null &&
        getXmlTag(body, "Username") === username &&
        sentType === wantType &&
        getXmlTag(body, "Password") === familyLegacyPassword(legacy, username, password, token);
      if (!right) {
        const { code, extra } = fail();
        return xmlError(code, extra);
      }
      if (adminSession !== null) {
        if (adminSession.owner === "fengsui") stats.overlapLoginAttempts += 1;
        return xmlError("108003");
      }
      failedLogins = 0;
      const sid = newSession();
      adminSession = { sid, owner: "fengsui" };
      stats.logins += 1;
      return reply("<response>OK</response>", { setSid: sid, tokens: rotateTokens ? "pair" : "none" });
    }

    // ── Everything below needs the active admin session ─────────────────────
    if (adminSession === null || adminSession.owner !== "fengsui" || adminSession.sid !== cookieSid) {
      stats.staleSessionRequests += 1;
      return xmlError("100003");
    }
    if (p === "/api/user/logout") {
      sessions.delete(adminSession.sid);
      adminSession = null;
      stats.logouts += 1;
      return reply("<response>OK</response>");
    }

    const encType = url.searchParams.get("enc-type");
    const clientPub = url.searchParams.get("ecc-client-pubkey");
    const shareKeyHex = clientPub ? curve25519Mul(SERVER_ECC_PRIV, BigInt(`0x${clientPub}`)).toString(16) : "";
    const plainBody = encType === "2" || encType === "3" ? aesGcmDecrypt(body, shareKeyHex) : body;
    const respond = (xml: string): Response => reply(encType === "1" || encType === "3" ? aesGcmEncrypt(xml, shareKeyHex) : xml);

    if (method === "GET" && p === "/api/sms/sms-count") {
      if (!sms) return xmlError("100002");
      const inbox = sms.filter((m) => m.box === 1);
      return reply(
        `<response><LocalUnread>${inbox.filter((m) => m.smstat === "0").length}</LocalUnread><LocalInbox>${inbox.length}</LocalInbox><LocalOutbox>${sms.length - inbox.length}</LocalOutbox><LocalDraft>0</LocalDraft><LocalDeleted>0</LocalDeleted><SimUnread>0</SimUnread><LocalMax>500</LocalMax></response>`
      );
    }
    if (method === "POST" && p === "/api/sms/sms-list") {
      if (!sms) return respond("<error><code>100002</code><message></message></error>");
      const box = getXmlTag(plainBody, "BoxType") === "2" ? 2 : 1;
      const page = Number(getXmlTag(plainBody, "PageIndex") ?? "1");
      const count = Number(getXmlTag(plainBody, "ReadCount") ?? "20");
      const items = sms.filter((m) => m.box === box).sort((a, b) => b.index - a.index).slice((page - 1) * count, page * count);
      const xml = items.map((m) => `<Message><Smstat>${m.smstat}</Smstat><Index>${m.index}</Index><Phone>${m.phone}</Phone><Content>${m.content}</Content><Date>${m.date}</Date></Message>`).join("");
      return respond(`<response><Count>${items.length}</Count><Messages>${xml}</Messages></response>`);
    }
    if (opts.writes && method === "GET" && p === "/api/net/net-mode") {
      return reply(`<response>${Object.entries(netMode).map(([tag, value]) => `<${tag}>${value}</${tag}>`).join("")}</response>`);
    }
    if (opts.writes?.cellular && method === "GET" && p === "/api/monitoring/traffic-statistics" && opts.endpoints?.[p] === undefined) {
      return reply(`<response><CurrentConnectTime>${connectedSeconds}</CurrentConnectTime><TotalConnectTime>${connectedSeconds}</TotalConnectTime><TotalUpload>1000</TotalUpload><TotalDownload>9000</TotalDownload></response>`);
    }
    if (opts.writes && method === "GET" && p === "/api/dialup/mobile-dataswitch") {
      return reply(`<response><dataswitch>${dataSwitch}</dataswitch></response>`);
    }
    const cellular = opts.writes?.cellular;
    if (cellular && method === "GET") {
      const tagsOf = (record: Record<string, string>): string => Object.entries(record).map(([tag, value]) => `<${tag}>${value}</${tag}>`).join("");
      if (p === "/api/net/register") return reply(`<response>${tagsOf(register)}</response>`);
      if (p === "/api/net/plmn-list" && cellular.networks !== undefined) return reply(`<response><Networks>${cellular.networks}</Networks></response>`);
      if (p === "/api/dialup/connection" && cellular.connection) return reply(`<response>${tagsOf(connection)}</response>`);
      if (p === "/api/ussd/status" && cellular.ussd) {
        const busy = cellular.ussd.busyPolls === "never" || ussd.polls++ < (cellular.ussd.busyPolls ?? 0);
        return reply(`<response><result>${busy ? 1 : 0}</result></response>`);
      }
      if (p === "/api/ussd/get" && cellular.ussd) return reply(`<response><content>${cellular.ussd.content}</content></response>`);
    }
    if (opts.writes && method === "GET" && p === "/api/sms/send-status") {
      const outcome = opts.writes.smsOutcome ?? "sent";
      // A status with none of the fields FengSui reads: nothing pending, nothing delivered, nothing failed
      if (outcome === "silent") return reply("<response><TotalCount>1</TotalCount></response>");
      const pending = sending !== null && (sending.polls++ === 0 || outcome === "never");
      const phones = sending?.phones.join(",") ?? "";
      if (pending) return reply(`<response><Phone>${phones}</Phone><SucPhone></SucPhone><FailPhone></FailPhone><SendFailCode>0</SendFailCode></response>`);
      const delivered = outcome === "partial" ? (sending?.phones[0] ?? "") : phones;
      return reply(
        outcome === "failed"
          ? `<response><Phone></Phone><SucPhone></SucPhone><FailPhone>${phones}</FailPhone><SendFailCode>113018</SendFailCode></response>`
          : `<response><Phone></Phone><SucPhone>${delivered}</SucPhone><FailPhone></FailPhone><SendFailCode>0</SendFailCode></response>`
      );
    }
    if (method === "GET") {
      if (p === "/api/device/information") {
        return reply(`<response><DeviceName>${model}</DeviceName><SoftwareVersion>${firmware}</SoftwareVersion><WebUIVersion>WEBUI 10.0.2.1</WebUIVersion><Imei>860000000000000</Imei><WanIPAddress>203.0.113.10</WanIPAddress></response>`);
      }
      if (p === "/api/device/basic_information") {
        return reply(basicInformation);
      }
      const sharedAnswer = sharedRead(p);
      if (sharedAnswer !== null) return reply(sharedAnswer);
      const extra = opts.endpoints?.[p];
      if (typeof extra === "string") return reply(extra);
      if (extra) return xmlError(extra.cpeError);
      return xmlError("100002");
    }
    stats.writes.push({ path: p, body: plainBody });
    if (!opts.writes) return respond("<response>OK</response>");
    return modelledWrite(p, plainBody.replace(/^<\?xml[^>]*\?>/, ""), opts.writes, headers, xmlError, (answer) => reply(answer ?? "<response>OK</response>"));
  };

  /** A generic write in exactly the form appendix A.11 gives, else `100005`; an unmodelled one `100002`. */
  const modelledWrite = (p: string, body: string, writes: FamilyWrites, headers: Headers, xmlError: (code: string) => Response, ok: (answer?: string) => Response): Response => {
    const refused = writes.errors?.[p];
    if (refused) return xmlError(refused);
    const act = (change: () => void): Response => {
      if (!writes.ignore) change();
      return ok();
    };
    const custom = writes.modelWrite?.(p, body, netMode) ?? sharedWrite(p, body, headers, writes.ignore === true);
    if (custom !== undefined) return custom === true ? ok(p === "/api/wlan/wlandbho" ? WLANDBHO_ACCEPTED : undefined) : xmlError(custom);
    if (p === "/api/net/net-mode" && twoField) {
      // What the H168-383 took: its page's two fields (00 with networkOption, 03 with LTEBandOption), or
      // the three fields followed by that same mode's field; anything else it refused with -1
      const pair = /^<request><NetworkMode>(00|03)<\/NetworkMode><(networkOption|LTEBandOption)>([0-2])<\/\2><\/request>$/.exec(body);
      const lock = /^<request><NetworkMode>(00|03)<\/NetworkMode><NetworkBand>([0-9A-Fa-f]{1,16})<\/NetworkBand><LTEBand>([0-9A-Fa-f]{1,32})<\/LTEBand><(networkOption|LTEBandOption)>([0-2])<\/\4><\/request>$/.exec(body);
      const fits = (mode: string | undefined, tag: string | undefined): boolean => (mode === "00") === (tag === "networkOption");
      if (pair && fits(pair[1], pair[2])) return act(() => Object.assign(netMode, { NetworkMode: pair[1], [pair[2] ?? ""]: pair[3] }));
      if (lock && fits(lock[1], lock[4])) return act(() => Object.assign(netMode, { NetworkMode: lock[1], NetworkBand: lock[2], LTEBand: lock[3], [lock[4] ?? ""]: lock[5] }));
      return xmlError("-1");
    }
    if (p === "/api/net/net-mode") {
      const m = /^<request><NetworkMode>(\d{2,8})<\/NetworkMode><NetworkBand>([0-9A-Fa-f]{1,16})<\/NetworkBand><LTEBand>([0-9A-Fa-f]{1,32})<\/LTEBand><\/request>$/.exec(body);
      if (!m) return xmlError("100005");
      return act(() => Object.assign(netMode, { NetworkMode: m[1], NetworkBand: m[2], LTEBand: m[3] }));
    }
    if (writes.cellular && p === "/api/net/register") {
      const m = /^<request><Mode>([01])<\/Mode><Plmn>(\d{0,6})<\/Plmn><Rat>(\d{0,2}|255)<\/Rat><\/request>$/.exec(body);
      // Automatic names no operator; manual names one
      if (!m || (m[1] === "0") !== (m[2] === "")) return xmlError("100005");
      return act(() => Object.assign(register, { Mode: m[1], Plmn: m[2], Rat: m[3] }));
    }
    if (writes.cellular?.connection && p === "/api/dialup/connection") {
      // Exactly the tags the router reports, in the reference project's order
      const order = ["RoamAutoConnectEnable", "MaxIdelTime", "ConnectMode", "MTU", "auto_dial_switch", "pdp_always_on"].filter((tag) => connection[tag] !== undefined);
      const sent = [...body.matchAll(/<([A-Za-z_]+)>(\d+)<\/\1>/g)].map((x) => [x[1] ?? "", x[2] ?? ""] as const);
      if (!body.startsWith("<request>") || sent.map(([tag]) => tag).join() !== order.join()) return xmlError("100005");
      return act(() => Object.assign(connection, Object.fromEntries(sent)));
    }
    if (writes.cellular && p === "/api/monitoring/clear-traffic") {
      if (body !== "<request><ClearTraffic>1</ClearTraffic></request>") return xmlError("100005");
      return act(() => {
        stats.trafficClears += 1;
        connectedSeconds = 3;
      });
    }
    if (writes.cellular?.ussd && p === "/api/ussd/send") {
      const m = /^<request><content>([0-9*#]{1,40})<\/content><codeType>codeType<\/codeType><timeout><\/timeout><\/request>$/.exec(body);
      if (!m) return xmlError("100005");
      return act(() => {
        ussd.sent.push(m[1] ?? "");
        ussd.polls = 0;
      });
    }
    if (p === "/api/dialup/mobile-dataswitch") {
      const m = /^<request><dataswitch>([01])<\/dataswitch><\/request>$/.exec(body);
      if (!m) return xmlError("100005");
      return act(() => (dataSwitch = m[1] ?? dataSwitch));
    }
    if (p === "/api/net/reconnect") {
      if (body !== "<request><ReconnectAction>1</ReconnectAction></request>") return xmlError("100005");
      return act(() => (stats.reconnects += 1));
    }
    if (p === "/api/device/control") {
      // 2 resets the router to factory settings, 3 backs its settings up, 4 powers it off: never anything but 1
      if (body !== "<request><Control>1</Control></request>") return xmlError("100005");
      return act(() => (stats.reboots += 1));
    }
    if (p === "/api/sms/send-sms") {
      const m =
        /^<request><Index>-1<\/Index><Phones>((?:<Phone>[^<]+<\/Phone>)+)<\/Phones><Sca><\/Sca><Content>([^<]*)<\/Content><Length>(\d+)<\/Length><Reserved>([01])<\/Reserved><Date>(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)<\/Date><\/request>$/.exec(body);
      const content = (m?.[2] ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
      if (!m || Number(m[3]) !== [...content].length) return xmlError("100005");
      const phones = [...(m[1] ?? "").matchAll(/<Phone>([^<]+)<\/Phone>/g)].map((x) => x[1] ?? "");
      return act(() => {
        sending = { phones, polls: 0 };
        for (const phone of phones) sms?.push({ index: nextSmsIndex++, phone, content, date: m[5] ?? "", smstat: "3", box: 2 });
      });
    }
    if (p === "/api/sms/set-read" || p === "/api/sms/delete-sms") {
      const m = /^<request><Index>(\d+)<\/Index><\/request>$/.exec(body);
      if (!m || !sms) return xmlError(m ? "100002" : "100005");
      const index = Number(m[1]);
      return act(() => {
        const at = sms.findIndex((message) => message.index === index);
        if (at < 0) return;
        if (p === "/api/sms/delete-sms") sms.splice(at, 1);
        else if (sms[at]?.smstat === "0") sms[at] = { ...(sms[at] as FamilySms), smstat: "1" };
      });
    }
    return xmlError("100002");
  };

  return {
    fetchImpl,
    password,
    username,
    stats,
    /** The live plaintext SMS store (`null` without `sms`): push to it to deliver a message. */
    smsStore: sms,
    /** The settings the modelled generic writes change (`writes`). */
    settings: { netMode, mobileData: (): string => dataSwitch, register, connection, ussdSent: ussd.sent, lockFreq, switches, wifi7, antenna: (): string => antennaSet },
    setConnectionStatus: (code: string): void => {
      connectionStatus = code;
    },
    serverEccPublicKeyHex: SERVER_ECC_PUB,
    isSlotTaken: (): boolean => adminSession !== null,
    isLocked: (): boolean => locked,
    failedLogins: (): number => failedLogins,
    human: {
      /** Browser on the same LAN IP: `state-login` shows `State=0`. */
      loginSameIp(): void {
        adminSession = { sid: "human-browser", owner: "human" };
        humanCrossIp = false;
      },
      /** Browser on another LAN IP: `state-login` still shows `-1`, logins get `108003`. */
      loginCrossIp(): void {
        adminSession = { sid: "human-browser", owner: "human" };
        humanCrossIp = true;
      },
      logout(): void {
        if (adminSession?.owner === "human") adminSession = null;
        humanCrossIp = false;
      },
    },
    count: (path: string, method?: string): number => stats.requests.filter((r) => r.path === path && (method === undefined || r.method === method)).length,
  };
}

export type CpeFamily = ReturnType<typeof createCpeFamily>;
