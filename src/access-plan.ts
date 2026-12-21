/**
 * Planning and validation for device access control on the H168-383: the Wi-Fi MAC filter
 * (blacklist / whitelist) and the parental-control "internet time" rules. It imports only the
 * dependency-free src/access-state.ts, so the web dashboard bundles it and previews a change (who
 * gets cut off, which rules clash) with exactly the rules the daemon enforces before it writes to
 * the router.
 *
 * A write sends one list together with a status code (0 = off, 1 = write the whitelist and enforce
 * it, 2 = the same for the blacklist).
 */
import { FIREWALL_CAPACITY, type FirewallTable, firewallDenies, type MacFilterEntry, type WifiFilterMode, type WifiFilterPolicy, type WifiMacFilterState, normalizeMac, wifiFilterMode } from "./access-state.ts";

export { type MacFilterEntry, type WifiFilterMode, type WifiFilterPolicy, type WifiMacFilterState, isDeviceBlocked, normalizeMac, wifiFilterMode } from "./access-state.ts";

export interface ProtectedDevice {
  macAddress: string;
  /** `daemon-host`: the machine running FengSui; `requester`: the device that sent this request. */
  reason: "daemon-host" | "requester";
  /** Only Wi-Fi devices are affected by the Wi-Fi MAC filter (and must stay on a whitelist). */
  wireless: boolean;
}

export interface AccessGuard {
  protectedDevices: ReadonlyArray<ProtectedDevice>;
  /** A known local host or requester was reported without a usable MAC. */
  unresolved?: true;
  /** Wi-Fi devices online right now, to report who a whitelist would disconnect. */
  onlineWifiMacs: ReadonlyArray<string>;
  /** Rows to put back, or temporary allow entries that must be removable at expiry. */
  restoreSlots?: readonly { macAddress: string; policy: WifiFilterPolicy; temporary?: boolean }[];
}

export function completeAccessGuard(guard: AccessGuard): boolean {
  return !guard.unresolved && guard.protectedDevices.some(d => d.reason === "daemon-host");
}

type DeviceChange<Mode extends WifiFilterMode> =
  | { kind: "block"; macAddress: string; name: string; expectedMode?: Mode }
  | { kind: "unblock"; macAddress: string; name?: string; expectedMode?: Mode };

type EntryChange = { kind: "entries"; add?: ReadonlyArray<MacFilterEntry>; remove?: ReadonlyArray<string> };

export type WifiAccessChange =
  | DeviceChange<WifiFilterMode>
  | { kind: "mode"; mode: WifiFilterMode; entries?: ReadonlyArray<MacFilterEntry>; expectedMode?: WifiFilterMode }
  | (EntryChange & { expectedMode?: WifiFilterMode });

export type FirewallChange =
  | DeviceChange<WifiFilterPolicy>
  | (EntryChange & { expectedPolicy?: WifiFilterPolicy })
  | { kind: "mode"; mode: WifiFilterPolicy; entries: ReadonlyArray<MacFilterEntry> };

export interface WifiWriteResult {
  wifiUnavailable?: true;
  wifiMacFilter: WifiMacFilterState;
  plan: WifiFilterPlan;
  verified: boolean;
}

export interface WifiFilterWrite {
  /** `WifiMacFilterStatus` of the write: 0 = off (list kept), 1 = whitelist, 2 = blacklist. */
  status: "0" | "1" | "2";
  /** The complete list for that status (the router replaces the stored one). */
  entries: MacFilterEntry[];
}

export interface WifiFilterPlan {
  /** `null` when the router already is in the requested state (nothing to write). */
  write: WifiFilterWrite | null;
  /** State to verify after the write. */
  expected: { enabled: boolean; policy: WifiFilterPolicy };
  /** Other devices this change cuts off (stored blacklist entries, Wi-Fi devices left off a whitelist). */
  alsoBlocked: string[];
}

export type AccessPlanErrorCode =
  | "INVALID_MAC"
  | "PROTECTED_DEVICE"
  | "LIST_FULL"
  | "EMPTY_ALLOW_LIST"
  | "FILTER_OFF"
  | "WRONG_POLICY"
  | "INVALID_DAYS"
  | "NO_DAYS"
  | "INVALID_TIME"
  | "SAME_TIME"
  | "END_MIDNIGHT"
  | "TIME_CONFLICT"
  | "SHARED_RULE"
  | "RULE_NOT_FOUND"
  | "RULES_FULL";

export class AccessPlanError extends Error {
  readonly code: AccessPlanErrorCode;
  constructor(code: AccessPlanErrorCode, message: string) {
    super(message);
    this.name = "AccessPlanError";
    this.code = code;
  }
}

/** Longest label written next to a MAC (the router UI shows device names of this length). */
export const MAX_DEVICE_NAME_LENGTH = 32;

function requireMac(raw: string): string {
  const mac = normalizeMac(raw);
  if (!mac) throw new AccessPlanError("INVALID_MAC", `"${raw}" is not a unicast MAC address`);
  return mac;
}

/** Router-safe device label: control characters become spaces, whitespace collapses, length is capped. */
export function cleanDeviceName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DEVICE_NAME_LENGTH)
    .replace(/[\ud800-\udbff]$/, "")
    .trimEnd();
}

/** A Wi-Fi write replaces the whole list. Clean only labels supplied or changed
 * by this edit. Reformatting a different device's label changes its saved row. */
function normalizeEntries(entries: ReadonlyArray<MacFilterEntry>, stored: ReadonlyArray<MacFilterEntry>): MacFilterEntry[] {
  const prior = new Map(stored.map(e => [e.macAddress, e.name]));
  const out: MacFilterEntry[] = [];
  for (const entry of entries) {
    const macAddress = requireMac(entry.macAddress);
    if (out.some((e) => e.macAddress === macAddress)) continue;
    const name = prior.get(macAddress) === entry.name ? entry.name : cleanDeviceName(entry.name);
    out.push({ macAddress, name });
  }
  return out;
}

/** A manual edit or a second schedule cannot spend space needed to return removed rows.
 * An existing row (including an inactive one) already occupies its slot. */
function checkRestoreSpace(
  guard: AccessGuard, policy: WifiFilterPolicy, capacity: number, before: number, entries: readonly { macAddress: string }[],
): void {
  const slots = guard.restoreSlots;
  if (!slots?.length) return;
  if (policy === "allow" && entries.every(e => slots.some(r => r.temporary && r.macAddress === e.macAddress))) {
    throw new AccessPlanError("EMPTY_ALLOW_LIST", "Keep a permanent device on the allow list");
  }
  if (entries.length <= before) return;
  const missing = slots.filter(r => !r.temporary && r.policy === policy && !entries.some(e => e.macAddress === r.macAddress));
  if (entries.length + missing.length > capacity) throw new AccessPlanError("LIST_FULL", "Leave room to restore scheduled entries");
}

function assertCapacity(list: ReadonlyArray<MacFilterEntry>, state: WifiMacFilterState): void {
  if (list.length > state.maxEntries) {
    throw new AccessPlanError("LIST_FULL", `The Wi-Fi MAC filter list holds at most ${state.maxEntries} devices`);
  }
}

function protectedFor(guard: AccessGuard, mac: string): ProtectedDevice | undefined {
  return guard.protectedDevices.find((d) => normalizeMac(d.macAddress) === mac);
}

function protectedError(device: ProtectedDevice): AccessPlanError {
  return new AccessPlanError(
    "PROTECTED_DEVICE",
    device.reason === "daemon-host"
      ? "This machine runs FengSui and cannot be cut off"
      : "The device sending this request cannot be cut off"
  );
}

/** A blacklist may not name a protected device. */
function assertDenyListSafe(list: ReadonlyArray<MacFilterEntry>, guard: AccessGuard): void {
  for (const entry of list) {
    const device = protectedFor(guard, entry.macAddress);
    if (device) throw protectedError(device);
  }
}

/** An enforced whitelist must be non-empty and keep every protected Wi-Fi device on it. */
function assertAllowListSafe(list: ReadonlyArray<MacFilterEntry>, guard: AccessGuard): void {
  if (list.length === 0) {
    throw new AccessPlanError("EMPTY_ALLOW_LIST", "An empty Wi-Fi whitelist would disconnect every Wi-Fi device");
  }
  for (const device of guard.protectedDevices) {
    const mac = normalizeMac(device.macAddress);
    if (device.wireless && mac && !list.some((e) => e.macAddress === mac)) throw protectedError(device);
  }
}

/** The firewall stores one list. Changing policy replaces it, never inverts it in place. */
export function planFirewallChange(state: FirewallTable, change: FirewallChange, guard: AccessGuard): FirewallTable | null {
  const policy = change.kind === "mode" ? change.mode : state.policy;
  if (change.kind === "entries" && change.expectedPolicy && policy !== change.expectedPolicy) {
    throw new AccessPlanError("WRONG_POLICY", "The firewall policy changed. Refresh the list before editing it.");
  }
  if ((change.kind === "block" || change.kind === "unblock") && change.expectedMode && policy !== change.expectedMode) {
    throw new AccessPlanError("WRONG_POLICY", "The firewall policy changed. Refresh the list before editing it.");
  }
  const rows = new Map<string, boolean>();
  if (change.kind !== "mode") {
    for (const entry of state.entries) rows.set(requireMac(entry.macAddress), entry.active);
  }
  switch (change.kind) {
    case "block":
    case "unblock": {
      const mac = requireMac(change.macAddress);
      if ((change.kind === "block") === (policy === "deny")) rows.set(mac, true);
      else if (rows.get(mac)) rows.delete(mac);
      break;
    }
    case "entries":
      for (const raw of change.remove ?? []) rows.delete(requireMac(raw));
      for (const entry of change.add ?? []) rows.set(requireMac(entry.macAddress), true);
      break;
    case "mode":
      for (const entry of change.entries) rows.set(requireMac(entry.macAddress), true);
      break;
  }
  const maxEntries = Math.min(FIREWALL_CAPACITY, state.maxEntries);
  if (rows.size > maxEntries) throw new AccessPlanError("LIST_FULL", "The firewall MAC list is full");
  const entries = Array.from(rows, ([macAddress, active]) => ({ macAddress, active }));
  if (policy === "allow" && !entries.some(e => e.active)) {
    throw new AccessPlanError("EMPTY_ALLOW_LIST", "An empty firewall allow list would cut off every device");
  }
  checkRestoreSpace(guard, policy, maxEntries, state.entries.length, entries);
  const planned = { policy, entries, maxEntries };
  for (const device of guard.protectedDevices) {
    if (firewallDenies(planned, device.macAddress)) throw protectedError(device);
  }
  return sameFirewallTable(state, planned) ? null : planned;
}

/** Firmware can return the rows in a different order. Disabled rows still occupy a slot. */
export function sameFirewallTable(a: FirewallTable, b: FirewallTable): boolean {
  return a.policy === b.policy && a.entries.length === b.entries.length &&
    a.entries.every(e => b.entries.some(other => other.macAddress === e.macAddress && other.active === e.active));
}

function blockedBy(state: WifiMacFilterState): Set<string> {
  if (!state.enabled) return new Set();
  if (state.policy === "deny") return new Set(state.denyList.map((e) => e.macAddress));
  return new Set();
}

/**
 * Plan one Wi-Fi access change against the router's current state. Throws `AccessPlanError` for
 * invalid input or anything that would cut off a protected device; returns `write: null` when the
 * router already is in the requested state.
 */
export function planWifiAccessChange(state: WifiMacFilterState, change: WifiAccessChange, guard: AccessGuard): WifiFilterPlan {
  if (change.expectedMode) {
    const offWithOthers = change.kind === "block" && !state.enabled && state.denyList.some(e => e.macAddress !== normalizeMac(change.macAddress));
    if (wifiFilterMode(state) !== change.expectedMode || offWithOthers) {
      throw new AccessPlanError("WRONG_POLICY", "Check the Wi-Fi access list before changing this device.");
    }
  }
  const deny = (entries: MacFilterEntry[], extra: string[]): WifiFilterPlan => {
    assertCapacity(entries, state);
    checkRestoreSpace(guard, "deny", state.maxEntries, state.denyList.length, entries);
    assertDenyListSafe(entries, guard);
    return { write: { status: "2", entries }, expected: { enabled: true, policy: "deny" }, alsoBlocked: extra };
  };
  const allow = (entries: MacFilterEntry[]): WifiFilterPlan => {
    assertCapacity(entries, state);
    checkRestoreSpace(guard, "allow", state.maxEntries, state.allowList.length, entries);
    assertAllowListSafe(entries, guard);
    const kept = new Set(entries.map((e) => e.macAddress));
    const wasBlocked = state.enabled && state.policy === "allow" ? null : blockedBy(state);
    const dropped = guard.onlineWifiMacs
      .map((m) => normalizeMac(m))
      .filter((m): m is string => m !== null && !kept.has(m) && (wasBlocked === null ? false : !wasBlocked.has(m)));
    return { write: { status: "1", entries }, expected: { enabled: true, policy: "allow" }, alsoBlocked: dropped };
  };
  const unchanged: WifiFilterPlan = { write: null, expected: { enabled: state.enabled, policy: state.policy }, alsoBlocked: [] };

  switch (change.kind) {
    case "block": {
      const mac = requireMac(change.macAddress);
      const device = protectedFor(guard, mac);
      if (device) throw protectedError(device);
      if (state.enabled && state.policy === "allow") {
        if (!state.allowList.some((e) => e.macAddress === mac)) return unchanged;
        const rest = state.allowList.filter((e) => e.macAddress !== mac);
        if (rest.length === 0) {
          throw new AccessPlanError("EMPTY_ALLOW_LIST", "Removing the last whitelisted device would disconnect every Wi-Fi device");
        }
        return { ...allow(rest), alsoBlocked: [] };
      }
      if (state.enabled && state.denyList.some((e) => e.macAddress === mac)) return unchanged;
      const entries = normalizeEntries([...state.denyList, { macAddress: mac, name: change.name }], state.denyList);
      const stale = state.enabled ? [] : state.denyList.map((e) => e.macAddress).filter((m) => m !== mac);
      return deny(entries, stale);
    }
    case "unblock": {
      const mac = requireMac(change.macAddress);
      if (!state.enabled) return unchanged;
      if (state.policy === "deny") {
        if (!state.denyList.some((e) => e.macAddress === mac)) return unchanged;
        return deny(state.denyList.filter((e) => e.macAddress !== mac), []);
      }
      if (state.allowList.some((e) => e.macAddress === mac)) return unchanged;
      return { ...allow(normalizeEntries([...state.allowList, { macAddress: mac, name: change.name ?? "" }], state.allowList)), alsoBlocked: [] };
    }
    case "mode": {
      if (change.mode === "off") {
        if (!state.enabled) return unchanged;
        const kept = state.policy === "deny" ? state.denyList : state.allowList;
        return { write: { status: "0", entries: [...kept] }, expected: { enabled: false, policy: state.policy }, alsoBlocked: [] };
      }
      if (change.mode === "deny") {
        const entries = normalizeEntries(change.entries ?? state.denyList, state.denyList);
        const before = blockedBy(state);
        return deny(entries, entries.map((e) => e.macAddress).filter((m) => !before.has(m)));
      }
      return allow(normalizeEntries(change.entries ?? state.allowList, state.allowList));
    }
    case "entries": {
      if (!state.enabled) {
        throw new AccessPlanError("FILTER_OFF", "Choose blacklist or whitelist mode before editing the list");
      }
      const removals = new Set((change.remove ?? []).map(requireMac));
      const current = state.policy === "deny" ? state.denyList : state.allowList;
      const entries = normalizeEntries([...current.filter((e) => !removals.has(e.macAddress)), ...(change.add ?? [])], current);
      if (state.policy === "deny") {
        const before = new Set(current.map((e) => e.macAddress));
        return deny(entries, entries.map((e) => e.macAddress).filter((m) => !before.has(m)));
      }
      return { ...allow(entries), alsoBlocked: [] };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Internet time rules (`/api/timerule/timerule`): a device with enabled rules may only go online
// inside their windows ("允许上网时段"); outside every window the router cuts it off.
// ---------------------------------------------------------------------------------------------

export interface TimeRule {
  /** Router-assigned rule ID. */
  id: string;
  enabled: boolean;
  devices: Array<{ macAddress: string; name: string }>;
  /** Monday-first, `1` = active (`"1111111"` = every day). */
  weekMask: string;
  /** `HH:mm`; an end earlier than the start runs past midnight into the next day. */
  startTime: string;
  endTime: string;
}

export interface TimeRuleInput {
  macAddress: string;
  name: string;
  weekMask: string;
  startTime: string;
  endTime: string;
  enabled?: boolean;
}

export type NormalizedTimeRuleInput = Required<TimeRuleInput>;

const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

/** `HH:mm` on the router UI's 15-minute grid, or `null`. */
export function parseQuarterTime(raw: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59 || min % 15 !== 0) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

/** Validate a rule the way the router UI does (days chosen, 15-minute steps, start != end, end != 00:00). */
export function normalizeTimeRuleInput(input: TimeRuleInput): NormalizedTimeRuleInput {
  const macAddress = requireMac(input.macAddress);
  if (!/^[01]{7}$/.test(input.weekMask)) throw new AccessPlanError("INVALID_DAYS", "weekMask must be 7 digits of 0/1, Monday first");
  if (input.weekMask === "0000000") throw new AccessPlanError("NO_DAYS", "Choose at least one day");
  const startTime = parseQuarterTime(input.startTime);
  const endTime = parseQuarterTime(input.endTime);
  if (!startTime || !endTime) throw new AccessPlanError("INVALID_TIME", "Times must be HH:mm in 15-minute steps");
  if (startTime === endTime) throw new AccessPlanError("SAME_TIME", "Start and end must differ");
  if (endTime === "00:00") throw new AccessPlanError("END_MIDNIGHT", "The router does not accept 00:00 as an end time");
  return { macAddress, name: cleanDeviceName(input.name), weekMask: input.weekMask, startTime, endTime, enabled: input.enabled !== false };
}

/** Week minute intervals `[start, end)` of a rule; windows past midnight spill into the next day. */
function weeklyWindows(rule: { weekMask: string; startTime: string; endTime: string }): Array<[number, number]> {
  const start = toMinutes(rule.startTime);
  const end = toMinutes(rule.endTime);
  const length = end > start ? end - start : MINUTES_PER_DAY - start + end;
  const out: Array<[number, number]> = [];
  for (let day = 0; day < 7; day++) {
    if (rule.weekMask[day] !== "1") continue;
    const from = day * MINUTES_PER_DAY + start;
    const to = from + length;
    if (to <= MINUTES_PER_WEEK) out.push([from, to]);
    else out.push([from, MINUTES_PER_WEEK], [0, to - MINUTES_PER_WEEK]);
  }
  return out;
}

function windowsOverlap(a: Array<[number, number]>, b: Array<[number, number]>): boolean {
  return a.some(([s1, e1]) => b.some(([s2, e2]) => s1 < e2 && s2 < e1));
}

/** Rules of the same device whose windows overlap the candidate (`ignoreId`: the rule being edited). */
export function findTimeRuleConflicts(rules: ReadonlyArray<TimeRule>, candidate: TimeRuleInput, ignoreId?: string): TimeRule[] {
  const mac = normalizeMac(candidate.macAddress);
  if (!mac) return [];
  const mine = weeklyWindows(candidate);
  return rules.filter(
    (rule) =>
      rule.id !== ignoreId &&
      rule.devices.some((d) => normalizeMac(d.macAddress) === mac) &&
      windowsOverlap(mine, weeklyWindows(rule))
  );
}

export type TimeRuleChange =
  | { kind: "create"; rule: TimeRuleInput }
  | { kind: "update"; id: string; rule: TimeRuleInput }
  | { kind: "delete"; id: string };

/** One `TimeControlRule` write (`Action` create / update / delete) with the fields the router UI sends. */
export interface TimeRuleWrite extends Omit<TimeRule, "id"> {
  action: "create" | "update" | "delete";
  /** `""` for a new rule (the router assigns the ID). */
  id: string;
}

/** Removing the last active window restores unrestricted access. With another
 * enabled window still in place, protect every member losing permitted time,
 * including the previous owner when the rule moves to a different device. */
function guardTimeRemoval(rules: ReadonlyArray<TimeRule>, existing: TimeRule, guard: AccessGuard): void {
  if (!existing.enabled) return;
  for (const member of existing.devices) {
    const mac = requireMac(member.macAddress);
    const others = rules.filter(r => r.enabled && r.id !== existing.id && r.devices.some(d => normalizeMac(d.macAddress) === mac));
    if (!others.length) continue;
    if (others.some(r => !r.weekMask.includes("1"))) {
      throw new AccessPlanError("NO_DAYS", "Check the enabled rule with no selected days before changing this window.");
    }
    if ([existing, ...others].some(r => toMinutes(r.startTime) === toMinutes(r.endTime))) {
      throw new AccessPlanError("SAME_TIME", "Check the enabled rule with equal start and end times before changing this window.");
    }
    const remaining = others.flatMap(weeklyWindows).sort(([a], [b]) => a - b);
    const reduced = weeklyWindows(existing).some(([start, end]) => {
      let covered = start;
      for (const [from, to] of remaining) {
        if (from > covered) break;
        covered = Math.max(covered, to);
      }
      return covered < end;
    });
    if (!reduced) continue;
    const device = protectedFor(guard, mac);
    if (device) throw protectedError(device);
    if (!completeAccessGuard(guard)) {
      throw new AccessPlanError("PROTECTED_DEVICE", "The host list cannot protect the requester and the machine running FengSui. Removing this window could cut one off.");
    }
  }
}

/**
 * Plan one time-rule change: validated input, no rule for a protected device (it would lose
 * internet access outside the window), room in the router's table and no overlap with another
 * rule of the same device.
 */
export function planTimeRuleChange(
  rules: ReadonlyArray<TimeRule>,
  maxRules: number,
  change: TimeRuleChange,
  guard: AccessGuard
): TimeRuleWrite {
  const existing = change.kind === "create" ? undefined : rules.find((r) => r.id === change.id);
  if (change.kind !== "create" && !existing) {
    throw new AccessPlanError("RULE_NOT_FOUND", `No internet time rule with ID "${change.id}"`);
  }
  if (change.kind === "delete" && existing) {
    guardTimeRemoval(rules, existing, guard);
    return { action: "delete", ...existing };
  }
  if (change.kind === "delete") throw new AccessPlanError("RULE_NOT_FOUND", `No internet time rule with ID "${change.id}"`);

  if (existing && existing.devices.length !== 1) {
    throw new AccessPlanError("SHARED_RULE", "This window covers multiple devices. Edit it in the router's own interface.");
  }
  const input = normalizeTimeRuleInput(change.rule);
  if (existing && normalizeMac(existing.devices[0]!.macAddress) !== input.macAddress) guardTimeRemoval(rules, existing, guard);
  const device = protectedFor(guard, input.macAddress);
  if (device) throw protectedError(device);
  if (change.kind === "create" && rules.length >= maxRules) {
    throw new AccessPlanError("RULES_FULL", `The router holds at most ${maxRules} internet time rules`);
  }
  const clash = findTimeRuleConflicts(rules, input, existing?.id)[0];
  if (clash) {
    throw new AccessPlanError(
      "TIME_CONFLICT",
      `Overlaps rule ${clash.id} (${clash.weekMask} ${clash.startTime}-${clash.endTime}) for the same device`
    );
  }
  return {
    action: change.kind,
    id: existing?.id ?? "",
    enabled: input.enabled,
    devices: [{ macAddress: input.macAddress, name: input.name }],
    weekMask: input.weekMask,
    startTime: input.startTime,
    endTime: input.endTime,
  };
}
