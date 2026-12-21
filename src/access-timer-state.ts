import net from "node:net";
import type { AccessPlan } from "./access-schedule.ts";
import { parseAccessPlan, ownsAccess, ISSUES, type TimerIssue } from "./access-schedule.ts";
export { ownsAccess, type TimerIssue } from "./access-schedule.ts";
import { cleanDeviceName, MAX_DEVICE_NAME_LENGTH } from "./access-plan.ts";

export const MAX_ACCESS_TIMERS = 8;
export const MAX_ACCESS_STARTS = 12;
/** Console-only. Neither the connection binding nor the creating peer is a display field. */
export interface AccessTimerView extends AccessPlan {
  id: string;
  name: string;
  createdAt: number;
  applied: boolean;
  pending: boolean;
  ending: boolean;
  issue: TimerIssue | null;
}

export interface SavedAccessTimer extends AccessTimerView {
  connection: string;
  requesterIp: string;
  endingPeer?: string;
  /** The original Wi-Fi label or local firewall note, retained until the row is restored. */
  entryName: string;
}

export interface AccessTimerState {
  jobs: SavedAccessTimer[];
  /** Starts only. A matching restore never needs to borrow a future start. */
  starts: number[];
}

/** A grant takes a row out of a deny list, a pause out of an allow list. Recovering a
 * row has priority over reserving space, even if an external editor filled the table. */
export function restoreSlots(jobs: readonly AccessTimerView[], layer: AccessPlan["layer"], scheduledMac?: string) {
  if (jobs.some(j => ownsAccess(j) && j.macAddress === scheduledMac && j.applied)) return [];
  return jobs.filter(j => j.layer === layer && ownsAccess(j) &&
    (j.applied || j.pending || j.macAddress === scheduledMac) &&
    (j.policy === "allow" || j.timing.kind === "grant")).map(j => ({
      macAddress: j.macAddress, policy: j.policy, temporary: j.policy === "allow" && j.timing.kind === "grant",
    }));
}

function stamp(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n < 8.64e15;
}

/** A previous version trimmed before clipping. At the limit one trailing space or the
 * first half of a surrogate pair may remain. Accept only that specific old form. */
function label(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = cleanDeviceName(value);
  return value === clean || (value.length === MAX_DEVICE_NAME_LENGTH && /[ \ud800-\udbff]$/.test(value) &&
    value.slice(0, -1) === clean) ? clean : null;
}

function saved(value: unknown): SavedAccessTimer | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Partial<SavedAccessTimer>;
  const { id, createdAt, applied, pending, ending, issue, connection, requesterIp } = r;
  const name = label(r.name);
  const entryName = label(r.entryName);
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || !stamp(createdAt) ||
      typeof applied !== "boolean" || typeof pending !== "boolean" || typeof ending !== "boolean" ||
      !(issue === null || (issue !== undefined && ISSUES.includes(issue))) ||
      typeof connection !== "string" || !/^[a-f0-9]{64}$/.test(connection) ||
      typeof requesterIp !== "string" || !net.isIP(requesterIp) ||
      entryName === null || name === null) return null;
  if (ending && (typeof r.endingPeer !== "string" || !net.isIP(r.endingPeer))) return null;
  try {
    const plan = parseAccessPlan({ ...r.timing, action: "create", layer: r.layer, policy: r.policy, macAddress: r.macAddress });
    if (plan.action !== "create" || plan.macAddress !== r.macAddress) return null;
    const { timing, layer, policy, macAddress } = plan;
    return { id, timing, layer, policy, macAddress, name, entryName, createdAt, applied, pending, ending, issue, connection, requesterIp, ...(ending ? { endingPeer: r.endingPeer } : {}) };
  } catch {
    return null;
  }
}

/** Restore only validated fields. A malformed record can never cause a background router change. */
export function restoreAccessTimers(value: unknown): AccessTimerState {
  const empty = { jobs: [], starts: [] };
  if (!value || typeof value !== "object") return empty;
  const { jobs, starts: savedStarts } = value as Partial<AccessTimerState>;
  // Preserve independently valid restorations. Keep the latest full quota
  // after a clock rewind. With unreadable timing, reserve all slots for an
  // hour from recovery so a damaged quota cannot authorize extra starts.
  const starts = Array.isArray(savedStarts) && savedStarts.every(stamp)
    ? savedStarts.length > MAX_ACCESS_STARTS ? [...savedStarts].sort((a, b) => a - b).slice(-MAX_ACCESS_STARTS) : savedStarts
    : Array<number>(MAX_ACCESS_STARTS).fill(Date.now());
  if (!Array.isArray(jobs) || jobs.length > MAX_ACCESS_TIMERS) return { jobs: [], starts };
  const valid = jobs.map(saved).filter((job): job is SavedAccessTimer => !!job);
  // IDs must be unique even for retired records. Only live schedules
  // can conflict over a device on the active connection.
  return { jobs: valid.filter(job => !valid.some(t => t !== job &&
    (t.id === job.id || (ownsAccess(t) && ownsAccess(job) && t.macAddress === job.macAddress)))), starts };
}
