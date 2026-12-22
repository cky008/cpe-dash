/**
 * Splits a router capture into candidate windows, one setting at a time, in recorded order. A window never
 * crosses a login, a logout, a login check or another origin, and every write in the file belongs to exactly one window:
 * extra writes and conflicting readings stay where they were and make their window unconfirmed.
 * Everything leaving this module is an item number, a position, a count or a fixed word.
 */
import { nicknameTargets } from "../src/protocols/hilink/host-identity.ts";
import { parseHostInfoJsonList } from "../src/protocols/hilink/parsers.ts";
import { parseReservations, parseSip, RESERVATIONS, DHCP_POOL, ROUTER_LOG, SIP_ALG, UPNP_MAPPINGS } from "../src/protocols/hilink/lan-settings.ts";
import { DOMAIN_FILTERS, IP_FILTERS, SECURITY_FEATURES } from "../src/protocols/hilink/network-rules.ts";
import { VIRTUAL_SERVERS } from "../src/protocols/hilink/port-forwarding.ts";
import { FIREWALL_FILTER, parseFirewallMacFilter, TIME_RULES, WIFI_FEATURES, WIFI_FILTER_READ, WIFI_FILTER_WRITE } from "../src/protocols/hilink/access-control.ts";
import { readTableXml, type TableNode } from "../src/protocols/hilink/table-xml.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";
import {
  COMPANIONS, diagnoseSecurityCapture, FIREWALL_SWITCH, HOST_LIST, LOCK_FREQ, NET_MODE, orderDifference, rateReadings, READERS, readLocks, readNetMode, type Readings,
  type Reminder, RENAME_HOST, type ReviewGap, textDifferences, type TextDifference,
} from "./check-security-readback.ts";
import type { HarRecord } from "./har-stream.ts";

interface Family {
  id: string;
  /** What a test of this address can be about. A checklist gives these its own numbers (`Labels`). */
  topics: readonly string[];
  read: string;
  write: string;
  /** The single-item check of check-security-readback.ts. */
  review?: string;
  /** Read for its presence only. The text can hold private data nobody needs here. */
  bodiless?: true;
}

export const FAMILIES: readonly Family[] = [
  { id: "nickname", topics: ["nickname"], read: HOST_LIST, write: RENAME_HOST, review: "nickname" },
  { id: "dhcp", topics: ["binding-current", "binding-new"], read: RESERVATIONS, write: RESERVATIONS, review: "dhcp" },
  { id: "firewall-mac", topics: ["firewall-wired", "firewall-wireless"], read: FIREWALL_FILTER, write: FIREWALL_FILTER, review: "firewall-mac" },
  { id: "wifi-mac", topics: ["wifi-list"], read: WIFI_FILTER_READ, write: WIFI_FILTER_WRITE },
  { id: "time-rule", topics: ["time-rule"], read: TIME_RULES, write: TIME_RULES },
  { id: "ip-deny", topics: ["ip-rules"], read: IP_FILTERS.deny, write: IP_FILTERS.deny, review: "ip-deny" },
  { id: "ip-allow", topics: ["ip-rules"], read: IP_FILTERS.allow, write: IP_FILTERS.allow },
  { id: "domain-deny", topics: ["domain-rules"], read: DOMAIN_FILTERS.deny, write: DOMAIN_FILTERS.deny, review: "domain-deny" },
  { id: "domain-allow", topics: ["domain-rules"], read: DOMAIN_FILTERS.allow, write: DOMAIN_FILTERS.allow },
  { id: "upnp-map", topics: ["upnp-map"], read: UPNP_MAPPINGS, write: UPNP_MAPPINGS },
  { id: "port-forward", topics: ["port-forward"], read: VIRTUAL_SERVERS, write: VIRTUAL_SERVERS, review: "port-forward" },
  { id: "sip", topics: ["sip-switch", "sip-port"], read: SIP_ALG, write: SIP_ALG, review: "sip" },
  { id: "router-log", topics: ["router-log"], read: ROUTER_LOG, write: ROUTER_LOG, bodiless: true },
  { id: "lock-freq", topics: ["lte-band", "nr-band", "lte-cell", "nr-cell"], read: LOCK_FREQ, write: LOCK_FREQ },
  { id: "net-mode", topics: ["lte-band", "network-mode"], read: NET_MODE, write: NET_MODE },
  { id: "operator", topics: ["operator"], read: "/api/net/current-plmn", write: "/api/net/register" },
  { id: "roaming", topics: ["roaming"], read: "/api/dialup/connection", write: "/api/dialup/connection" },
  { id: "upnp", topics: ["upnp"], read: "/api/security/upnp", write: "/api/security/upnp" },
  { id: "wifi7", topics: ["mlo", "dbho"], read: "/api/wlan/wlandbho", write: "/api/wlan/wlandbho" },
  { id: "antenna", topics: ["antenna"], read: "/api/device/antenna_set_type", write: "/api/device/antenna_set_type" },
  { id: "mobile-data", topics: ["mobile-data"], read: "/api/dialup/mobile-dataswitch", write: "/api/dialup/mobile-dataswitch" },
  { id: "reconnect", topics: ["reconnect"], read: "/api/net/reconnect", write: "/api/net/reconnect", bodiless: true },
  { id: "dial", topics: ["reconnect"], read: "/api/dialup/dial", write: "/api/dialup/dial", bodiless: true },
  // Not an item of its own. A write here during another window is a second change.
  { id: "firewall-switch", topics: [], read: FIREWALL_SWITCH, write: FIREWALL_SWITCH },
  { id: "dhcp-pool", topics: [], read: DHCP_POOL, write: DHCP_POOL },
  { id: "wifi-features", topics: [], read: WIFI_FEATURES, write: WIFI_FEATURES },
  { id: "security-options", topics: [], read: SECURITY_FEATURES, write: SECURITY_FEATURES },
];

/** Counted and looked at for its shape only. It opens no session and is no evidence for any item. */
export const TOPOLOGY = "/api/system/topology";
const STATE_LOGIN = "/api/user/state-login";
const SIGN_IN = new Set(["/api/user/login", "/api/user/authentication_login", "/api/user/challenge_login"]);
const SIGN_OUT = "/api/user/logout";
const BY_PATH = new Map<string, Family[]>();
for (const family of FAMILIES) {
  for (const path of new Set([family.read, family.write])) BY_PATH.set(path, [...(BY_PATH.get(path) ?? []), family]);
}
const BODIES = new Set([STATE_LOGIN, TOPOLOGY, ...FAMILIES.filter(f => !f.bodiless).flatMap(f => [f.read, f.write])]);
export const wantsBody = (path: string): boolean => BODIES.has(path);
export const isRouterPath = (path: string): boolean => BY_PATH.has(path) || path === STATE_LOGIN || path === SIGN_OUT || SIGN_IN.has(path);

/** Module names an unknown address is counted under. The address itself is never kept. */
const MODULES = ["user", "webserver", "security", "wlan", "lan", "dhcp", "net", "dialup", "device", "monitoring", "system", "timerule",
  "global", "sms", "pin", "ussd", "log", "ntwk", "diagnosis", "cradle", "language", "statistic", "vpn", "app", "online-update", "sntp", "redirection"];

/** The first part of an address outside /api, from this list only. */
const AREAS = ["config", "html", "js", "css", "lang", "language", "img", "images", "res", "fonts", "static", "lib", "common", "view", "assets"];
export type ModuleCounts = Record<string, number>;
function moduleOf(path: string): string {
  const [, area = "", module = ""] = path.split("/");
  if (area === "api") return MODULES.includes(module) ? module : "other-api";
  return AREAS.includes(area) ? area + "-files" : "outside-api";
}

export const MAX_STEPS = 48;
const MAX_WINDOWS = 400;
const SESSION_TEXT = 64 * 1024 * 1024;
const FAMILY_EVENTS = 5000;

/** The words of the single-item checks, and the index's own. */
export type Gap = ReviewGap
  | "crosses-login" // the change is in one session and the next write of this setting in another
  | "incomplete-file" // the file ends, or stops being readable, inside this window
  | "damaged-record" // a record in this window cannot be read: it could have been a write
  | "other-setting-written" // another setting this tool knows was written between the reading before the change and the one after the last write
  | "too-many-records"
  | "write-only" // this address has no reading at all
  | "no-single-check"; // complete, but there is no single-item check for this setting

type Outcome = "ok" | "unclear" | "refused" | "encrypted" | "no-text" | "oversized" | "undecodable" | "http-error" | "no-answer" | "other-method";
export interface Step { kind: "read" | "write" | "other"; outcome: Outcome; count: number }

export interface WindowSummary {
  id: string;
  family: string;
  items: string[];
  /** `readings`: the readings themselves tell the items apart. `candidates`: they do not. */
  itemBasis: "only-item" | "readings" | "candidates";
  session: number;
  /** Position of this window among the windows with writes of this setting, in the whole file. */
  round: number;
  roundInSession: number;
  first: number;
  last: number;
  writes: number;
  acceptedWrites: number;
  reads: number;
  statuses: Record<string, number>;
  steps: Step[];
  stepsCut: boolean;
  /** Readings that close the named window and open this one. They are one set of readings, not two. */
  sharedReadings: { window: string; readings: number } | null;
  /** The readings before the change, after it and after the second write. */
  phases: Array<"agree" | "conflict" | "unreadable" | "none">;
  before: boolean;
  after: boolean;
  afterSecondWrite: boolean;
  changeSeen: boolean | null;
  backToStart: boolean | null;
  sameTargetAsPrevious: boolean | null;
  /** The temporary binding back to the old address after a move to a new one, kept apart from the move itself. */
  auxiliary: boolean;
  /** Each reading as a letter, in order: A is the first one, equal text gets the same letter, W is a write, ? no reading. */
  pattern: string;
  /** The same with replies compared by what they say. Empty where no parser exists. It explains a conflict, it never settles one. */
  meaning: string;
  /** How readings with the same meaning differ as text. */
  textDifferences: TextDifference[];
  /** Radio locks only: the network mode and masks read before the first write and after the last one. */
  networkMode: "same" | "different" | "not-read" | null;
  /** Radio locks only: the fields of the network mode that moved around this window. Names from the list below. */
  networkModeFields: string[];
  /** Other settings that belong to a full reading of this one and were not read in this session. */
  missingReadings: string[];
  /** Never read `ready` without these. */
  reminders: Reminder[];
  unknownWritesInside: number;
  /** Anywhere between the first and the last reading of this window. */
  otherWritesInside: number;
  /** Between the last reading before the change and the first reading after the last write. */
  otherWritesDuringChange: number;
  otherSettings: string[];
  check: string | null;
  ready: boolean;
  gap: Gap | null;
}

export interface ReadOnlySummary {
  id: string;
  family: string;
  items: string[];
  session: number;
  first: number;
  last: number;
  unconfirmed: "reads-only";
  readings: Readings;
  /** Part of this record cannot be read, so it is never complete. */
  spoiled: boolean;
  otherWritesInside: number;
  /** Why the readings differ. Kinds only, and names from the lists in this file. */
  variation: Variation[];
  variedFields: string[];
}
export type Variation = "unreadable" | "spacing" | "field-order" | "row-order" | "field-and-row-order" | "fields-added-or-removed" | "values-changed" | "not-a-table";

export interface SessionCounts {
  /** 0: outside every session. */
  session: number;
  unknownReads: ModuleCounts;
  unknownWrites: ModuleCounts;
  topologyReads: number;
  topologyReadable: number;
  topologyHasChildren: boolean | null;
  /** Whether the readings of this session have the same nesting. Null with fewer than two. */
  topologyShape: "same" | "different" | null;
}
/** Against the previous session with a host list. Null for the first. `names` covers the devices both have. */
export interface NameCheck { session: number; devices: "same" | "different" | null; names: "same" | "different" | null }

interface Event { record: HarRecord; kind: Step["kind"]; outcome: Outcome; key: string }
interface Draft { shared: { window: string; readings: number } | null; family: Family; session: number; events: Event[]; overflow: boolean; hosts: Hosts }
interface Hosts { list: Map<string, { ip: string; medium: "wired" | "wireless" | "unknown" }> }

const OPEN_HOSTS = (): Hosts => ({ list: new Map() });

export interface IndexCounts {
  records: number;
  methods: Record<string, number>;
  statuses: Record<string, number>;
  damaged: number;
  otherOriginRecords: number;
  knownRecords: number;
  unknownReads: number;
  unknownWrites: number;
  unknownWritesByModule: ModuleCounts;
  unknownReadsByModule: ModuleCounts;
  signIns: number;
  signOuts: number;
  stateChecks: Record<"signed-in" | "signed-out" | "unreadable", number>;
  originChanges: number;
  sessions: number;
}

export interface FamilyCounts { reads: number; writes: number; readOnlyWindows: number; steadyReadOnlyWindows: number }

const bump = (counts: Record<string, number>, key: string): void => { counts[key] = (counts[key] ?? 0) + 1; };
const statusClass = (status: number): string => status ? String(status)[0] + "xx" : "none";
const isHex = (text: string): boolean => text.length >= 64 && /^[0-9a-f]+$/i.test(text);

function outcomeOf(record: HarRecord, kind: Step["kind"], family: Family): Outcome {
  if (kind === "other") return "other-method";
  if (!record.status) return "no-answer";
  if (record.status !== 200) return "http-error";
  if (family.bodiless) return "unclear";
  if (record.body === "absent" || record.body === "skipped") return "no-text";
  if (record.body !== "ok") return record.body;
  const text = record.text.trim();
  if (isHex(text)) return "encrypted";
  if (/^(?:<\?xml[^>]{0,120}\?>\s*)?<error>/i.test(text)) return "refused";
  if (kind === "write") return getXmlTag(text, "response") === "OK" ? "ok" : "unclear";
  if (readTableXml(text)) return "ok";
  try { return typeof JSON.parse(text) === "object" ? "ok" : "unclear"; } catch { return "unclear"; }
}

function readHosts(text: string): Hosts["list"] {
  const list: Hosts["list"] = new Map();
  for (const host of parseHostInfoJsonList(text) ?? []) {
    const medium = host.medium.startsWith("WIFI") ? "wireless" : host.medium.startsWith("LAN") ? "wired" : "unknown";
    list.set(host.macAddress.toUpperCase().replaceAll("-", ":"), { ip: host.ipv4Address, medium });
  }
  return list;
}

/** The names of a checklist for a set of topics. Without a checklist a topic is its own name. */
export type Labels = (topics: readonly string[]) => string[];

export class HarIndexer {
  #labels: Labels;
  readonly counts: IndexCounts = {
    records: 0, methods: {}, statuses: {}, damaged: 0, otherOriginRecords: 0, knownRecords: 0, unknownReads: 0, unknownWrites: 0,
    unknownWritesByModule: {}, unknownReadsByModule: {}, signIns: 0, signOuts: 0, stateChecks: { "signed-in": 0, "signed-out": 0, unreadable: 0 }, originChanges: 0, sessions: 0,
  };
  readonly families = new Map<string, FamilyCounts>();
  readonly windows: WindowSummary[] = [];
  windowsCut = 0;
  readonly readOnly: ReadOnlySummary[] = [];
  readOnlyCut = 0;
  /** Companion settings that are no item of their own. */
  readonly support: ReadOnlySummary[] = [];
  readonly sessions: SessionCounts[] = [];
  readonly nameChecks: NameCheck[] = [];
  #lastNames: Map<string, string> | null = null;
  #shapes = new Map<number, string>();
  #origin = "";
  #session = 0;
  #live = false;
  #open = new Map<string, Draft>();
  #hosts = OPEN_HOSTS();
  #text = 0;
  // Positions of anything that can spoil a window it falls into
  #damaged: number[] = [];
  #unknownWrites: number[] = [];
  #knownWrites: Array<{ seq: number; family: string }> = [];
  #rounds = new Map<string, number>();
  #sessionRounds = new Map<string, number>();
  #lastTarget = new Map<string, { mac: string; ip: string; held: string }>();
  #lastWritten = new Map<string, WindowSummary>();

  constructor(labels: Labels = topics => [...topics]) { this.#labels = labels; }

  add(record: HarRecord): void {
    const counts = this.counts;
    counts.records++;
    bump(counts.methods, ["GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD"].includes(record.method) ? record.method : "other");
    bump(counts.statuses, statusClass(record.status));
    if (record.damaged) {
      counts.damaged++;
      this.#damaged.push(record.seq);
      return;
    }
    const writes = record.method !== "GET" && record.method !== "HEAD" && record.method !== "OPTIONS";
    if (!isRouterPath(record.path)) {
      if (this.#origin && record.origin !== this.#origin) counts.otherOriginRecords++;
      else {
        const module = moduleOf(record.path);
        const place = this.#place();
        if (record.path === TOPOLOGY && record.method === "GET") this.#topology(record, place);
        else if (!writes) {
          counts.unknownReads++;
          bump(counts.unknownReadsByModule, module);
          bump(place.unknownReads, module);
        } else {
          counts.unknownWrites++;
          this.#unknownWrites.push(record.seq);
          bump(counts.unknownWritesByModule, module);
          bump(place.unknownWrites, module);
        }
      }
      return;
    }
    counts.knownRecords++;
    if (this.#origin && record.origin !== this.#origin) {
      counts.originChanges++;
      this.#boundary();
    }
    this.#origin = record.origin;
    if (SIGN_IN.has(record.path) || record.path === SIGN_OUT) {
      counts[record.path === SIGN_OUT ? "signOuts" : "signIns"]++;
      this.#boundary();
      return;
    }
    if (record.path === STATE_LOGIN) {
      const value = record.status === 200 && record.body === "ok" ? getXmlTag(record.text, "State")?.trim() : undefined;
      const state = value === "0" ? "signed-in" : value === "-1" ? "signed-out" : "unreadable";
      counts.stateChecks[state]++;
      // Every check splits, even one that says "signed in": who signed in before it is not known
      this.#boundary();
      return;
    }
    if (!this.#live) {
      this.#live = true;
      this.#session++;
      counts.sessions++;
    }
    for (const family of BY_PATH.get(record.path) ?? []) this.#event(family, record, writes);
    if (record.path === HOST_LIST && record.status === 200 && record.body === "ok") this.#hosts = { list: readHosts(record.text) };
  }

  /** Between two sessions a record belongs to neither: session 0. */
  #place(): SessionCounts {
    const session = this.#live ? this.#session : 0;
    let place = this.sessions.find(s => s.session === session);
    if (!place) {
      place = { session, unknownReads: {}, unknownWrites: {}, topologyReads: 0, topologyReadable: 0, topologyHasChildren: null, topologyShape: null };
      this.sessions.push(place);
    }
    return place;
  }

  #topology(record: HarRecord, place: SessionCounts): void {
    place.topologyReads++;
    const shape = record.status === 200 && record.body === "ok" ? topologyShape(record.text) : null;
    if (!shape) return;
    place.topologyReadable++;
    place.topologyHasChildren = !!place.topologyHasChildren || shape.children;
    const first = this.#shapes.get(place.session);
    if (first === undefined) this.#shapes.set(place.session, shape.text);
    else if (place.topologyShape !== "different") place.topologyShape = first === shape.text ? "same" : "different";
  }

  /** Each session's names against those of the session before it. Rows are matched by address in memory. */
  #names(draft: Draft): void {
    const text = draft.events.find(e => e.key)?.record.text;
    const now = text === undefined ? null : new Map([...nicknameTargets(text)].map(([mac, host]) => [mac, host.actual]));
    if (!now?.size || this.nameChecks.some(c => c.session === draft.session)) return;
    const before = this.#lastNames;
    const shared = [...now.keys()].filter(mac => before?.has(mac));
    this.nameChecks.push({ session: draft.session, devices: before === null ? null : shared.length === now.size && now.size === before.size ? "same" : "different",
      names: before === null || !shared.length ? null : shared.every(mac => before.get(mac) === now.get(mac)) ? "same" : "different" });
    this.#lastNames = now;
  }

  finish(complete: boolean): void {
    this.#boundary(!complete);
  }

  #event(family: Family, record: HarRecord, writes: boolean): void {
    const tally = this.families.get(family.id) ?? { reads: 0, writes: 0, readOnlyWindows: 0, steadyReadOnlyWindows: 0 };
    this.families.set(family.id, tally);
    const kind = record.method === "GET" && record.path === family.read ? "read"
      : record.method === "POST" && record.path === family.write ? "write" : "other";
    if (writes) {
      tally.writes++;
      this.#knownWrites.push({ seq: record.seq, family: family.id });
    } else tally.reads++;
    const outcome = outcomeOf(record, kind, family);
    let draft = this.#open.get(family.id);
    if (!draft) {
      draft = { shared: null, family, session: this.#session, events: [], overflow: false, hosts: this.#hosts };
      this.#open.set(family.id, draft);
    }
    if (writes && this.#returned(draft)) {
      // The readings that closed one round are the starting point of the next
      const lastWrite = draft.events.findLastIndex(e => e.kind !== "read");
      const tail = draft.events.slice(lastWrite + 1);
      this.#settle(draft);
      draft = { shared: { window: this.windows.at(-1)?.id ?? "", readings: tail.length }, family, session: this.#session, events: tail, overflow: false, hosts: this.#hosts };
      this.#open.set(family.id, draft);
    }
    if (writes && !draft.events.some(e => e.kind !== "read")) draft.hosts = this.#hosts;
    if (draft.events.length >= FAMILY_EVENTS || this.#text + record.text.length > SESSION_TEXT) {
      draft.overflow = true;
      const lastEvent = draft.events.at(-1);
      if (lastEvent && !writes) return;
      draft.events.push({ record: { ...record, text: "" }, kind, outcome: "oversized", key: "" });
      return;
    }
    // Equal texts share one string, so a page left open for hours costs little
    const previous = draft.events.findLast(e => e.kind === "read")?.record.text;
    const kept = kind === "read" && previous === record.text ? { ...record, text: previous } : record;
    if (kept === record) this.#text += record.text.length;
    draft.events.push({ record: kept, kind, outcome, key: kind === "read" && outcome === "ok" ? readingKey(family, record.text) : "" });
  }

  /** A round ends only where a change was read back and the starting value was read again afterwards. */
  #returned(draft: Draft): boolean {
    const lastWrite = draft.events.findLastIndex(e => e.kind !== "read");
    const start = draft.events[0];
    if (lastWrite < 1 || !start || start.kind !== "read" || !start.key) return false;
    const tail = draft.events.slice(lastWrite + 1);
    return tail.length > 0 && tail.every(e => e.key === start.key) &&
      draft.events.some(e => e.kind === "read" && e.key !== "" && e.key !== start.key);
  }

  #boundary(broken = false): void {
    for (const draft of this.#open.values()) this.#settle(draft, broken);
    this.#modeInSession();
    this.#open.clear();
    this.#sessionRounds.clear();
    this.#hosts = OPEN_HOSTS();
    this.#text = 0;
    this.#live = false;
    // Every open window is settled: what lies before this point can no longer fall into one
    this.#damaged = [];
    this.#unknownWrites = [];
    this.#knownWrites = [];
  }

  #networkMode(firstWrite: number, lastWrite: number): "same" | "different" | "not-read" {
    const reads = this.#open.get("net-mode")?.events.filter(e => e.kind === "read" && e.key) ?? [];
    const before = reads.findLast(e => e.record.seq < firstWrite)?.record.text;
    const after = reads.find(e => e.record.seq > lastWrite)?.record.text;
    const reader = READERS.get("net-mode");
    if (!reader || before === undefined || after === undefined || !reader.readable(before) || !reader.readable(after)) return "not-read";
    return reader.alike(before, after) ? "same" : "different";
  }

  /** Fields that read differently between the first and the last write than before them. */
  #modeBetween(firstWrite: number, lastWrite: number): string[] {
    const reads = this.#open.get("net-mode")?.events.filter(e => e.kind === "read" && e.key) ?? [];
    const before = reads.findLast(e => e.record.seq < firstWrite)?.record.text;
    if (before === undefined) return [];
    return fieldsMoved(before, reads.filter(e => e.record.seq > firstWrite && e.record.seq < lastWrite).map(e => e.record.text));
  }

  #modeInSession(): void {
    const texts = this.#open.get("net-mode")?.events.filter(e => e.kind === "read" && e.key).map(e => e.record.text) ?? [];
    const moved = fieldsMoved(texts[0] ?? "", texts);
    if (!moved.length) return;
    for (const window of this.windows.filter(w => w.family === "lock-freq" && w.session === this.#session && !w.networkModeFields.length)) {
      window.networkModeFields = moved;
      window.reminders.push("network-mode-varied-in-session");
    }
  }

  #missing(family: Family): string[] {
    const seen = (path: string) => [...this.#open.values()].some(d => d.family.read === path && d.events.some(e => e.kind === "read" && e.key));
    return (COMPANIONS[family.id] ?? []).filter(([, path]) => !seen(path)).map(([label]) => label);
  }

  /** A record that only shows how a setting stood. It gets its own list and never counts as a change or a restoration. */
  #readOnly(draft: Draft, broken: boolean): void {
    const { family, events } = draft;
    if (family.bodiless) return;
    const list = family.topics.length ? this.readOnly : this.support;
    if (list.length >= MAX_WINDOWS) { this.readOnlyCut++; return; }
    const reader = READERS.get(family.id);
    const first = events[0]?.record.seq ?? 0;
    const last = events.at(-1)?.record.seq ?? 0;
    const inside = (seq: number) => seq > first && (broken || seq < last);
    const readings = rateReadings(events.map(e => e.key), key => key !== "" && (!reader || reader.readable(key)), this.#missing(family));
    const spoiled = broken || draft.overflow || this.#damaged.some(inside) || events.some(e => e.kind !== "read");
    if (family.id === "nickname") this.#names(draft);
    list.push({ id: (list === this.readOnly ? "R" : "S") + String(list.length + 1).padStart(3, "0"), family: family.id, items: this.#labels(family.topics), session: draft.session,
      first, last, unconfirmed: "reads-only", readings: spoiled ? { ...readings, complete: false } : readings, spoiled, ...variationOf(events),
      otherWritesInside: this.#knownWrites.filter(w => inside(w.seq)).length + this.#unknownWrites.filter(inside).length });
  }

  #settle(draft: Draft, broken = false): void {
    const { family, events } = draft;
    const writes = events.filter(e => e.kind !== "read");
    const reads = events.filter(e => e.kind === "read");
    const tally = this.families.get(family.id);
    const first = events[0]?.record.seq ?? 0;
    const last = events.at(-1)?.record.seq ?? 0;
    const inside = (seq: number) => seq > first && (broken || seq < last);
    if (!writes.length) {
      if (tally) {
        tally.readOnlyWindows++;
        if (reads.length && reads.every(e => e.key && e.key === reads[0]?.key)) tally.steadyReadOnlyWindows++;
      }
      this.#readOnly(draft, broken);
      return;
    }
    if (this.windows.length >= MAX_WINDOWS) { this.windowsCut++; return; }

    const phases: string[][] = [[]];
    for (const event of events) {
      if (event.kind === "read") phases.at(-1)?.push(event.key);
      else phases.push([]);
    }
    const value = (index: number): string => {
      const keys = phases[index];
      return keys?.length && keys.every(key => key && key === keys[0]) ? keys[0] ?? "" : "";
    };
    const before = value(0);
    const after = value(1);
    const restored = value(2);
    const target = pickTarget(draft, events);
    const previous = this.#lastTarget.get(family.id);
    const round = (this.#rounds.get(family.id) ?? 0) + 1;
    const roundInSession = (this.#sessionRounds.get(family.id) ?? 0) + 1;
    this.#rounds.set(family.id, round);
    this.#sessionRounds.set(family.id, roundInSession);
    const chosen = pickItems(family, target, previous, events);
    if (target?.mac) this.#lastTarget.set(family.id, target);

    // One request can serve two settings (HostInfo). Only a write to a different address is a second change
    const others = this.#knownWrites.filter(w => w.family !== family.id && inside(w.seq));
    const from = events.slice(0, events.findIndex(e => e.kind !== "read")).at(-1)?.record.seq ?? first;
    const to = events.slice(events.findLastIndex(e => e.kind !== "read") + 1)[0]?.record.seq ?? last;
    const duringChange = others.filter(w => w.seq > from && w.seq < to).length;
    // A 4G mask says nothing about 5G: that side is only in the readings of the locks
    const beside = family.id === "net-mode" ? this.#open.get("lock-freq")?.events.filter(e => e.kind === "read" && e.record.seq > first && e.record.seq < last) ?? [] : [];
    const har = { log: { entries: [...events, ...beside].sort((a, b) => a.record.seq - b.record.seq).map(e => ({ request: { method: e.record.method, url: e.record.origin + e.record.path },
      response: { status: e.record.status, content: e.record.body === "ok" ? { text: e.record.text } : {} } })) } };
    const networkMode = family.id === "lock-freq" ? this.#networkMode(writes[0]?.record.seq ?? 0, writes.at(-1)?.record.seq ?? 0) : null;
    const networkModeFields = family.id === "lock-freq" ? this.#modeBetween(writes[0]?.record.seq ?? 0, writes.at(-1)?.record.seq ?? 0) : [];
    const check = family.id === "lock-freq" ? chosen.check : family.id === "net-mode" ? chosen.check : family.review ?? null;
    const gap = ((): Gap | null => {
      if (draft.overflow) return "too-many-records";
      if (broken) return "incomplete-file";
      if (this.#damaged.some(inside)) return "damaged-record";
      if (duringChange) return "other-setting-written";
      if (writes.length > 2) return "extra-write";
      if (family.bodiless) return "write-only";
      if (check) {
        const oversized = events.some(e => e.outcome === "oversized");
        const result = diagnoseSecurityCapture(check, har);
        // The lock is back, the masks or the mode are not: that is no restoration
        if (!("unconfirmed" in result)) return networkMode === "different" ? "other-setting-changed" : null;
        return result.unconfirmed === "missing-body" && oversized ? "oversized-body" : result.unconfirmed;
      }
      return generalGap(events, writes, phases, before, after, restored) ?? "no-single-check";
    })();
    const reader = READERS.get(family.id);
    const unknownInside = this.#unknownWrites.filter(inside).length;
    const reminders: Reminder[] = [...(others.length ? ["other-settings-written-in-window" as const] : []),
      ...(unknownInside ? ["unknown-writes-in-window" as const] : []), ...(networkMode === "not-read" ? ["network-mode-not-read" as const] : []),
      ...(networkModeFields.length ? ["network-mode-varied-between-writes" as const] : [])];
    const statuses: Record<string, number> = {};
    for (const event of events) bump(statuses, statusClass(event.record.status));
    const steps: Step[] = [];
    for (const { kind, outcome } of events) {
      const step = steps.at(-1);
      if (step?.kind === kind && step.outcome === outcome) step.count++;
      else steps.push({ kind, outcome, count: 1 });
    }
    const summary: WindowSummary = {
      id: "W" + String(this.windows.length + 1).padStart(3, "0"), family: family.id, items: this.#labels(chosen.items), itemBasis: chosen.basis,
      session: draft.session, round, roundInSession, first, last, writes: writes.length,
      acceptedWrites: writes.filter(e => e.outcome === "ok").length, reads: reads.length, statuses,
      steps: steps.slice(0, MAX_STEPS), stepsCut: steps.length > MAX_STEPS,
      sharedReadings: draft.shared,
      phases: [0, 1, 2].map(i => !phases[i]?.length ? "none" : value(i) ? "agree" : phases[i].some(key => !key) ? "unreadable" : "conflict"),
      before: !!before, after: !!after, afterSecondWrite: !!restored,
      changeSeen: before && after ? before !== after : null,
      backToStart: before && restored ? before === restored : null,
      sameTargetAsPrevious: target?.mac && previous ? target.mac === previous.mac : null,
      auxiliary: chosen.auxiliary,
      unknownWritesInside: unknownInside, otherWritesInside: others.length,
      otherWritesDuringChange: duringChange, otherSettings: [...new Set(others.map(w => w.family))].sort(),
      pattern: letters(events, () => false, e => e.key),
      meaning: reader ? letters(events, reader.alike, e => e.key && reader.readable(e.record.text) ? e.record.text : "") : "",
      textDifferences: reader ? textDifferences(events.filter(e => e.key).map(e => e.record.text), reader.alike) : [],
      networkMode, networkModeFields, reminders, missingReadings: this.#missing(family),
      check, ready: check !== null && gap === null, gap,
    };
    // The restoration this window lacks may be the first write of a later session: say so, never join them
    const earlier = this.#lastWritten.get(family.id);
    if (earlier && earlier.session !== summary.session && earlier.writes === 1 &&
        (earlier.gap === "missing-restoration" || earlier.gap === "missing-after")) {
      earlier.gap = "crosses-login";
      if (summary.writes === 1 && summary.gap === "missing-restoration") summary.gap = "crosses-login";
    }
    this.#lastWritten.set(family.id, summary);
    this.windows.push(summary);
  }
}

/** Field names this file may print. Any other field is "other-field". */
const NAMED_FIELDS = new Set(["DhcpIPAddress", "DhcpLanNetmask", "DhcpStatus", "DhcpStartIPAddress", "DhcpEndIPAddress", "DhcpLeaseTime", "DnsStatus", "PrimaryDns",
  "SecondaryDns", "FirewallMainSwitch", "FirewallIPFilterSwitch", "FirewallWanPortPingSwitch", "firewallmacfilterswitch", "firewallurlfilterswitch", "NetworkMode", "NetworkBand", "LTEBand", "networkOption", "LTEBandOption"]);

/** Every leaf by its place, so a value that moved with its row is not taken for a new one. */
function leaves(node: TableNode, at = "", out = new Map<string, string>()): Map<string, string> {
  const seen = new Map<string, number>();
  for (const child of node.children) {
    const nth = seen.get(child.tag) ?? 0;
    seen.set(child.tag, nth + 1);
    leaves(child, at + "/" + child.tag + "#" + nth, out);
  }
  if (!node.children.length) out.set(at, node.text);
  return out;
}

function fieldsMoved(first: string, texts: readonly string[]): string[] {
  const moved = new Set<string>();
  const start = readTableXml(first);
  if (start) for (const text of new Set(texts)) {
    const now = readTableXml(text);
    if (now) for (const { name } of fieldChanges(start, now)) moved.add(name);
  }
  return [...moved].sort();
}

function fieldChanges(a: TableNode, b: TableNode): Array<{ name: string; missing: boolean }> {
  const [old, now] = [leaves(a), leaves(b)];
  return [...new Set([...old.keys(), ...now.keys()])].filter(at => old.get(at) !== now.get(at)).map(at => {
    const tag = at.slice(at.lastIndexOf("/") + 1).replace(/#\d+$/, "");
    return { name: NAMED_FIELDS.has(tag) ? tag : "other-field", missing: !old.has(at) || !now.has(at) };
  });
}

function variationOf(events: Event[]): { variation: Variation[]; variedFields: string[] } {
  const variation = new Set<Variation>();
  const varied = new Set<string>();
  const texts = [...new Set(events.filter(e => e.key).map(e => e.record.text))];
  if (events.some(e => !e.key)) variation.add("unreadable");
  const first = texts[0];
  if (new Set(events.map(e => e.key)).size > 1) for (const text of texts.slice(1)) {
    const order = orderDifference(first ?? "", text);
    const [a, b] = [readTableXml(first ?? ""), readTableXml(text)];
    if (order === "spacing" || order === "field-order" || order === "row-order" || order === "field-and-row-order") variation.add(order);
    else if (!a || !b) variation.add("not-a-table");
    else for (const { name, missing } of fieldChanges(a, b)) {
      variation.add(missing ? "fields-added-or-removed" : "values-changed");
      varied.add(name);
    }
  }
  return { variation: [...variation].sort(), variedFields: [...varied].sort() };
}

/** Nesting only: how many entries each level has. */
function topologyShape(text: string): { text: string; children: boolean } | null {
  let nodes: unknown;
  try { nodes = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(nodes)) return null;
  let children = false;
  const shape = (list: unknown[], depth: number): string => "[" + list.map(node => {
    const inner = node && typeof node === "object" ? (node as Record<string, unknown>)["ConnectedDevices"] : null;
    if (!Array.isArray(inner) || !inner.length || depth > 8) return "";
    children = true;
    return shape(inner, depth + 1);
  }).sort().join(",") + "]";
  return { text: shape(nodes, 0), children };
}

/** Host lists change all the time. For a change of name only identities and names count, as in the check itself. */
function readingKey(family: Family, text: string): string {
  if (family.id !== "nickname") return text;
  try {
    const rows = JSON.parse(text) as unknown;
    if (!Array.isArray(rows) || !rows.length) return "";
    return JSON.stringify(rows.map(row => {
      const host = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
      return JSON.stringify([host["MACAddress"], host["ID"], host["HostName"] ?? "", host["ActualName"]]);
    }).sort());
  } catch { return ""; }
}

/** 22 different readings are more than any real test makes. The rest share a sign that says only "another one". */
function letters(events: Event[], alike: (a: string, b: string) => boolean, key: (event: Event) => string): string {
  const seen: string[] = [];
  return events.slice(0, 120).map(event => {
    if (event.kind !== "read") return event.kind === "write" ? "W" : "X";
    const value = key(event);
    if (!value) return "?";
    let at = seen.findIndex(other => other === value || alike(other, value));
    if (at < 0) at = seen.push(value) - 1;
    return "ABCDEFGHIJKLMNOPQRSTUV"[at] ?? "+";
  }).join("") + (events.length > 120 ? "…" : "");
}

/** The same order of questions as the single-item checks, for settings that have none. */
function generalGap(events: Event[], writes: Event[], phases: string[][], before: string, after: string, restored: string): Gap | null {
  const bad = events.find(e => e.outcome !== "ok");
  if (bad) {
    switch (bad.outcome) {
      case "encrypted": return "encrypted-body";
      case "no-text": return "missing-body";
      case "oversized": return "oversized-body";
      case "http-error": case "no-answer": return "failed-response";
      case "other-method": return "unexpected-method";
      case "refused": case "unclear": case "undecodable": case "ok":
        return bad.kind === "write" ? "write-not-accepted" : "unsupported-fields";
    }
  }
  if (!phases[0]?.length) return "missing-before";
  if (!phases[1]?.length) return "missing-after";
  if (phases.some(keys => keys.length && keys.some(key => key !== keys[0]))) return "conflicting-readings";
  if (writes.length === 1) return "missing-restoration";
  if (!phases[2]?.length) return "missing-restored-reading";
  return before && after && restored ? null : "unsupported-fields";
}

interface Target { mac: string; ip: string; held: string; medium: "wired" | "wireless" | "unknown" }

/** The one row the first write added. Used in memory to tell the topics apart, never written out. */
function pickTarget(draft: Draft, events: Event[]): Target | null {
  const firstWrite = events.findIndex(e => e.kind !== "read");
  const before = events.slice(0, firstWrite).findLast(e => e.key)?.record.text;
  const after = events.slice(firstWrite + 1).find(e => e.key)?.record.text;
  if (before === undefined || after === undefined) return null;
  const rows = (text: string): Array<{ mac: string; ip: string }> | null => {
    if (draft.family.id === "dhcp") return parseReservations(text)?.map(r => ({ mac: r.macAddress, ip: r.ipAddress })) ?? null;
    if (draft.family.id === "firewall-mac") return parseFirewallMacFilter(text)?.entries.map(e => ({ mac: e.macAddress, ip: "" })) ?? null;
    return null;
  };
  const old = rows(before);
  const added = rows(after)?.filter(row => !old?.some(o => o.mac === row.mac && o.ip === row.ip)) ?? [];
  const row = added[0];
  if (!old || !row || added.length !== 1) return null;
  const host = draft.hosts.list.get(row.mac);
  return { ...row, held: host?.ip ?? "", medium: host?.medium ?? "unknown" };
}

function pickItems(family: Family, target: Target | null, previous: { mac: string; ip: string; held: string } | undefined, events: Event[]):
{ items: string[]; basis: WindowSummary["itemBasis"]; auxiliary: boolean; check: string | null } {
  const result = (items: readonly string[], basis: WindowSummary["itemBasis"], check: string | null = null, auxiliary = false) =>
    ({ items: [...items], basis, auxiliary, check });
  if (family.topics.length < 2) return result(family.topics, "only-item");
  const readings = [...new Set(events.filter(e => e.key).map(e => e.record.text))];
  const start = readings[0];
  const other = readings[1];
  if (family.id === "dhcp" && target) {
    // Back to the address held before the previous window moved it: the extra binding of a move
    if (previous && previous.mac === target.mac && previous.held && previous.ip !== previous.held && target.ip === previous.held) return result(["binding-new"], "readings", null, true);
    if (target.held) return result([target.held === target.ip ? "binding-current" : "binding-new"], "readings");
  }
  if (family.id === "firewall-mac" && target && target.medium !== "unknown") return result([target.medium === "wired" ? "firewall-wired" : "firewall-wireless"], "readings");
  if (start !== undefined && other !== undefined) {
    if (family.id === "sip") {
      const a = parseSip(start), b = parseSip(other);
      if (a && b && (a.enabled === b.enabled) !== (a.port === b.port)) return result([a.enabled === b.enabled ? "sip-port" : "sip-switch"], "readings");
    }
    if (family.id === "wifi7") {
      const pick = (text: string) => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; } };
      const a = pick(start), b = pick(other);
      if ((a["MloEnable"] === b["MloEnable"]) !== (a["DbhoEnable"] === b["DbhoEnable"])) return result([a["MloEnable"] === b["MloEnable"] ? "dbho" : "mlo"], "readings");
    }
    if (family.id === "net-mode") {
      const a = readNetMode(start), b = readNetMode(other);
      if (a && b && a.rest === b.rest) return result(["lte-band"], "readings", "lte-band");
      if (a && b) return result(["network-mode"], "readings");
    }
    if (family.id === "lock-freq") {
      const a = readLocks(start), b = readLocks(other);
      if (a && b) {
        const lte = JSON.stringify(a.lte) !== JSON.stringify(b.lte);
        const nr = JSON.stringify(a.nr) !== JSON.stringify(b.nr);
        const mode = lte ? b.lte.mode : b.nr.mode;
        if (lte !== nr && mode === "3") return lte ? result(["lte-band"], "readings", "lte-band") : result(["nr-band"], "readings", "nr-band");
        if (lte !== nr && mode === "2") return lte ? result(["lte-cell"], "readings", "lte-cell") : result(["nr-cell"], "readings", "nr-cell");
      }
    }
  }
  return result(family.topics, "candidates");
}
