/**
 * An offline check of ONE change and its restoration. Reads a HAR on stdin. No network,
 * file writes, request bodies, headers, cookie inspection or output derived from device values.
 * `--explain` adds fixed words on what is missing or differs. It never changes the verdict or the exit code.
 * A capture of a whole day goes through scripts/har-index.ts, which hands one window at a time to the checks here.
 */
import { pathToFileURL } from "node:url";
import { nicknameTargets, type NicknameTarget } from "../src/protocols/hilink/host-identity.ts";
import { VIRTUAL_SERVERS, parseForwards } from "../src/protocols/hilink/port-forwarding.ts";
import { DOMAIN_FILTERS, IP_FILTERS, parseDomainRules, parseIpRules } from "../src/protocols/hilink/network-rules.ts";
import { sameReservations } from "../src/lan-settings.ts";
import { SIP_ALG, parseSip, RESERVATIONS, parseReservations, DHCP_POOL, UPNP_MAPPINGS } from "../src/protocols/hilink/lan-settings.ts";
import { sameFirewallTable } from "../src/access-plan.ts";
import type { FirewallTable } from "../src/access-state.ts";
import { FIREWALL_FILTER, parseFirewallMacFilter, WIFI_FEATURES } from "../src/protocols/hilink/access-control.ts";
import { type TableNode, leaf, readTableXml, singleField, tableFields } from "../src/protocols/hilink/table-xml.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";

type Fields = Record<string, unknown>;
const fields = (x: unknown): Fields => x && typeof x === "object" && !Array.isArray(x) ? x as Fields : {};
const MAX_INPUT = 96 * 1024 * 1024;

export const HOST_LIST = "/api/system/HostInfo";
export const RENAME_HOST = "/api/lan/changedevicename";
export const FIREWALL_SWITCH = "/api/security/firewall-switch";
export const LOCK_FREQ = "/api/net/lock-freq";
export const NET_MODE = "/api/net/net-mode";

/** Why a capture proves nothing. Fixed words, never text from the capture. */
export type ReviewGap =
  | "bad-input" // not a HAR this tool can parse
  | "input-too-large" // more than MAX_INPUT on stdin: use scripts/har-index.ts
  | "unknown-item" // no check of this name
  | "no-record" // neither a read nor a write of this setting
  | "reads-only" // complete readings, no change was submitted
  | "missing-before" // a write with no reading before it
  | "missing-after" // no reading between the change and the next write, or after it
  | "missing-restoration" // a change that was read back, and no second write
  | "missing-restored-reading" // a second write with no reading after it
  | "extra-write" // more than one change and one restoration
  | "session-changed" // a login or logout before the last reading
  | "origin-changed" // the same setting on another origin
  | "failed-response" // no HTTP 200
  | "missing-body" // the exporter kept no response text
  | "oversized-body" // longer than this check reads
  | "encrypted-body" // the router's encrypted channel, which is never decrypted here
  | "unsupported-fields" // the reply has a form this check does not know
  | "conflicting-readings" // two readings differ with no write between them
  | "write-not-accepted" // the write's reply is not the router's OK
  | "unexpected-method" // neither GET nor POST, or on the wrong address
  | "different-devices" // the device lists cannot be matched one to one
  | "other-setting-changed" // more changed than the setting under review
  | "unexpected-lock" // the readback shows no lock of the kind under review, or a mask that is not a narrower one
  | "other-side-not-read"; // a 4G mask was changed and put back, and the 5G lock was not read before, between and after

export interface ReviewResult { changed: boolean; restored: boolean }
/** `changed` only where a readback after the change exists: a kept change is never a restoration. */
export interface ReviewFailure { unconfirmed: ReviewGap; changed?: boolean; detail?: Detail }
type Alike = (a: string, b: string) => boolean;
const identical: Alike = (a, b) => a === b;
type Reads = { reads: [string, string, string] } | { unconfirmed: ReviewGap; reads: string[] };

const isEncrypted = (text: string): boolean => text.trim().length >= 64 && /^[0-9a-f]+$/i.test(text.trim());

function threeReads(har: unknown, path: string, writePath = path, project: (text: string) => string | null = text => text, alike: Alike = identical): Reads {
  const reads: string[] = [];
  const stop = (unconfirmed: ReviewGap): Reads => ({ unconfirmed, reads: [] });
  const entries = fields(fields(har)["log"])["entries"];
  if (!Array.isArray(entries)) return stop("bad-input");
  let phase = 0;
  let origin = "";
  for (const raw of entries) {
    const entry = fields(raw);
    const request = fields(entry["request"]);
    const url = request["url"];
    if (typeof url !== "string" || !URL.canParse(url)) continue;
    const target = new URL(url);
    if (origin && target.origin === origin && target.pathname.startsWith("/api/user/") &&
        /\/(?:logout|login|authentication_login)$/.test(target.pathname) && !reads[2]) return stop("session-changed");
    if (target.pathname !== path && target.pathname !== writePath) continue;
    origin ||= target.origin;
    const response = fields(entry["response"]);
    if (target.origin !== origin) return stop("origin-changed");
    if (response["status"] !== 200) return stop("failed-response");
    const content = fields(response["content"]);
    const text = content["text"];
    if (typeof text !== "string") return stop("missing-body");
    if (text.length > 1024 * 1024) return stop("oversized-body");
    const xml = content["encoding"] === "base64" ? Buffer.from(text, "base64").toString("utf8") : text;
    if (request["method"] === "GET" && target.pathname === path) {
      const reading = project(xml);
      if (!reading) return stop(!xml ? "missing-body" : isEncrypted(xml) ? "encrypted-body" : "unsupported-fields");
      const earlier = reads[phase];
      if (earlier && !alike(earlier, reading)) return stop("conflicting-readings");
      reads[phase] = reading;
    } else if (request["method"] === "POST" && target.pathname === writePath) {
      if (phase === 2) return stop("extra-write");
      if (!reads[phase]) return stop(phase ? "missing-after" : "missing-before");
      if (getXmlTag(xml, "response") !== "OK") return stop(isEncrypted(xml) ? "encrypted-body" : "write-not-accepted");
      phase++;
    } else return stop("unexpected-method");
  }
  if (reads[0] && reads[1] && reads[2]) return { reads: [reads[0], reads[1], reads[2]] };
  if (!reads[0]) return stop("no-record");
  if (phase === 2) return stop("missing-restored-reading");
  return { unconfirmed: phase === 0 ? "reads-only" : reads[1] ? "missing-restoration" : "missing-after", reads };
}

/** Every reading has to parse, those of an unfinished capture too, before anything is said about it. */
function judge<T>(raw: Reads, parse: (xml: string) => T | null, same: (a: T, b: T) => boolean,
  check: (before: T, after: T, restored?: T) => ReviewGap | null = () => null): Verdict {
  if ("unconfirmed" in raw && !raw.reads.length) return { unconfirmed: raw.unconfirmed };
  const [before, after, restored] = raw.reads.map(xml => parse(xml) ?? null);
  if (!before || after === null || restored === null) {
    return { unconfirmed: raw.reads.some(isEncrypted) ? "encrypted-body" : "unsupported-fields" };
  }
  if (after === undefined) return { unconfirmed: "unconfirmed" in raw ? raw.unconfirmed : "missing-after" };
  const gap = check(before, after, restored);
  if (gap) return { unconfirmed: gap };
  const changed = !same(before, after);
  if ("unconfirmed" in raw || restored === undefined) return { unconfirmed: "unconfirmed" in raw ? raw.unconfirmed : "missing-restored-reading", changed };
  return { changed, restored: same(before, restored) };
}

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** One setting: where it is read and what makes two replies mean the same. */
export interface Reader { path: string; readable: (text: string) => boolean; alike: Alike }
type Verdict = ReviewResult | ReviewFailure;
/** `plain` leaves out the question of what else changed: it only says whether the replies differ and come back. */
type Check = Reader & {
  review: (har: unknown, alike: Alike) => Verdict;
  plain: (har: unknown, alike: Alike) => Verdict;
  shape?: (before: string, after: string) => ChangeShape | null;
};
/** What the first write changed, in counts. An edited row is the same device or rule in another state. Never part of the verdict. */
export type ChangeShape = { added: number; removed: number; edited: number; modeChanged?: boolean } | { switchChanged: boolean; portChanged: boolean };
/** What a change did besides the one thing under review. */
type Scope<T> = (before: T, after: T) => Detail | null;

function table<T>(path: string, parse: (xml: string) => T | null, same: (a: T, b: T) => boolean,
  shape?: (before: T, after: T) => ChangeShape, scope: Scope<T> = () => null): Check {
  return {
    ...(shape ? { shape: (a: string, b: string) => {
      const [x, y] = [parse(a), parse(b)];
      return x !== null && y !== null ? shape(x, y) : null;
    } } : {}),
    path, readable: text => parse(text) !== null,
    alike: (a, b) => {
      const [x, y] = [parse(a), parse(b)];
      return x !== null && y !== null && same(x, y);
    },
    plain: (har, alike) => judge(threeReads(har, path, path, undefined, alike), parse, same),
    review: (har, alike) => {
      const raw = threeReads(har, path, path, undefined, alike);
      const verdict = judge(raw, parse, same);
      // Only a whole change can be judged by what it touched. An unfinished one keeps its own reason: a lone removal may be the second half of another login's change
      if ("unconfirmed" in verdict || !verdict.changed || "unconfirmed" in raw) return verdict;
      const [before, after] = [parse(raw.reads[0]), parse(raw.reads[1])];
      const detail = before !== null && after !== null ? scope(before, after) : null;
      return detail ? { unconfirmed: "other-setting-changed", detail } : verdict;
    },
  };
}

/** HostInfo changes continuously. Compare only the identities and names from complete lists. */
function reviewNames(har: unknown) {
  const reads = threeReads(har, HOST_LIST, RENAME_HOST, text => {
    const targets = nicknameTargets(text);
    if (!targets.size || targets.size !== (JSON.parse(text) as unknown[]).length) return null;
    return JSON.stringify([...targets.values()].sort((a, b) => a.macAddress.localeCompare(b.macAddress)));
  });
  return judge(reads, text => JSON.parse(text) as NicknameTarget[], equal, (old, edited) => {
    const sameDevices = old.length === edited.length && old.every((host, i) =>
      host.id === edited[i]?.id && host.macAddress === edited[i]?.macAddress && host.original === edited[i]?.original);
    if (!sameDevices) return "different-devices";
    return old.filter((host, i) => host.actual !== edited[i]?.actual).length > 1 ? "other-setting-changed" : null;
  });
}

type Side = "lte" | "nr";
type LockSide = { mode: string; all: string; cells: string[] };

/** Only the fields the lock payloads document. Anything else is a form nobody has checked: no reading. */
export function readLocks(xml: string): Record<Side, LockSide> | null {
  const root = tableFields(readTableXml(xml), ["lte_info", "nr_info"]);
  const read = (node: TableNode | undefined): LockSide | null => {
    const side = tableFields(node ?? null, ["lock_mode", "freq_infos", "all_bands"]);
    const mode = leaf(side, "lock_mode")?.trim() ?? "";
    const list = side?.get("freq_infos");
    const all = side?.has("all_bands") ? leaf(side, "all_bands")?.trim() : "";
    if (!/^[0-3]$/.test(mode) || all === undefined || !list || list.text || list.children.length > 64) return null;
    const cells: string[] = [];
    for (const child of list.children) {
      const cell = tableFields(child, ["band", "freq", "pci"]);
      const value = (tag: string) => cell?.has(tag) ? leaf(cell, tag)?.trim() ?? "?" : "";
      const text = [value("band"), value("freq"), value("pci")];
      if (child.tag !== "freq_info" || !cell || !text[0] || text.some(part => !/^\d{0,7}$/.test(part))) return null;
      cells.push(text.join("/"));
    }
    if ((mode === "0") !== !cells.length) return null;
    return { mode, all, cells: cells.sort() };
  };
  const lte = read(root?.get("lte_info"));
  const nr = read(root?.get("nr_info"));
  return lte && nr ? { lte, nr } : null;
}

const MODE_FIELDS = ["NetworkMode", "NetworkBand", "networkOption", "LTEBandOption"] as const;

/** The LTE mask apart from everything a mask write must leave alone. */
export function readNetMode(xml: string): { mask: string; rest: string } | null {
  const root = readTableXml(xml);
  const mask = singleField(root, "LTEBand");
  const rest = MODE_FIELDS.map(tag => singleField(root, tag));
  const hex = (text: string) => text.toLowerCase().replace(/^0+(?=.)/, "");
  if (!mask || !/^[0-9a-f]{1,32}$/i.test(mask) || !rest[0] || !/^[0-9a-f]{1,32}$/i.test(rest[1] ?? "") || rest.includes(null)) return null;
  return { mask: hex(mask), rest: JSON.stringify(rest.map((text, i) => i === 1 ? hex(text ?? "") : text)) };
}

const wrote = (har: unknown, path: string): boolean => {
  const entries = fields(fields(har)["log"])["entries"];
  return Array.isArray(entries) && entries.some(raw => {
    const request = fields(fields(raw)["request"]);
    const url = request["url"];
    return request["method"] !== "GET" && typeof url === "string" && URL.canParse(url) && new URL(url).pathname === path;
  });
};

/** A band lock leaves some of the bands there were, and no others. */
function isNarrower(before: string, after: string): boolean {
  const [old, now] = [BigInt("0x" + before), BigInt("0x" + after)];
  return now !== 0n && now !== old && (old & now) === now;
}

const replyText = (response: Fields): string => {
  const content = fields(response["content"]);
  if (typeof content["text"] !== "string" || response["status"] !== 200) return "";
  return content["encoding"] === "base64" ? Buffer.from(content["text"], "base64").toString("utf8") : content["text"];
};

/** The 5G lock while the 4G mask changed: it has to be read before the change, during it and after the restoration. */
function nrAcross(har: unknown): "same" | "changed" | "not-read" {
  const phases: string[][] = [[], [], []];
  let phase = 0;
  const entries = fields(fields(har)["log"])["entries"];
  for (const raw of Array.isArray(entries) ? entries as unknown[] : []) {
    const request = fields(fields(raw)["request"]);
    const url = request["url"];
    if (typeof url !== "string" || !URL.canParse(url)) continue;
    const path = new URL(url).pathname;
    if (path === NET_MODE && request["method"] !== "GET") phase++;
    const locks = path === LOCK_FREQ && request["method"] === "GET" ? readLocks(replyText(fields(fields(raw)["response"]))) : null;
    if (locks) phases[phase]?.push(JSON.stringify(locks.nr));
  }
  if (phases.some(list => !list.length)) return "not-read";
  return new Set(phases.flat()).size === 1 ? "same" : "changed";
}

/** One side locked and put back, the other side untouched in every reading. A reply the router refuses is no evidence. */
function reviewLock(har: unknown, side: Side, mode: "2" | "3", byMeaning: boolean): Verdict {
  if (wrote(har, NET_MODE)) {
    if (side !== "lte" || mode !== "3" || wrote(har, LOCK_FREQ)) return { unconfirmed: "extra-write" };
    const verdict = judge(threeReads(har, NET_MODE, NET_MODE, undefined, byMeaning ? MODES.alike : identical), readNetMode, equal, (before, after, restored) => {
      if (before.rest !== after.rest || (restored && restored.rest !== before.rest)) return "other-setting-changed";
      return before.mask === after.mask || isNarrower(before.mask, after.mask) ? null : "unexpected-lock";
    });
    if ("unconfirmed" in verdict || !verdict.changed) return verdict;
    const nr = nrAcross(har);
    return nr === "same" ? verdict : nr === "changed" ? { unconfirmed: "other-setting-changed", detail: "other-side" } : { unconfirmed: "other-side-not-read" };
  }
  const other = side === "lte" ? "nr" : "lte";
  return judge(threeReads(har, LOCK_FREQ, LOCK_FREQ, undefined, byMeaning ? LOCKS.alike : identical), readLocks, equal, (before, after, restored) => {
    if (!equal(before[other], after[other]) || (restored && !equal(before[other], restored[other]))) return "other-setting-changed";
    if (equal(before[side], after[side])) return null;
    const full = mode === "3" || after[side].cells.every(cell => /^\d+\/\d+\/\d+$/.test(cell));
    return after[side].mode === mode && full ? null : "unexpected-lock";
  });
}

const LOCKS = table(LOCK_FREQ, readLocks, equal);
const MODES = table(NET_MODE, readNetMode, equal);
const lock = (side: Side, mode: "2" | "3"): Check => {
  const review: Check["review"] = (har, alike) => reviewLock(har, side, mode, alike !== identical);
  return { ...LOCKS, review, plain: review };
};

/** The planned change adds one device to the list and touches nothing else. Row order is the router's business. */
const oneDeviceAdded: Scope<FirewallTable> = (before, after) => {
  if (before.policy !== after.policy) return "list-mode-changed";
  const kept = before.entries.every(row => after.entries.some(other => other.macAddress === row.macAddress && other.active === row.active));
  if (!kept) return "earlier-row-changed";
  return after.entries.length === before.entries.length + 1 ? null : "not-one-row-added";
};

/** Rows in one table only, matched by `key` where the same device or rule is in both with another content. */
function rowShape<R>(before: readonly R[], after: readonly R[], key: (row: R) => unknown): { added: number; removed: number; edited: number } {
  const left = [...after];
  const take = (alike: (row: R) => boolean): boolean => {
    const at = left.findIndex(alike);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  };
  const gone = before.filter(row => !take(other => equal(row, other)));
  const removed = gone.filter(row => !take(other => equal(key(row), key(other))));
  return { added: left.length, removed: removed.length, edited: gone.length - removed.length };
}

const CHECKS = new Map<string, Check>([
  ["domain-deny", table(DOMAIN_FILTERS.deny, xml => parseDomainRules(xml, "deny", true), equal, (a, b) => ({ ...rowShape(a.rules, b.rules, row => row.domain), modeChanged: a.mode !== b.mode }))],
  ["sip", table(SIP_ALG, parseSip, (a, b) => a.enabled === b.enabled && a.port === b.port,
    (a, b) => ({ switchChanged: a.enabled !== b.enabled, portChanged: a.port !== b.port }))],
  ["port-forward", table(VIRTUAL_SERVERS, parseForwards, equal, (a, b) => rowShape(a.rules, b.rules, row => [row.protocol, row.wanPorts]))],
  ["ip-deny", table(IP_FILTERS.deny, xml => parseIpRules(xml, "deny"), equal, 
    (a, b) => ({ ...rowShape(a.rules, b.rules, row => ({ ...row, enabled: true })), modeChanged: a.mode !== b.mode }))],
  ["dhcp", table(RESERVATIONS, parseReservations, sameReservations, (a, b) => rowShape(a, b, row => row.macAddress))],
  ["firewall-mac", table(FIREWALL_FILTER, xml => parseFirewallMacFilter(xml), sameFirewallTable,
    (a, b) => ({ ...rowShape(a.entries, b.entries, row => row.macAddress), modeChanged: a.policy !== b.policy }), oneDeviceAdded)],
  ["lte-band", lock("lte", "3")], ["nr-band", lock("nr", "3")], ["lte-cell", lock("lte", "2")], ["nr-cell", lock("nr", "2")],
]);
/** For the index: the settings by the name of their window. */
export const READERS: ReadonlyMap<string, Reader> = new Map<string, Reader>([...CHECKS, ["lock-freq", LOCKS], ["net-mode", MODES]]);

/** The same verdict as `reviewSecurityCapture`, with the reason where there is none. */
export function diagnoseSecurityCapture(item: string, har: unknown): Verdict {
  if (item === "nickname") return reviewNames(har);
  return CHECKS.get(item)?.review(har, identical) ?? { unconfirmed: "unknown-item" };
}

/** What else has to be read before anyone can say how a setting stood (docs/dev/access-verification.md). Labels, never paths. */
export const COMPANIONS: Readonly<Record<string, ReadonlyArray<readonly [label: string, path: string]>>> = {
  dhcp: [["dhcp-pool", DHCP_POOL], ["host-list", HOST_LIST]],
  "firewall-mac": [["firewall-switch", FIREWALL_SWITCH], ["host-list", HOST_LIST]],
  "wifi-mac": [["wifi-features", WIFI_FEATURES], ["host-list", HOST_LIST]],
  "time-rule": [["host-list", HOST_LIST]],
  "ip-deny": [["ip-allow", IP_FILTERS.allow], ["firewall-switch", FIREWALL_SWITCH], ["host-list", HOST_LIST]],
  "domain-deny": [["domain-allow", DOMAIN_FILTERS.allow], ["firewall-switch", FIREWALL_SWITCH], ["host-list", HOST_LIST]],
  "port-forward": [["upnp-map", UPNP_MAPPINGS], ["host-list", HOST_LIST]],
  "lock-freq": [["net-mode", NET_MODE]],
};

export interface Readings {
  count: number;
  readable: number;
  /** Null with fewer than two readings: there is nothing to compare. */
  consistent: boolean | null;
  missing: string[];
  /** Everything that belongs to a reading of this setting is there and agrees. It says nothing about a change. */
  complete: boolean;
}

export function rateReadings(texts: readonly string[], readable: (text: string) => boolean, missing: string[]): Readings {
  const good = texts.filter(text => readable(text)).length;
  const consistent = good < 2 ? null : texts.every(text => text === texts[0]);
  return { count: texts.length, readable: good, consistent, missing, complete: good === texts.length && consistent === true && !missing.length };
}

export type TextDifference = "spacing" | "letter-case" | "field-order" | "row-order" | "field-and-row-order" | "other";

/** A list is a node whose children all share one tag. Only its order can carry meaning. */
function layout(node: TableNode, fieldsToo: boolean, rowsToo: boolean): string {
  const parts = node.children.map(child => layout(child, fieldsToo, rowsToo));
  const list = node.children.length > 1 && node.children.every(child => child.tag === node.children[0]?.tag);
  if (list ? rowsToo : fieldsToo) parts.sort();
  return JSON.stringify([node.tag, node.text, parts]);
}

/** How two replies differ as text, before anyone asks what they mean. Null for what is not an XML table. */
export function orderDifference(a: string, b: string): TextDifference | null {
  const [x, y] = [readTableXml(a), readTableXml(b)];
  if (!x || !y) return null;
  const same = (inFields: boolean, inRows: boolean) => layout(x, inFields, inRows) === layout(y, inFields, inRows);
  return same(false, false) ? "spacing" : same(true, false) ? "field-order" : same(false, true) ? "row-order" : same(true, true) ? "field-and-row-order" : null;
}

/** How replies differ that say the same. Any other pair is a real conflict and is not listed. */
export function textDifferences(texts: readonly string[], alike: Alike): TextDifference[] {
  const first: string[] = [];
  const found = new Set<TextDifference>();
  for (const text of new Set(texts)) {
    const twin = first.find(other => alike(other, text));
    if (twin === undefined) { first.push(text); continue; }
    found.add(orderDifference(twin, text) ?? (orderDifference(twin.toLowerCase(), text.toLowerCase()) === "spacing" ? "letter-case" : "other"));
  }
  return [...found].sort();
}

/** Finer words for some categories. The category itself stays the one to act on. */
export type Detail =
  | "read-refused" // the router answered a reading with an error code: not read, which is not "nothing set"
  | "write-refused" // an error code for the write
  | "write-reply-unreadable" // a reply to the write that is neither OK nor an error code
  | "no-visible-effect" // the write was accepted and the readings after it are still the first one
  | "ends-as-started" // no reading in between: only the original state is confirmed
  | "list-mode-changed" // the list turned from deny to allow or back
  | "earlier-row-changed" // a row that was there before is gone or has another state
  | "not-one-row-added" // more than one row was added
  | "other-side" // the other network's lock changed
  | "other-mask-or-mode"; // the network bands or the network mode changed

export interface ByMeaning {
  note: "additional-only";
  basis: "parsed-fields";
  textDifferences: TextDifference[];
  changed: boolean | null;
  restored: boolean | null;
}
export type Explained = Verdict & {
  detail?: Detail;
  /** Read-only records. */
  readings?: Readings;
  /** Only where the readings are complete enough to compare, or conflict as text. For the owner to weigh. */
  byMeaning?: ByMeaning;
  /** A second look at what the first write did. For the owner to weigh, like `byMeaning`. */
  changeShape?: ChangeShape;
  reminders?: Reminder[];
  otherWrites?: number;
};
export type Reminder = "other-settings-written-in-window" | "unknown-writes-in-window" | "network-mode-not-read"
  | "network-mode-varied-between-writes" // a reading between the first and the last write differs from the one before them
  | "network-mode-varied-in-session"; // it differs elsewhere in the same session

export function explainSecurityCapture(item: string, har: unknown): Explained {
  const verdict = diagnoseSecurityCapture(item, har);
  const entries = fields(fields(har)["log"])["entries"];
  const check = item === "nickname" ? null : CHECKS.get(item);
  if (!Array.isArray(entries) || check === undefined) return verdict;
  const path = check === null ? HOST_LIST : wrote(har, NET_MODE) && item === "lte-band" ? NET_MODE : check.path;
  const writePath = check === null ? RENAME_HOST : path;
  const alike = check === null ? identical : path === NET_MODE ? MODES.alike : check.alike;
  const seen = new Set<string>();
  const reads: string[] = [];
  const replies: string[] = [];
  let before = "";
  let after = "";
  let origin = "";
  let otherWrites = 0;
  for (const raw of entries) {
    const request = fields(fields(raw)["request"]);
    const response = fields(fields(raw)["response"]);
    const url = request["url"];
    if (typeof url !== "string" || !URL.canParse(url)) continue;
    const target = new URL(url);
    const text = replyText(response);
    if (target.pathname === path || target.pathname === writePath) origin ||= target.origin;
    if (request["method"] === "GET") {
      if (target.pathname === path) {
        reads.push(text);
        if (!replies.length) before = text;
        else if (replies.length === 1) after ||= text;
      }
      if (text && !isRefusal(text) && !isEncrypted(text)) seen.add(target.pathname);
    } else if (target.pathname === writePath) replies.push(text);
    else if (target.origin === origin && !target.pathname.startsWith("/api/user/")) otherWrites++;
  }
  const readable = (text: string) => check === null ? nicknameTargets(text).size > 0 : (path === NET_MODE ? MODES : check).readable(text);
  const missing = (COMPANIONS[check?.path === LOCK_FREQ ? "lock-freq" : item] ?? []).filter(([, needed]) => !seen.has(needed)).map(([label]) => label);
  const result: Explained = { ...verdict };
  const detail = ("unconfirmed" in verdict ? verdict.detail : null) ?? detailOf(verdict, path, reads, replies, alike);
  if (detail) result.detail = detail;
  // With a write in between, readings are meant to differ: the verdict covers those
  if ("unconfirmed" in verdict && verdict.unconfirmed === "reads-only" && check !== null) result.readings = rateReadings(reads, readable, missing);
  if (check !== null && (!("unconfirmed" in verdict) || verdict.unconfirmed === "conflicting-readings")) {
    const other = check.plain(har, alike);
    const whole = check.review(har, alike);
    if ("unconfirmed" in whole && whole.detail) result.detail = whole.detail;
    result.byMeaning = { note: "additional-only", basis: "parsed-fields", textDifferences: textDifferences(reads, alike),
      changed: other.changed ?? null, restored: "restored" in other ? other.restored : null };
  }
  const shape = before && after ? check?.shape?.(before, after) : null;
  if (shape) result.changeShape = shape;
  if (otherWrites) {
    result.otherWrites = otherWrites;
    result.reminders = ["other-settings-written-in-window"];
  }
  return result;
}

const isRefusal = (text: string): boolean => /^\s*(?:<\?xml[^>]{0,120}\?>\s*)?<error>/i.test(text);

function detailOf(verdict: Verdict, path: string, reads: string[], replies: string[], alike: Alike): Detail | null {
  if (!("unconfirmed" in verdict)) return !verdict.changed && verdict.restored ? "no-visible-effect" : null;
  const [first, last] = [reads[0], reads.at(-1)];
  switch (verdict.unconfirmed) {
    case "unsupported-fields": return reads.some(isRefusal) ? "read-refused" : null;
    case "write-not-accepted": return replies.some(isRefusal) ? "write-refused" : "write-reply-unreadable";
    case "missing-restoration": return verdict.changed === false ? "no-visible-effect" : null;
    case "missing-after": return replies.length && reads.length > 1 && first && last && (first === last || alike(first, last)) ? "ends-as-started" : null;
    case "other-setting-changed": return path === NET_MODE ? "other-mask-or-mode" : path === LOCK_FREQ ? "other-side" : null;
    default: return null;
  }
}

export function reviewSecurityCapture(item: string, har: unknown): ReviewResult | null {
  const result = diagnoseSecurityCapture(item, har);
  return "unconfirmed" in result ? null : result;
}

/** `--explain` prints reasons and extra comparisons as JSON. Without it, stdout carries a verdict or nothing, as before. */
async function main(item = "", flag = ""): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const block = Buffer.from(chunk as Uint8Array);
    size += block.length;
    if (size > MAX_INPUT) break;
    chunks.push(block);
  }
  let har: unknown = null;
  if (size <= MAX_INPUT) try { har = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* the message could quote the capture */ }
  const result: Explained = size > MAX_INPUT ? { unconfirmed: "input-too-large" }
    : flag === "--explain" ? explainSecurityCapture(item, har) : diagnoseSecurityCapture(item, har);
  if ("unconfirmed" in result) {
    if (flag === "--explain") console.log(JSON.stringify(result));
    console.error("Reason: " + result.unconfirmed);
    throw new Error();
  }
  console.log(JSON.stringify(result));
  if (!result.changed || !result.restored) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv[2], process.argv[3]).catch(() => {
    console.error("Could not verify a single complete change and restoration. Check the original settings locally.");
    process.exitCode = 1;
  });
}
