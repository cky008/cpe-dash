import type { AccessControlSnapshot, FirewallView, ScheduledTarget, ListPosition, ScheduledWrite } from "./access-control.ts";
import { type WifiMacFilterState, firewallDenies, isDeviceBlocked, normalizeMac } from "./access-state.ts";
import { CpeControlValidationError } from "./control-error.ts";
import { type Fields, expectedRouter, oneOf, requiredString } from "./input/fields.ts";

/** Each job owns a change to one device on one active list. Neither the firewall nor a
 * filter is ever enabled by a timer. The console and daemon use the same local calendar rules. */
export type AccessLayer = ScheduledTarget["layer"];
export type WeeklyAccess = { kind: "online" | "bedtime"; weekMask: string; startTime: string; endTime: string };
export type AccessTiming = WeeklyAccess | { kind: "pause" | "grant"; minutes: number };
export interface AccessPlan extends ScheduledTarget {
  timing: AccessTiming;
}
export type AccessPlanChange = (AccessPlan & { action: "create"; expectedRouter?: string }) | { action: "cancel" | "forget"; id: string };

export const ISSUES = ["connection", "disabled", "conflict", "protected", "unverified", "limit"] as const;
export type TimerIssue = (typeof ISSUES)[number];

/** Once disconnected, a schedule is kept only for the owner to inspect
 * or forget. All other issues can still require an explicit recovery. */
export function ownsAccess(job: { issue: TimerIssue | null }): boolean {
  return job.issue !== "connection";
}

export function invalidSchedule(message: string): never {
  throw new CpeControlValidationError(message);
}

export function parseAccessPlan(fields: Fields): AccessPlanChange {
  const keys = (...allowed: string[]) => {
    if (Object.keys(fields).some(k => k !== "action" && !allowed.includes(k))) invalidSchedule("Unexpected access schedule field");
  };
  const action = oneOf(fields, "action", ["create", "cancel", "forget"] as const);
  if (action !== "create") {
    keys("id");
    const id = requiredString(fields, "id", 32);
    if (!/^[a-f0-9]{32}$/.test(id)) invalidSchedule("Choose a saved access schedule");
    return { action, id };
  }
  const layer = oneOf(fields, "layer", ["wifi", "firewall"] as const);
  const policy = oneOf(fields, "policy", ["allow", "deny"] as const);
  const macAddress = normalizeMac(requiredString(fields, "macAddress", 17));
  if (!macAddress) invalidSchedule("Choose one device for this schedule");
  const kind = oneOf(fields, "kind", ["pause", "grant", "online", "bedtime"] as const);
  const common = ["macAddress", "layer", "policy", "kind", "expectedRouter"];
  if (kind === "pause" || kind === "grant") {
    keys(...common, "minutes");
    const minutes = fields["minutes"];
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      invalidSchedule("Choose a duration between 1 and 1440 minutes");
    }
    return { action, layer, policy, macAddress, ...expectedRouter(fields), timing: { kind, minutes } };
  }
  keys(...common, "weekMask", "startTime", "endTime");
  const weekMask = requiredString(fields, "weekMask", 7);
  const startTime = requiredString(fields, "startTime", 5);
  const endTime = requiredString(fields, "endTime", 5);
  const valid = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!/^[01]{7}$/.test(weekMask) || !weekMask.includes("1") || startTime === endTime || !valid.test(startTime) || !valid.test(endTime)) {
    invalidSchedule("Choose weekdays and two different times in HH:mm format");
  }
  return { action, layer, policy, macAddress, ...expectedRouter(fields), timing: { kind, weekMask, startTime, endTime } };
}

/** A router time rule allows one daily window in 15-minute steps. Its other days have
 * no allowed time. Flipping the endpoints of a bedtime works only if every day is selected. */
export function nativeWindow(timing: AccessTiming): Omit<WeeklyAccess, "kind"> | null {
  if ("minutes" in timing) return null;
  const { weekMask, kind } = timing;
  if (kind === "bedtime" && weekMask !== "1111111") return null;
  const startTime = kind === "online" ? timing.startTime : timing.endTime;
  const endTime = kind === "online" ? timing.endTime : timing.startTime;
  if (endTime === "00:00" || [startTime, endTime].some(value => Number(value.slice(3)) % 15)) return null;
  return { weekMask, startTime, endTime };
}

export function inAccessWindow(timing: WeeklyAccess, at: number): boolean {
  const now = new Date(at);
  const today = (now.getDay() + 6) % 7;
  const hhmm = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
  const { startTime, endTime, weekMask } = timing;
  const startsToday = weekMask[today] === "1";
  if (startTime < endTime) return startsToday && startTime <= hhmm && hhmm < endTime;
  return (startsToday && startTime <= hhmm) || (weekMask[(today + 6) % 7] === "1" && hhmm < endTime);
}

export function temporaryActive(timing: AccessTiming, createdAt: number, at: number): boolean {
  if (at < createdAt) return false;
  if ("minutes" in timing) return at < createdAt + timing.minutes * 60_000;
  return inAccessWindow(timing, at) === (timing.kind === "bedtime");
}

export function wifiPosition(list: WifiMacFilterState, { macAddress, policy }: ScheduledTarget): ListPosition {
  if (!list.enabled || list.policy !== policy) invalidSchedule("Check the active Wi-Fi list and its mode");
  const entries = policy === "deny" ? list.denyList : list.allowList;
  return { blocked: isDeviceBlocked(list, macAddress), name: entries.find(e => e.macAddress === macAddress)?.name ?? "" };
}

export function firewallPosition(list: FirewallView, { macAddress, policy }: ScheduledTarget): ListPosition {
  if (!list.mainSwitch || !list.macFilterSwitch || list.policy !== policy || list.entries.some(e => e.macAddress === macAddress && !e.active)) {
    invalidSchedule("Check the active firewall list, its mode and this device's entry");
  }
  return { blocked: firewallDenies(list, macAddress), name: "" };
}

type ScheduleHosts = readonly { macAddress: string; medium: string; active?: boolean }[];

/** Recheck both the native rules and the opposite layer before the final list replacement. */
export function checkScheduledConflicts(
  plan: ScheduledTarget, rules: AccessControlSnapshot["timeRules"], hosts: ScheduleHosts, restoring: boolean, preferNative: boolean,
  other: Partial<Pick<AccessControlSnapshot, "firewallMacFilter" | "wifiMacFilter" | "wifiUnavailable">>,
): void {
  if (!rules.supported && !rules.knownAbsent) invalidSchedule("Cannot check the router's time rules");
  // A router that gained native windows still needs the old local change undone.
  if (!restoring && rules.supported && preferNative) invalidSchedule("Use the router's own time window for this schedule");
  if (rules.rules.some(rule => rule.enabled && (!rule.devices.length ||
      rule.devices.some(d => !normalizeMac(d.macAddress) || normalizeMac(d.macAddress) === plan.macAddress)))) {
    invalidSchedule("Check the router's existing time rules for this device");
  }
  if (restoring) return;
  if (plan.layer === "wifi") {
    // undefined means this router has no supported firewall list.
    const fw = other.firewallMacFilter;
    if (fw === null || (fw !== undefined && fw.mainSwitch !== false && fw.macFilterSwitch !== false && firewallDenies(fw, plan.macAddress))) {
      invalidSchedule("Check Wi-Fi and the firewall restriction first");
    }
    return;
  }
  const target = hosts.filter(h => normalizeMac(h.macAddress) === plan.macAddress);
  const online = target.filter(h => h.active);
  const wired = target.length > 0 && (online.length ? online : target).every(h => h.medium.startsWith("LAN_"));
  if (!wired && (other.wifiUnavailable || !other.wifiMacFilter || isDeviceBlocked(other.wifiMacFilter, plan.macAddress))) invalidSchedule("Check the firewall and Wi-Fi restriction first");
}

export function checkScheduledList(
  ac: AccessControlSnapshot, plan: AccessPlan, hosts: ScheduleHosts = [], restoring = false,
): ListPosition {
  const { timeRules, firewallMacFilter, wifiMacFilter, wifiUnavailable } = ac;
  checkScheduledConflicts(plan, timeRules, hosts, restoring, nativeWindow(plan.timing) !== null, ac);
  if (plan.layer === "wifi") {
    if (wifiUnavailable) invalidSchedule("Check Wi-Fi and the firewall restriction first");
    return wifiPosition(wifiMacFilter, plan);
  }
  if (!firewallMacFilter) invalidSchedule("Check the firewall and Wi-Fi restriction first");
  return firewallPosition(firewallMacFilter, plan);
}

/** A manually changed row never becomes a timer's to undo. A no-op is also a conflict here. */
export function checkScheduledWrite(
  schedule: ScheduledWrite, layer: AccessLayer, change: { kind: string; macAddress?: string }, live: ListPosition,
): void {
  if (schedule.target.layer !== layer || schedule.target.macAddress !== change.macAddress ||
      live.blocked !== schedule.expected.blocked || live.name !== schedule.expected.name ||
      change.kind !== (live.blocked ? "unblock" : "block")) {
    invalidSchedule("The device's list entry changed before this scheduled edit");
  }
}
