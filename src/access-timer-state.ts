import net from "node:net";
import type { AccessPlan } from "./access-schedule.ts";
import { parseAccessPlan } from "./access-schedule.ts";
import { cleanDeviceName } from "./access-plan.ts";

export const MAX_ACCESS_TIMERS = 8;
export const MAX_ACCESS_STARTS = 12;
const ISSUES = ["connection", "disabled", "conflict", "protected", "unverified", "limit"] as const;
export type TimerIssue = (typeof ISSUES)[number];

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
  /** Exact Wi-Fi label to put back when an allow entry or a temporary restriction is removed. */
  entryName: string;
}

export interface AccessTimerState {
  jobs: SavedAccessTimer[];
  /** Starts only. A matching restore never needs to borrow a future start. */
  starts: number[];
}

function stamp(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n < 8.64e15;
}

function saved(value: unknown): SavedAccessTimer | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Partial<SavedAccessTimer>;
  const { id, name, createdAt, applied, pending, ending, issue, connection, requesterIp, entryName } = r;
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || !stamp(createdAt) ||
      typeof applied !== "boolean" || typeof pending !== "boolean" || typeof ending !== "boolean" ||
      !(issue === null || (issue !== undefined && ISSUES.includes(issue))) ||
      typeof connection !== "string" || !/^[a-f0-9]{64}$/.test(connection) ||
      typeof requesterIp !== "string" || !net.isIP(requesterIp) ||
      typeof entryName !== "string" || entryName !== cleanDeviceName(entryName) ||
      typeof name !== "string" || name !== cleanDeviceName(name)) return null;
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
  const { jobs, starts } = value as Partial<AccessTimerState>;
  if (!Array.isArray(jobs) || !Array.isArray(starts) || jobs.length > MAX_ACCESS_TIMERS ||
      starts.length > MAX_ACCESS_STARTS || !starts.every(stamp)) return empty;
  const good: SavedAccessTimer[] = [];
  for (const raw of jobs) {
    const job = saved(raw);
    if (!job || good.some(t => t.id === job.id || t.macAddress === job.macAddress)) return { jobs: [], starts };
    good.push(job);
  }
  return { jobs: good, starts };
}
