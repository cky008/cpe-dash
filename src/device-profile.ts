import type { LanSection } from "./lan-settings.ts";
import type { BuildInfo } from "./version.ts";
import type { ReadCapability, ReadState, ReadbackOutcome, WriteAccess, WriteFeatureState, WriteReason, WriteResultRecord } from "./device-states.ts";
import { type DeviceVerification, deviceVerification, isUnsupportedFeature, isVerifiedModel, verificationCovers } from "./firmware.ts";
import { type ProbeAnswer, type ProbeSign, SECURITY_MENU, ROUTER_FAMILY_FACTS, type RouterFamily } from "./router-family.ts";
import { hexToBands, isAllBands64 } from "./band-mask.ts";
import { DEVICE_FEATURES, type DeviceFeature, type ReadSection, type StatusReadFeature, WRITE_FEATURES, type WriteFeature, featureRecord } from "./features.ts";

/**
 * Who the router is and what it says it can do. One read session (at daemon start and in the
 * console's connection test) sends the fixed list of GETs below and nothing else; the answers become
 * four endpoint states, the identity, the LTE bands and a structure-only record (tag paths and value
 * shapes) for the device report. Values are kept only for an allowlist: model, firmware and WebUI
 * version, `password_type` and small feature-switch numbers.
 *
 * Zero dependencies: the daemon, the web console and the static demo share this module.
 */

/** Every GET the identification and capability probe may send, in the order it sends them. */
export const DEVICE_PROBE_PATHS = [
  "/api/user/state-login",
  "/api/device/information",
  "/api/device/basic_information",
  "/api/device/basicinformation",
  "/api/device/device-feature-switch",
  "/api/net/net-feature-switch",
  "/api/wlan/wifi-feature-switch",
  "/api/system/devcapacity",
  "/api/net/net-mode-list",
  "/api/global/module-switch",
] as const;

/**
 * GETs the probe adds, after the list above (multi-model phase 3): the read side of the shared writes
 * and evidence for LAN panels. Only the menu flag is needed to offer the log panel. A model nobody
 * verified gets all of them; a verified model only those a write or panel its verification does not
 * cover goes by (`experimentalProbePaths`); a router that names no model gets none.
 */
export const EXPERIMENTAL_PROBE_PATHS = [
  "/api/net/net-mode",
  "/api/dialup/mobile-dataswitch",
  "/api/sms/sms-count",
  // What the H168-383's locks, switches and access control read first and read back (A.11)
  "/api/net/lock-freq",
  "/api/security/upnp",
  "/api/security/dmz",
  "/api/security/firewall-switch",
  "/api/wlan/wlandbho",
  "/api/device/antenna_set_type",
  "/api/wlan/multi-macfilter-settings-ex",
  "/api/system/HostInfo",
  "/api/security/feature-switch",
  "/api/security/lan-ip-filter",
  "/api/security/url-filter",
  "/api/security/virtual-servers",
  "/api/security/sip",
  "/config/global/config.xml",
  "/api/dhcp/settings",
  "/api/dhcp/static-addr-info",
] as const;

/** The feature a LAN section belongs to in the registry. */
export function lanSectionFeature(section: LanSection): DeviceFeature {
  return section === "dhcp" ? "dhcpReservation" : section;
}

/** Every endpoint a sign names. */
function signPaths(sign: ProbeSign): string[] {
  return [
    ...[...(sign.all ?? []), ...(sign.any ?? [])].map((answer) => answer.path),
    ...(sign.lteBands ? ["/api/net/net-mode-list"] : []),
    ...(sign.enabledSwitch ? [sign.enabledSwitch.path] : []),
    ...(sign.menu ? ["/config/global/config.xml"] : []),
  ];
}

/** What the probe of this HiLink model reads after the common list, in the list's own order. */
export function experimentalProbePaths(model: string): ReadonlyArray<(typeof EXPERIMENTAL_PROBE_PATHS)[number]> {
  if (!isVerifiedModel(model)) return EXPERIMENTAL_PROBE_PATHS;
  const { probe = {}, lan = {}, writes } = ROUTER_FAMILY_FACTS.huawei;
  const signs = [
    ...writes.filter((feature) => !verificationCovers("huawei", model, feature)).map((feature) => probe[feature]),
    ...(Object.keys(lan) as LanSection[]).filter((section) => !verificationCovers("huawei", model, lanSectionFeature(section))).map((section) => lan[section]),
  ];
  const wanted = new Set(signs.flatMap((sign) => (sign ? signPaths(sign) : [])));
  return EXPERIMENTAL_PROBE_PATHS.filter((path) => wanted.has(path));
}

export type DeviceProbePath = (typeof DEVICE_PROBE_PATHS)[number] | (typeof EXPERIMENTAL_PROBE_PATHS)[number];

/**
 * Each probe GET gives up after this long, and the whole probe after `PROBE_BUDGET_MS`: a router that
 * leaves unknown endpoints hanging instead of answering `100002` holds the admin slot for at most
 * 70 s, inside the 90 s session budget with room for the login and the logout. Each GET gets the
 * smaller of its own timeout and what is left; an endpoint the budget leaves no time for is recorded
 * as unknown without being sent.
 */
export const PROBE_REQUEST_TIMEOUT_MS = 5000;
export const PROBE_BUDGET_MS = 70_000;
/** Less time than this left: the GET is not sent. */
const PROBE_MIN_REQUEST_MS = 1000;

const IDENTITY_PATHS: ReadonlySet<string> = new Set(["/api/device/information", "/api/device/basic_information", "/api/device/basicinformation"]);
const SWITCH_PATHS: ReadonlySet<string> = new Set([
  "/api/device/device-feature-switch",
  "/api/net/net-feature-switch",
  "/api/wlan/wifi-feature-switch",
  "/api/system/devcapacity",
  "/api/global/module-switch",
]);
/** Identity leaves whose values the report may carry (top level of an identity endpoint). */
const IDENTITY_VALUE_TAGS: ReadonlySet<string> = new Set(["devicename", "softwareversion", "webuiversion", "spreadname_en"]);

/**
 * `supported`: it answered; `unsupported`: `100002`; `restricted`: `100003`, which is NOT
 * unsupported (the H168-383 answers `GET /api/net/lock-freq` with it); `unknown`: another error
 * code, a transport failure, a timeout or an answer that could not be read (too big, cut off).
 */
export type EndpointState = "supported" | "unsupported" | "restricted" | "unknown";

export function endpointState(code: string): EndpointState {
  if (code === "100002") return "unsupported";
  if (code === "100003") return "restricted";
  return "unknown";
}

export interface EndpointProbe {
  path: DeviceProbePath;
  state: EndpointState;
  /** The router's error code (`100002`, `100003`, …); `null` when it answered, or never did. */
  code: string | null;
  /** It did not answer this time, or with an empty device list: what is here is its answer to an earlier identification of the same build (`keepAnswers`). */
  kept?: true;
}

/**
 * How FengSui logged in to the router. `sha256`: a SHA-256 bound to a nonce or token the router hands
 * out for that login (HiLink `password_type` 4, ZTE's nonce); `sha256-unsalted`: one SHA-256 of the
 * password, the same at every login (an older ZTE page), so whoever reads it can log in with it;
 * `base64`: the password itself, encoded.
 */
export type LoginScheme = "scram" | "sha256" | "sha256-unsalted" | "base64" | "unknown";

const LOGIN_STRENGTH: Readonly<Record<LoginScheme, number>> = { base64: 0, "sha256-unsalted": 1, sha256: 2, scram: 3, unknown: -1 };

/**
 * How well a login scheme keeps the password from someone on the network, to compare two of them:
 * higher is stronger, `-1` for none known. A router that logged in one way and later asks for a
 * weaker one gets no password (a downgrade is what someone in the middle would ask for).
 */
export function loginSchemeStrength(scheme: LoginScheme | null): number {
  return scheme === null ? -1 : LOGIN_STRENGTH[scheme];
}
export type TokenFlow = "webserver-token" | "sestokinfo" | "unknown";

export interface DeviceIdentity {
  model: string | null;
  /** `spreadname_en` of `basic_information`, e.g. "HUAWEI 5G CPE Ultra 6". */
  marketingName: string | null;
  softwareVersion: string | null;
  webUiVersion: string | null;
  /** `password_type` of `user/state-login`, as the router reports it. */
  passwordType: string | null;
  /** How FengSui logged in. */
  loginScheme: LoginScheme;
  /** The login answer carried a signed ECC key that verified (the encrypted channel is available). */
  ecc: boolean;
  /** Where the session's first CSRF token came from. */
  tokenFlow: TokenFlow;
  detectedAtIso: string;
  /**
   * The form of its brand's interface the router speaks, as its driver found it, where the brand has
   * more than one (`ROUTER_FAMILY_FACTS[family].variants`); left out: the brand's own.
   */
  variant?: string;
}

/**
 * `verified`: the model is on the verified list; `probe`: on another model, the probe found what the
 * feature's generic write reads back (or the module of a write-only endpoint); `none`: neither.
 */
export interface FeatureCapability {
  state: EndpointState;
  source: "verified" | "probe" | "none";
}

export interface DeviceCapabilities {
  probedAtIso: string;
  endpoints: EndpointProbe[];
  /** LTE bands `net/net-mode-list` advertises; `null` when it gave none. */
  lteBands: number[] | null;
  features: Record<DeviceFeature, FeatureCapability>;
}

export type ProbeOrigin = "startup" | "connection-test";

export type StructureKind = "xml" | "json" | "text";

/** One leaf of a response: its tag path below the root and the shapes of its values, never the values. */
export interface FieldShape {
  tag: string;
  /** e.g. `int`, `hex(18)`, `text(12)`, `empty`; up to three shapes joined with `|`. */
  shape: string;
  count: number;
  /** Only for allowlisted leaves. */
  value?: string;
}

export interface EndpointObservation {
  path: DeviceProbePath;
  /** `null` when the endpoint answered with an error (or not at all). */
  format: StructureKind | null;
  fields: FieldShape[];
  /** More leaves than the observation keeps. */
  truncated: boolean;
}

/** The structure of the router's latest answer to one read (`src/answer-shapes.ts`): shapes only, no value of any kind. */
export interface AnswerRecord {
  /** The driver's own name for the read. */
  request: string;
  format: StructureKind;
  fields: FieldShape[];
  /** More leaves than the record keeps. */
  truncated: boolean;
}

/** What one probe found; stored encrypted. Verification and features are derived when read. */
export interface DeviceProbeResult {
  identity: DeviceIdentity;
  endpoints: EndpointProbe[];
  lteBands: number[] | null;
  probedAtIso: string;
  origin: ProbeOrigin;
  observations: EndpointObservation[];
}

const HOST_LIST = "/api/system/HostInfo";
/** What the device list showed of renaming, kept as a tag of its observation: a record to name, records without an ID, or no record at all. */
const NICKNAME_MARKS = { some: "@nickname", none: "@unnameable", empty: "@empty" } as const;
const nicknameMark = (rows: keyof typeof NICKNAME_MARKS): FieldShape => ({ tag: NICKNAME_MARKS[rows], shape: "present", count: 1 });
const listShowed = (probe: DeviceProbeResult, rows: keyof typeof NICKNAME_MARKS): boolean =>
  probe.observations.some((o) => o.path === HOST_LIST && o.fields.some((f) => f.tag === NICKNAME_MARKS[rows]));
const needsNickname = ({ path, tags }: ProbeAnswer): boolean => path === HOST_LIST && tags?.includes(NICKNAME_MARKS.some) === true;

/**
 * The identification on record once an ordinary read of the device list showed a record to name, where
 * the list had been empty when the router was identified; `null` where there is nothing to add.
 */
export function withNicknameRow(probe: DeviceProbeResult): DeviceProbeResult | null {
  if (!listShowed(probe, "empty")) return null;
  const result: DeviceProbeResult = {
    ...probe,
    observations: probe.observations.map((o) =>
      o.path === HOST_LIST ? { ...o, fields: [...o.fields.filter((f) => f.tag !== NICKNAME_MARKS.empty), nicknameMark("some")] } : o
    ),
  };
  const hardware = probeHardware.get(probe);
  if (hardware) probeHardware.set(result, hardware);
  return result;
}

// The live session can bind local names to the hardware already seen by
// this probe. Never attach the identifier to a report or serialized probe.
const probeHardware = new WeakMap<DeviceProbeResult, string>();

export function hardwareSeenIn(probe: DeviceProbeResult): string | undefined {
  return probeHardware.get(probe);
}

/** `GET /api/device/profile`: the probe as the console and adapters read it. */
export interface DeviceProfile {
  identity: DeviceIdentity;
  verification: DeviceVerification;
  capabilities: DeviceCapabilities;
  origin: ProbeOrigin;
}

/** The logged-in session the probe reads through (`EphemeralCpeSession` fits it). */
export interface ProbeSession {
  get(apiPath: string, extraHeaders?: Record<string, string>, overrideTimeoutMs?: number): Promise<string>;
  /** `false` once the session is over (deadline, logout, stop): no request can go out any more. */
  readonly open: boolean;
  readonly loginScheme: LoginScheme | null;
  readonly eccVerified: boolean;
  readonly tokenFlow: TokenFlow | null;
}

// ── Structure ────────────────────────────────────────────────────────────────

export interface StructureLeaf {
  path: string;
  raw: string;
}

export interface Structure {
  kind: StructureKind;
  leaves: StructureLeaf[];
  truncated: boolean;
}

export const MAX_LEAVES = 400;
export const MAX_DEPTH = 8;
export const MAX_PATH_LENGTH = 96;
const ELEMENT_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const UNSAFE_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Where the tag opened before `from` ends: the first `>` outside a quoted attribute value, or -1. */
function tagEnd(text: string, from: number): number {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/** A leaf's raw text with each CDATA section replaced by its literal text, escaped like element text. */
function unwrapCdata(raw: string): string {
  let out = "";
  let cursor = 0;
  for (let at = raw.indexOf("<![CDATA[", cursor); at >= 0; at = raw.indexOf("<![CDATA[", cursor)) {
    const end = raw.indexOf("]]>", at + 9);
    if (end < 0) break;
    out += raw.slice(cursor, at) + raw.slice(at + 9, end).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    cursor = end + 3;
  }
  return out + raw.slice(cursor);
}

/**
 * The leaf elements of an XML answer (path below the root element, raw inner text), in one linear
 * pass without backtracking regexes. Declarations and comments are skipped, CDATA counts as the
 * literal text it holds, a `>` inside a quoted attribute does not end its tag, odd names and markup
 * are ignored, depth and leaf count are bounded. JSON and plain text are only classified.
 */
export function readStructure(body: string, include?: (path: string) => boolean): Structure {
  const text = body.trimStart();
  if (text.startsWith("{") || text.startsWith("[")) return { kind: "json", leaves: [], truncated: false };
  if (!text.startsWith("<")) return { kind: "text", leaves: [], truncated: false };

  const leaves: StructureLeaf[] = [];
  const stack: Array<{ name: string; start: number; hasChild: boolean }> = [];
  let truncated = false;
  const pathOf = (extra: string | null): string => [...stack.slice(1).map((e) => e.name), ...(extra === null ? [] : [extra])].join(".");
  const record = (path: string, raw: string): void => {
    if (path === "" || path.length > MAX_PATH_LENGTH || (include && !include(path))) return;
    if (leaves.length >= MAX_LEAVES) {
      truncated = true;
      return;
    }
    leaves.push({ path, raw });
  };

  let cursor = 0;
  while (cursor < text.length) {
    const lt = text.indexOf("<", cursor);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt) || text.startsWith("<![CDATA[", lt)) {
      const terminator = text.startsWith("<!--", lt) ? "-->" : "]]>";
      const end = text.indexOf(terminator, lt + 4);
      cursor = end < 0 ? text.length : end + terminator.length;
      continue;
    }
    const gt = tagEnd(text, lt + 1);
    if (gt < 0) break;
    const inner = text.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (inner.startsWith("?") || inner.startsWith("!")) continue;

    if (inner.startsWith("/")) {
      const name = inner.slice(1).trim();
      let at = stack.length - 1;
      while (at >= 0 && stack[at]?.name !== name) at -= 1;
      if (at < 0) continue;
      const closing = stack[at];
      if (closing && at === stack.length - 1 && at > 0 && !closing.hasChild) record(pathOf(null), unwrapCdata(text.slice(closing.start, lt)));
      stack.length = at;
      continue;
    }

    const selfClosing = inner.endsWith("/");
    const name = (selfClosing ? inner.slice(0, -1) : inner).trim().split(/\s/)[0] ?? "";
    const parent = stack[stack.length - 1];
    if (parent) parent.hasChild = true;
    if (!ELEMENT_NAME.test(name) || UNSAFE_NAMES.has(name)) continue;
    if (selfClosing) {
      if (stack.length >= 1 && stack.length <= MAX_DEPTH) record(pathOf(name), "");
      continue;
    }
    if (stack.length > MAX_DEPTH) continue;
    stack.push({ name, start: gt + 1, hasChild: false });
  }
  return { kind: "xml", leaves, truncated };
}

/**
 * The body is a Huawei API answer: its root element is `<response>` (after an optional XML
 * declaration). An HTML page, an `<error>`, JSON or plain text is not.
 */
export function isResponseDocument(body: string): boolean {
  let text = body.trimStart();
  if (text.startsWith("<?xml")) {
    const end = text.indexOf("?>");
    if (end < 0) return false;
    text = text.slice(end + 2).trimStart();
  }
  return /^<response[\s/>]/.test(text);
}

/** Keep only known display bits. No log text, URLs or labels go into the report. */
export function globalMenu(body: string): Structure | null {
  let text = body.trim();
  if (text.startsWith("<?xml")) {
    const end = text.indexOf("?>");
    if (end < 0) return null;
    text = text.slice(end + 2).trimStart();
  }
  if (!/^<config[\s>]/.test(text) || !text.endsWith("</config>")) return null;
  // Unrelated labels must not use up the menu's own observation budget.
  const { leaves, truncated } = readStructure(text, path =>
    path === "systemlog_enabled" || SECURITY_MENU.some(tag => ("." + path).endsWith(".advanceset.security." + tag)));
  const flags = leaves.filter(item => item.path === "systemlog_enabled");
  for (const tag of SECURITY_MENU) {
    for (const item of leaves) {
      if (!("." + item.path).endsWith(".advanceset.security." + tag)) continue;
      const name = item.raw.trim();
      flags.push({ path: "security." + tag, raw: name === tag || name === "1" ? "1" : "0" });
    }
  }
  return { kind: "xml", leaves: flags, truncated };
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML entities and Huawei's `xss()` escapes (`&#40;` …) back to characters; anything odd stays as written. */
function decodeEntities(raw: string): string {
  return raw.replace(/&(#\d{1,7}|#x[0-9a-fA-F]{1,6}|[a-z]{2,4});/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body.startsWith("#x") ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      return code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(NAMED_ENTITIES, body) ? (NAMED_ENTITIES[body] ?? whole) : whole;
  });
}

const MAX_TEXT_LENGTH = 64;
const VERSION_ALPHABET = /^[A-Za-z0-9 ._()+-]+$/;

/**
 * Router text kept as an allowlisted value (whitespace collapsed) only when all of it is in a
 * version's alphabet and fits in 64 characters. Anything else is dropped whole, never patched with
 * `?` or cut, so no fragment of an identifier hidden in it can reach the report (R0-04).
 */
function inertText(raw: string): string | null {
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length <= MAX_TEXT_LENGTH && VERSION_ALPHABET.test(text) ? text : null;
}

const MAC_ADDRESS = /^(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/;

/** A value's shape without its characters: `empty`, `int`, `decimal`, `mac`, `ipv4`, `ipv6`, `hex(n)` or `text(n)`. */
export function valueShape(raw: string): string {
  const value = raw.trim();
  if (value === "") return "empty";
  if (/^-?\d{1,20}$/.test(value)) return "int";
  if (/^-?\d{1,12}\.\d{1,12}$/.test(value)) return "decimal";
  if (MAC_ADDRESS.test(value)) return "mac";
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) return "ipv4";
  if (/^[0-9A-Fa-f:.]{2,45}$/.test(value) && (value.includes("::") || value.split(":").length >= 8)) return "ipv6";
  if (/^[0-9A-Fa-f]+$/.test(value)) return `hex(${value.length})`;
  return `text(${[...value].length})`;
}

/** The value the report may carry for a leaf, or `null`. */
function allowedValue(endpoint: DeviceProbePath, tag: string, text: string): string | null {
  const leaf = tag.toLowerCase();
  if (IDENTITY_PATHS.has(endpoint) && IDENTITY_VALUE_TAGS.has(leaf)) return inertText(text);
  const number = text.trim();
  if (endpoint === "/config/global/config.xml") return (leaf === "systemlog_enabled" || leaf.startsWith("security.")) && /^[01]$/.test(number) ? number : null;
  if (endpoint === "/api/security/feature-switch") return leaf === "upnp_portmapping_display" && /^[01]$/.test(number) ? number : null;
  if (endpoint === "/api/user/state-login") return leaf === "password_type" && /^\d{1,2}$/.test(number) ? number : null;
  return SWITCH_PATHS.has(endpoint) && /^\d{1,2}$/.test(number) ? number : null;
}

const MAX_SHAPES = 3;

/**
 * Each tag path of an answer once, with up to three value shapes and how often it came; a value only
 * where `valueOf` keeps one (by default none).
 */
export function observeFields(
  leaves: ReadonlyArray<StructureLeaf>,
  valueOf: (tag: string, text: string) => string | null = () => null,
  shapeOf: (text: string) => string = valueShape
): FieldShape[] {
  const byTag = new Map<string, { shapes: string[]; count: number; value: string | null }>();
  for (const leaf of leaves) {
    const text = decodeEntities(leaf.raw);
    const shape = shapeOf(text);
    const seen = byTag.get(leaf.path);
    if (seen) {
      seen.count += 1;
      if (!seen.shapes.includes(shape) && seen.shapes.length < MAX_SHAPES) seen.shapes.push(shape);
      continue;
    }
    byTag.set(leaf.path, { shapes: [shape], count: 1, value: valueOf(leaf.path, text) });
  }
  return [...byTag].map(([tag, seen]) => ({ tag, shape: seen.shapes.join("|"), count: seen.count, ...(seen.value === null ? {} : { value: seen.value }) }));
}

// ── Probe ────────────────────────────────────────────────────────────────────

/** Diagnostic router codes, including HiLink's generic refusal. Never retain arbitrary error text. */
export function isRouterErrorCode(value: unknown): value is string {
  return typeof value === "string" && (value === "-1" || /^\d{4,8}$/.test(value));
}

/** The router's error code on an error thrown for its answer (`CpeApiError`), else `null`. */
export function cpeErrorCode(err: unknown): string | null {
  if (!(err instanceof Error) || !("code" in err)) return null;
  return isRouterErrorCode(err.code) ? err.code : null;
}

/**
 * Read the probe list inside a logged-in session, one GET after another. While the session is open,
 * whatever goes wrong with one endpoint (an error code, no answer, a timeout, an answer too big or
 * cut off) is that endpoint's state, so an odd endpoint never fails a connection test that logged
 * in. Once the session is over (deadline, logout, stop) the probe ends: nothing guessed is stored.
 */
export async function probeDevice(
  session: ProbeSession,
  opts: { nowIso: string; origin: ProbeOrigin; nicknameRows?: (body: string) => keyof typeof NICKNAME_MARKS | null; /** Milliseconds on a monotonic clock (tests move it). */ clock?: () => number }
): Promise<DeviceProbeResult> {
  const endpoints: EndpointProbe[] = [];
  const observations: EndpointObservation[] = [];
  const leavesOf = new Map<DeviceProbePath, StructureLeaf[]>();
  const clock = opts.clock ?? (() => performance.now());
  const deadline = clock() + PROBE_BUDGET_MS;
  const probe = async (path: DeviceProbePath): Promise<void> => {
    const left = deadline - clock();
    if (left < PROBE_MIN_REQUEST_MS) {
      endpoints.push({ path, state: "unknown", code: null });
      observations.push({ path, format: null, fields: [], truncated: false });
      return;
    }
    let body: string;
    try {
      body = await session.get(path, {}, Math.min(PROBE_REQUEST_TIMEOUT_MS, Math.floor(left)));
    } catch (err) {
      if (!session.open) throw err;
      const code = cpeErrorCode(err);
      endpoints.push({ path, state: code === null ? "unknown" : endpointState(code), code });
      observations.push({ path, format: null, fields: [], truncated: false });
      return;
    }
    if (path === "/config/global/config.xml") {
      const flags = globalMenu(body);
      endpoints.push({ path, state: flags ? "supported" : "unknown", code: null });
      const fields = observeFields(flags?.leaves ?? [], (tag, text) => allowedValue(path, tag, text));
      observations.push({ path, format: flags ? "xml" : null, fields, truncated: flags?.truncated ?? false });
      return;
    }
    const structure = readStructure(body);
    // Only an API answer counts: an HTML page (e.g. the WebUI served for an unknown path) or plain text is unknown
    const answered = structure.kind === "json" || isResponseDocument(body);
    if (answered) leavesOf.set(path, structure.leaves);
    endpoints.push({ path, state: answered ? "supported" : "unknown", code: null });
    const fields = answered ? observeFields(structure.leaves, (tag, text) => allowedValue(path, tag, text)) : [];
    // A structural marker only: no IDs, client labels, addresses or household size.
    const rows = path === HOST_LIST && structure.kind === "json" ? opts.nicknameRows?.(body) : null;
    if (rows) fields.push(nicknameMark(rows));
    observations.push({ path, format: structure.kind, fields, truncated: answered && structure.truncated });
  };
  for (const path of DEVICE_PROBE_PATHS) await probe(path);

  const top = (path: DeviceProbePath, tag: string): string | null => {
    const want = tag.toLowerCase();
    const leaf = leavesOf.get(path)?.find((l) => l.path.toLowerCase() === want);
    return leaf ? inertText(decodeEntities(leaf.raw)) : null;
  };
  const identityTag = (tag: string): string | null =>
    top("/api/device/information", tag) ?? top("/api/device/basic_information", tag) ?? top("/api/device/basicinformation", tag);
  const passwordType = top("/api/user/state-login", "password_type");
  const model = identityTag("DeviceName");
  // The read side of the writes nobody verified on this model, which says whether each can be offered
  if (model !== null) for (const path of experimentalProbePaths(model)) await probe(path);

  let lteBands: number[] | null = null;
  for (const leaf of leavesOf.get("/api/net/net-mode-list") ?? []) {
    if (leaf.path.toLowerCase() !== "ltebandlist.lteband.value") continue;
    const mask = decodeEntities(leaf.raw);
    // An entry that stands for every band (the reference project's LTE "ALL") names no band
    if (isAllBands64(mask)) continue;
    const bands = hexToBands(mask);
    if (bands) lteBands = [...new Set([...(lteBands ?? []), ...bands])].sort((a, b) => a - b);
  }

  const result: DeviceProbeResult = {
    identity: {
      model,
      marketingName: top("/api/device/basic_information", "spreadname_en") ?? top("/api/device/basicinformation", "spreadname_en"),
      softwareVersion: identityTag("SoftwareVersion"),
      webUiVersion: identityTag("WebUIVersion"),
      passwordType: passwordType !== null && /^\d{1,2}$/.test(passwordType) ? passwordType : null,
      loginScheme: session.loginScheme ?? "unknown",
      ecc: session.eccVerified,
      tokenFlow: session.tokenFlow ?? "unknown",
      detectedAtIso: opts.nowIso,
    },
    endpoints,
    lteBands,
    probedAtIso: opts.nowIso,
    origin: opts.origin,
    observations,
  };
  const hardware = top("/api/device/information", "Imei");
  if (hardware) probeHardware.set(result, hardware);
  return result;
}

/**
 * A new identification, with the earlier answer of each endpoint that gave none this time: a GET that
 * timed out says nothing about the router, so it does not close what the same model on the same firmware
 * showed before. Whatever the router did answer counts as it is now: an error code, or an answer without
 * the sign. Another model, firmware or interface starts over, and so does a router known to be another one.
 */
export function keepAnswers(probe: DeviceProbeResult, earlier: DeviceProbeResult | null): DeviceProbeResult {
  const build = ({ identity }: DeviceProbeResult) => JSON.stringify([identity.model, identity.softwareVersion, identity.variant ?? null]);
  if (!earlier || !probe.identity.model || !probe.identity.softwareVersion || build(probe) !== build(earlier)) return probe;
  const hardware = probeHardware.get(probe);
  const before = probeHardware.get(earlier);
  if (hardware && before && hardware !== before) return probe;
  const formats = new Map(probe.observations.map((o) => [o.path, o.format]));
  const silent = new Set(probe.endpoints.filter((e) => e.state === "unknown" && e.code === null && (formats.get(e.path) ?? null) === null).map((e) => e.path));
  // An empty device list (the router has just started) takes nothing back either
  if (listShowed(probe, "empty") && listShowed(earlier, "some")) silent.add(HOST_LIST);
  const answers = new Map(earlier.endpoints.filter((e) => e.state === "supported" && silent.has(e.path)).map((e) => [e.path, e]));
  if (answers.size === 0) return probe;
  const observed = new Map(earlier.observations.map((o) => [o.path, o]));
  const result: DeviceProbeResult = {
    ...probe,
    endpoints: probe.endpoints.map((e) => {
      const answer = answers.get(e.path);
      return answer ? { ...answer, kept: true } : e;
    }),
    observations: probe.observations.map((o) => (answers.has(o.path) ? (observed.get(o.path) ?? o) : o)),
    lteBands: answers.has("/api/net/net-mode-list") ? earlier.lteBands : probe.lteBands,
  };
  if (hardware) probeHardware.set(result, hardware);
  return result;
}

const ENDPOINT_STATES: ReadonlySet<string> = new Set<EndpointState>(["supported", "unsupported", "restricted", "unknown"]);
const LOGIN_SCHEMES: ReadonlySet<string> = new Set<LoginScheme>(["scram", "sha256", "sha256-unsalted", "base64", "unknown"]);
const TOKEN_FLOWS: ReadonlySet<string> = new Set<TokenFlow>(["webserver-token", "sestokinfo", "unknown"]);
const PROBE_PATHS: ReadonlySet<string> = new Set<string>([...DEVICE_PROBE_PATHS, ...EXPERIMENTAL_PROBE_PATHS]);
const FORMATS: ReadonlySet<string> = new Set<StructureKind>(["xml", "json", "text"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): boolean => typeof value === "string";
const isTextOrNull = (value: unknown): boolean => value === null || typeof value === "string";

/**
 * A stored probe (from `state.json`, written by this or another version) has the shape this version
 * reads; anything else is treated as "not identified yet" rather than served half-broken.
 */
export function isDeviceProbeResult(value: unknown): value is DeviceProbeResult {
  if (!isRecord(value) || !isRecord(value["identity"])) return false;
  const id = value["identity"];
  const identityOk =
    isTextOrNull(id["model"]) &&
    isTextOrNull(id["marketingName"]) &&
    isTextOrNull(id["softwareVersion"]) &&
    isTextOrNull(id["webUiVersion"]) &&
    isTextOrNull(id["passwordType"]) &&
    LOGIN_SCHEMES.has(String(id["loginScheme"])) &&
    typeof id["ecc"] === "boolean" &&
    TOKEN_FLOWS.has(String(id["tokenFlow"])) &&
    isText(id["detectedAtIso"]) &&
    (id["variant"] === undefined || (typeof id["variant"] === "string" && /^[a-z0-9-]{1,32}$/.test(id["variant"])));
  const endpoints = value["endpoints"];
  const endpointsOk =
    Array.isArray(endpoints) &&
    endpoints.every((e: unknown) => isRecord(e) && PROBE_PATHS.has(String(e["path"])) && ENDPOINT_STATES.has(String(e["state"])) && isTextOrNull(e["code"]));
  const bands = value["lteBands"];
  const bandsOk = bands === null || (Array.isArray(bands) && bands.every((b: unknown) => Number.isInteger(b)));
  const observations = value["observations"];
  const observationsOk =
    Array.isArray(observations) &&
    observations.every(
      (o: unknown) =>
        isRecord(o) &&
        PROBE_PATHS.has(String(o["path"])) &&
        (o["format"] === null || FORMATS.has(String(o["format"]))) &&
        typeof o["truncated"] === "boolean" &&
        Array.isArray(o["fields"]) &&
        o["fields"].every((f: unknown) => isRecord(f) && isText(f["tag"]) && isText(f["shape"]) && Number.isInteger(f["count"]) && (f["value"] === undefined || isText(f["value"])))
    );
  return identityOk && endpointsOk && bandsOk && observationsOk && isText(value["probedAtIso"]) && (value["origin"] === "startup" || value["origin"] === "connection-test");
}

/**
 * Whether the probe found what each write of the brand needs where nobody verified it, by the brand's
 * signs (`ROUTER_FAMILY_FACTS[family].probe`: HiLink's generic writes; a brand without signs gets none):
 * the endpoints and tags that must have answered, and any module switch that must be on.
 */
function signReader(probe: DeviceProbeResult): (sign: ProbeSign) => EndpointState {
  const answered = (path: string): boolean => probe.endpoints.some((e) => e.path === path && e.state === "supported");
  const has = ({ path, tags = [] }: ProbeAnswer): boolean => {
    const seen = new Set((probe.observations.find((o) => o.path === path)?.fields ?? []).map((f) => f.tag.toLowerCase()));
    return answered(path) && tags.every((tag) => seen.has(tag.toLowerCase()));
  };
  const holds = (sign: ProbeSign): boolean => (sign.all ?? []).every(has) && (sign.any === undefined || sign.any.some((answer) => has(answer) && (!answer.needsMenu || menuShows(sign)))) && (sign.lteBands !== true || (probe.lteBands?.length ?? 0) > 0);
  const config = probe.observations.find(o => o.path === "/config/global/config.xml");
  const menu = config?.fields.filter(field => field.tag.startsWith("security."));
  const menuShows = (sign: ProbeSign): boolean => {
    const field = menu?.find(item => item.tag === "security." + sign.menu);
    return config?.truncated === false && field?.count === 1 && field.value === "1";
  };
  return (sign: ProbeSign): EndpointState => {
    if (!holds(sign)) return "unknown";
    if (config?.truncated && (sign.menu || sign.enabledSwitch?.path === config.path)) return "unknown";
    if (sign.menu && menu?.length) {
      const field = menu.find(item => item.tag === "security." + sign.menu);
      if (field?.count !== 1 || field.value !== "1") return "unsupported";
    }
    const flag = sign.enabledSwitch;
    if (!flag) return "supported";
    if (!answered(flag.path)) return "unknown";
    const fields = probe.observations.find((o) => o.path === flag.path)?.fields.filter((f) => f.tag.toLowerCase() === flag.tag.toLowerCase());
    const field = fields?.length === 1 ? fields[0] : undefined;
    if (field?.count !== 1) return "unknown";
    if (field.value === "0") return "unsupported";
    return field.value === "1" ? "supported" : "unknown";
  };
}

export function lanSectionsOf(probe: DeviceProbeResult, family: RouterFamily): LanSection[] {
  const stateOf = signReader(probe);
  const signs = ROUTER_FAMILY_FACTS[family].lan ?? {};
  return (Object.keys(signs) as LanSection[]).filter(section => stateOf(signs[section]!) === "supported");
}

/**
 * The writes this probe leaves open whether the router has: renaming where the device list was empty,
 * and in a `stored` one (perhaps an earlier version's) those whose sign names an endpoint it never asked for.
 */
export function unaskedWrites(probe: DeviceProbeResult, family: RouterFamily, stored: boolean): WriteFeature[] {
  const noRows = listShowed(probe, "empty");
  const asked = new Set<string>(probe.endpoints.map((e) => e.path));
  return WRITE_FEATURES.filter((feature) => {
    const sign = ROUTER_FAMILY_FACTS[family].probe?.[feature];
    if (sign === undefined) return false;
    return (stored && signPaths(sign).some((path) => !asked.has(path))) || (noRows && (sign.all ?? []).some(needsNickname));
  });
}

function experimentalStates(probe: DeviceProbeResult, family: RouterFamily): Partial<Record<WriteFeature, EndpointState>> {
  const stateOf = signReader(probe);
  const states: Partial<Record<WriteFeature, EndpointState>> = {};
  for (const feature of WRITE_FEATURES) {
    const sign = ROUTER_FAMILY_FACTS[family].probe?.[feature];
    if (sign) states[feature] = stateOf(sign);
  }
  return states;
}

/**
 * What the probe says of each generic write that needs a sign, to explain the gate's answer (which goes
 * by `experimentalEvidence`): `supported`, `unsupported` only where the router said so (an endpoint it
 * answered as missing, a menu or module it keeps off, a device list whose records have no ID to name), else `unknown`: not enough was read to tell.
 */
export function experimentalVerdicts(probe: DeviceProbeResult, family: RouterFamily = "huawei"): Partial<Record<WriteFeature, EndpointState>> {
  const unnameable = listShowed(probe, "none");
  const missing = (answer: ProbeAnswer): boolean =>
    probe.endpoints.some((e) => e.path === answer.path && e.state === "unsupported") || (unnameable && needsNickname(answer));
  const states = experimentalStates(probe, family);
  for (const feature of WRITE_FEATURES) {
    const sign = ROUTER_FAMILY_FACTS[family].probe?.[feature];
    if (sign && states[feature] === "unknown" && ((sign.all ?? []).some(missing) || (sign.any?.length && sign.any.every(missing)))) states[feature] = "unsupported";
  }
  return states;
}

/**
 * The sides of `net/lock-freq` the probe found (`lte_info`, `nr_info` with their `lock_mode`): the
 * RATs a generic cell lock may name there, and with NR a 5G band lock too.
 */
export function lockFreqRatsOf(probe: DeviceProbeResult): Array<"LTE" | "NR"> {
  if (!probe.endpoints.some((e) => e.path === "/api/net/lock-freq" && e.state === "supported")) return [];
  const tags = new Set((probe.observations.find((o) => o.path === "/api/net/lock-freq")?.fields ?? []).map((f) => f.tag.toLowerCase()));
  // An N5368X keeps one 4G lock in plain fields instead
  if (!tags.has("lte_info.lock_mode") && !tags.has("nr_info.lock_mode") && ["enable", "freq", "band", "cellid"].every((tag) => tags.has(tag))) return ["LTE"];
  return (["LTE", "NR"] as const).filter((rat) => tags.has(`${rat === "LTE" ? "lte" : "nr"}_info.lock_mode`));
}

export function experimentalEvidence(probe: DeviceProbeResult, family: RouterFamily = "huawei"): Partial<Record<WriteFeature, boolean>> {
  return Object.fromEntries(Object.entries(experimentalStates(probe, family)).map(([feature, state]) => [feature, state === "supported"]));
}

/**
 * The profile as served: verification and features come from the verified list at read time, so an
 * upgrade that verifies a new build applies to a profile stored before it.
 */
export function deviceProfileOf(probe: DeviceProbeResult, family?: RouterFamily): DeviceProfile {
  const { identity } = probe;
  const model = identity.model ?? "";
  const brand = family ?? "huawei";
  const verifiedModel = isVerifiedModel(model);
  const states: Partial<Record<DeviceFeature, EndpointState>> = experimentalStates(probe, brand);
  const stateOf = signReader(probe);
  for (const section of ["upnpMappings", "routerLog"] as const) {
    const sign = ROUTER_FAMILY_FACTS[brand].lan?.[section];
    if (sign) states[section] = stateOf(sign);
  }
  const features = {} as Record<DeviceFeature, FeatureCapability>;
  for (const feature of DEVICE_FEATURES) {
    // What came after the verified model was verified (the status reads, the cellular settings) counts one by one
    if (verificationCovers(brand, model, feature)) features[feature] = { state: "supported", source: "verified" };
    else if (verifiedModel && states[feature] !== "supported" && isUnsupportedFeature(brand, model, feature)) features[feature] = { state: "unsupported", source: "none" };
    else {
      const state = states[feature] ?? "unknown";
      features[feature] = { state, source: state === "unknown" ? "none" : "probe" };
    }
  }
  return {
    identity: { ...identity },
    verification: deviceVerification(identity.model, identity.softwareVersion, family),
    capabilities: {
      probedAtIso: probe.probedAtIso,
      endpoints: probe.endpoints.map((e) => ({ ...e })),
      lteBands: probe.lteBands ? [...probe.lteBands] : null,
      features,
    },
    origin: probe.origin,
  };
}

// ── Router error counts ──────────────────────────────────────────────────────

export interface ApiErrorStat {
  method: "GET" | "POST";
  /** Without the query string. */
  path: string;
  code: string;
  count: number;
  lastAtIso: string;
}

export interface ApiErrorSnapshot {
  sinceIso: string;
  entries: ApiErrorStat[];
}

const MAX_ERROR_KEYS = 100;

/** Router error codes per method, endpoint and code since the daemon started (bounded, in memory). */
export class ApiErrorTally {
  readonly #now: () => number;
  readonly #sinceIso: string;
  readonly #stats = new Map<string, ApiErrorStat>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.#sinceIso = new Date(now()).toISOString();
  }

  record(method: string, apiPath: string, code: string): void {
    if (method !== "GET" && method !== "POST") return;
    const path = apiPath.split("?")[0] ?? "";
    if (!/^\/api\/[A-Za-z0-9_/-]{1,96}$/.test(path) || !isRouterErrorCode(code)) return;
    const key = `${method} ${path} ${code}`;
    const lastAtIso = new Date(this.#now()).toISOString();
    const known = this.#stats.get(key);
    if (known) {
      known.count += 1;
      known.lastAtIso = lastAtIso;
      return;
    }
    if (this.#stats.size >= MAX_ERROR_KEYS) return;
    this.#stats.set(key, { method, path, code, count: 1, lastAtIso });
  }

  snapshot(): ApiErrorSnapshot {
    const entries = [...this.#stats.values()]
      .map((stat) => ({ ...stat }))
      .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path) || a.code.localeCompare(b.code));
    return { sinceIso: this.#sinceIso, entries };
  }
}

// ── Report ───────────────────────────────────────────────────────────────────

export const DEVICE_REPORT_VERSION = 1;

export interface DeviceReportEndpoint extends EndpointProbe {
  format: StructureKind | null;
  fields: FieldShape[];
  truncated: boolean;
}

/** `GET /api/console/device-report`: structure, never values (allowlist aside). The user decides whether to share it. */
export interface DeviceReport {
  reportVersion: typeof DEVICE_REPORT_VERSION;
  fengsuiVersion: string;
  /** The build of that version: the first 9 digits of its commit, and when it was built (`null`: the build did not say). */
  build?: BuildInfo;
  generatedAtIso: string;
  verification: DeviceVerification;
  identity: DeviceIdentity | null;
  capabilities: { probedAtIso: string; lteBands: number[] | null; features: Record<DeviceFeature, FeatureCapability> } | null;
  endpoints: DeviceReportEndpoint[];
  apiErrors: ApiErrorSnapshot;
  /** What FengSui does with this router: writes allowed or locked, and per read section what it answered (states and router codes only). */
  access: DeviceReportAccess | null;
  /** Recent write results: each experimental write's endpoints, router code and read-back, never a value it wrote. */
  writes: DeviceReportWrite[];
  /**
   * Every feature, named and split into read or write as `VERIFIED_FEATURES` names them, with what this
   * router showed: an entry can be written from it (CONTRIBUTING.md says which results count).
   */
  checks: DeviceReportCheck[];
  /** The structure of the router's latest answer to each read FengSui makes anyway: paths and value shapes, no values. */
  answers: AnswerRecord[];
}

/**
 * `works`: a read that had data, or a write whose latest record read back as written; `failed`: the router
 * answered the read without it, or refused the latest write or read it back otherwise; `untested`: nothing
 * shows either yet.
 */
export type DeviceReportCheckResult = "works" | "failed" | "untested";

export interface DeviceReportCheck {
  feature: DeviceFeature;
  access: "read" | "write";
  result: DeviceReportCheckResult;
  /**
   * What the result rests on: a read's section state (`verified` / `available` / `unavailable` / `unknown`), a
   * write's latest read-back, `refused` when the router refused it; `null` with nothing to go on.
   */
  evidence: ReadState | ReadbackOutcome | "refused" | null;
}

/**
 * Each feature's result on this router, by what its record says it rests on: a read's section state, for
 * a status read whether the latest poll carried it (`statusReads`), for a write the latest one in the
 * write record.
 */
export function deviceReportChecks(
  access: Pick<DeviceReportAccess, "reads"> | null,
  writes: ReadonlyArray<Pick<WriteResultRecord, "feature" | "outcome" | "readback">>,
  statusReads: Partial<Record<StatusReadFeature, boolean>> = {},
  listData: Partial<Record<"neighbors" | "topology", boolean>> = {}
): DeviceReportCheck[] {
  return DEVICE_FEATURES.map((feature): DeviceReportCheck => {
    const record = featureRecord(feature);
    if (record.access === "read") {
      const where = record.read;
      if (where === "status") {
        // A poll without it says nothing either way (a router without a battery is not a failed read)
        const read = statusReads[feature as StatusReadFeature] === true;
        return { feature, access: "read", result: read ? "works" : "untested", evidence: read ? "available" : null };
      }
      const state = access?.reads[where]?.state ?? null;
      // A working endpoint can legitimately return an empty list. That does not verify its data.
      const hasData = (feature !== "neighbors" && feature !== "topology") || listData[feature] === true;
      const result = state === "unavailable" ? "failed" : hasData && (state === "verified" || state === "available") ? "works" : "untested";
      return { feature, access: "read", result, evidence: state };
    }
    const latest = writes.filter((write) => write.feature === feature).at(-1);
    if (!latest) return { feature, access: "write", result: "untested", evidence: null };
    if (latest.outcome === "failed") return { feature, access: "write", result: "failed", evidence: "refused" };
    // A write with nothing to read back counts once the router took it
    const result = latest.readback === "match" || latest.readback === "accepted" ? "works" : latest.readback === "mismatch" ? "failed" : "untested";
    return { feature, access: "write", result, evidence: latest.readback };
  });
}

/** One recent write result as the report carries it (`WriteResultRecord` without its internal id). */
export type DeviceReportWrite = Omit<WriteResultRecord, "id">;

export interface DeviceReportAccess {
  /** The brand the router connected as (FengSui settings → Router): with `identity.model`, what a `VERIFIED_FEATURES` entry names. */
  family?: RouterFamily;
  writes: WriteAccess;
  reads: Record<ReadSection, ReadCapability>;
  /** Per write feature, what it is on this router (verified, enabled, disabled, unsupported, not implemented). */
  features?: Record<WriteFeature, WriteFeatureState>;
  /** Per write feature, why it is in that state (fixed words, never a value from the router). */
  writeReasons?: Record<WriteFeature, WriteReason>;
  /** Per read section, when FengSui last read it since it started. A section left out was not read in that time. */
  readAtIso?: Partial<Record<ReadSection, string>>;
}

export function buildDeviceReport(input: {
  probe: DeviceProbeResult | null;
  apiErrors: ApiErrorSnapshot;
  fengsuiVersion: string;
  build?: BuildInfo;
  generatedAtIso: string;
  access?: (DeviceReportAccess & { model?: string | null }) | null;
  writes?: ReadonlyArray<WriteResultRecord>;
  /** Which status reads the latest poll carried (`statusReadsOf`). */
  statusReads?: Partial<Record<StatusReadFeature, boolean>>;
  /** Only presence, never the number or contents of cells or hosts. */
  listData?: Partial<Record<"neighbors" | "topology", boolean>>;
  /** What the connection's reads were answered with (`AnswerShapes.snapshot`). */
  answers?: ReadonlyArray<AnswerRecord>;
}): DeviceReport {
  const answers = [...(input.answers ?? [])];
  const apiErrors = { sinceIso: input.apiErrors.sinceIso, entries: input.apiErrors.entries.map((e) => ({ ...e })) };
  // Shortened: the report's second pass blanks 10 digits in a row, which a full commit can hold
  const build = input.build ? { build: { commit: input.build.commit?.slice(0, 9) ?? null, builtAtIso: input.build.builtAtIso } } : {};
  const base = { reportVersion: DEVICE_REPORT_VERSION, fengsuiVersion: input.fengsuiVersion, ...build, generatedAtIso: input.generatedAtIso } as const;
  const access: DeviceReportAccess | null = input.access
    ? {
        ...(input.access.family ? { family: input.access.family } : {}),
        writes: input.access.writes,
        reads: Object.fromEntries(Object.entries(input.access.reads).map(([section, read]) => [section, { state: read.state, code: read.code }])) as Record<ReadSection, ReadCapability>,
        ...(input.access.features ? { features: { ...input.access.features } } : {}),
        ...(input.access.writeReasons ? { writeReasons: { ...input.access.writeReasons } } : {}),
        ...(input.access.readAtIso ? { readAtIso: { ...input.access.readAtIso } } : {}),
      }
    : null;
  // The scheduler retains writes across router changes. Use the same model label it recorded.
  const model = input.probe ? inertText(input.probe.identity.model ?? "") : input.access?.model;
  const writes: DeviceReportWrite[] = (input.writes ?? [])
    .filter(write => model === undefined || (model !== "?" && write.model === model))
    .map(({ id: _id, ...result }) => ({
      ...result,
      endpoints: [...result.endpoints],
      // The written forms a write went through, with how each ended: what a reporter pastes so the form to send is known
      ...(result.forms ? { forms: result.forms.map((attempt) => ({ ...attempt })) } : {}),
    }));
  // A history export with no identity cannot establish that a feature works on this router.
  const checks = deviceReportChecks(access, model ? writes : [], input.statusReads, input.listData);
  if (!input.probe) return { ...base, verification: "unknown", identity: null, capabilities: null, endpoints: [], apiErrors, access, writes, checks, answers };
  const profile = deviceProfileOf(input.probe, input.access?.family);
  const observed = new Map(input.probe.observations.map((o) => [o.path, o]));
  return {
    ...base,
    verification: profile.verification,
    identity: profile.identity,
    capabilities: { probedAtIso: profile.capabilities.probedAtIso, lteBands: profile.capabilities.lteBands, features: profile.capabilities.features },
    endpoints: profile.capabilities.endpoints.map((endpoint) => {
      const observation = observed.get(endpoint.path);
      return {
        ...endpoint,
        format: observation?.format ?? null,
        fields: observation ? observation.fields.map((f) => ({ ...f })) : [],
        truncated: observation?.truncated ?? false,
      };
    }),
    apiErrors,
    access,
    writes,
    checks,
    answers,
  };
}

/** The status reads a telemetry snapshot carries (its `status` parts), for the report's `checks`. */
export function statusReadsOf(status: { battery: unknown; sim: unknown; airplaneMode: unknown } | null | undefined): Partial<Record<StatusReadFeature, boolean>> {
  if (!status) return {};
  return { battery: status.battery !== null, simCard: status.sim !== null, airplaneMode: status.airplaneMode !== null };
}
