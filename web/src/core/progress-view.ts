import type { SchedulerMode } from "../../../src/api-contract.ts";
import { LOCK_CONFIRM_MS, type SelfHealStatus } from "../../../src/self-heal-status.ts";

/**
 * What the dashboard says while a write that takes the internet down plays out, decided without the
 * DOM: a reboot FengSui sent (until the router is back, at most a few minutes), and a lock whose
 * rollback window is open (until when the WAN must be back, or until when it must stay up for the
 * lock to be kept).
 */

/** How long after a reboot the dashboard says the router is restarting, at most. */
export const REBOOT_SHOWN_MS = 3 * 60_000;

/** A reboot FengSui sent: when, and whether the router has been seen gone since. */
export interface RebootWatch {
  sinceMs: number;
  sawDown: boolean;
}

/**
 * The reboot as it stands at `nowMs`: `null` once the router is back after it was seen gone, or
 * once the time is up; otherwise the watch to keep (marked once the router is out of reach) and the
 * seconds since the reboot was sent.
 */
export function rebootView(watch: RebootWatch | null, mode: SchedulerMode | undefined, nowMs: number): { watch: RebootWatch; seconds: number } | null {
  if (!watch || nowMs - watch.sinceMs >= REBOOT_SHOWN_MS) return null;
  const down = mode === "cpe_unreachable";
  if (watch.sawDown && !down) return null;
  return { watch: down && !watch.sawDown ? { ...watch, sawDown: true } : watch, seconds: Math.max(0, Math.floor((nowMs - watch.sinceMs) / 1000)) };
}

export interface LockWatchView {
  /** Reaching a local countdown never settles a lock. Wait for the server's next reading. */
  state: "watching" | "confirming" | "pending";
  atMs: number;
  secondsLeft: number;
  /** What happens at the deadline: the band setting from before the lock written back, or the lock taken off. */
  undo: "restore" | "unlock";
}

/** The lock self-healing is watching, if one: until when, and how long is left. */
export function lockWatchView(status: SelfHealStatus | null, nowMs: number): LockWatchView | null {
  const watch = status?.lockRollback.watch;
  if (!watch) return null;
  const upSince = watch.wanUpSinceIso === null ? Number.NaN : Date.parse(watch.wanUpSinceIso);
  const state = Number.isFinite(upSince) ? "confirming" : "watching";
  const atMs = state === "confirming" ? upSince + LOCK_CONFIRM_MS : Date.parse(watch.deadlineIso);
  if (!Number.isFinite(atMs)) return null;
  return { state: nowMs >= atMs ? "pending" : state, atMs, secondsLeft: Math.max(0, Math.ceil((atMs - nowMs) / 1000)), undo: watch.undo === "restore" ? "restore" : "unlock" };
}
