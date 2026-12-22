import type { LinkChangeKind } from "./cellular.ts";

/**
 * Zero-dependency: what WAN self-healing (`src/self-heal.ts`) will do next, as the daemon reports it
 * (REST `GET /api/session/status`, MCP `get_cpe_session_status`) and the console and the static demo
 * show it, with the limits both sides need. Nothing about the router or any device.
 */

/**
 * On a router nobody verified (and on any other brand), every lock is watched this long whatever
 * `LOCK_ROLLBACK_AFTER_MIN` says, and undone if the WAN is not back (the longer window of the two counts).
 */
export const EXPERIMENT_GUARD_MIN = 3;

/** The WAN must stay up this long after a lock for the lock to be kept. */
export const LOCK_CONFIRM_MS = 2 * 60_000;
/** Redials that reached the router within 24 h. */
export const RECONNECT_MAX_PER_DAY = 4;

/**
 * How the watch of a changed setting ended:
 * - `kept`: the WAN stayed up for two minutes after the change;
 * - `restored`: the router accepted the earlier value back (whether the WAN returned is for the next polls to say);
 * - `failed`: still down, and putting it back did not complete;
 * - `no_previous`: still down, and no earlier value had been read, so nothing was written;
 * - `no_status`: the router never said whether the WAN is up, so nothing shows how the change went;
 * - `stopped`: nothing decided (mobile data or the radio is off on purpose, or the evidence never came).
 */
export type SettingWatchOutcome = "kept" | "restored" | "failed" | "no_previous" | "no_status" | "stopped";

/** A changed SIM slot, network mode, operator selection or access point still being watched. */
export interface SettingWatchStatus {
  kind: LinkChangeKind;
  changedAtIso: string;
  /** The earliest time the setting is put back if the WAN is down. */
  deadlineIso: string;
  /** Since when the polls have seen the WAN up without a gap (`null`: not up, or not seen since the change). */
  wanUpSinceIso: string | null;
  /** `false`: no earlier value was read, so an outage is only reported. */
  restorable: boolean;
}

export interface SettingWatchEnd {
  kind: LinkChangeKind;
  changedAtIso: string;
  endedAtIso: string;
  outcome: SettingWatchOutcome;
  /** Only with `restored`: the router took the request, but reading it back did not show the earlier value. */
  unconfirmed?: true;
}

export interface SelfHealStatus {
  lockRollback: {
    /** `LOCK_ROLLBACK_AFTER_MIN` (`null`: off). */
    afterMin: number | null;
    /** Local HTTPS fallback available for a missing or negative router reading. */
    probeEnabled?: boolean;
    /**
     * The lock whose window is open (also with the rollback off: the watch of a lock on a router nobody
     * verified). `deadlineIso` is the earliest time to act on a confirmed outage. Two minutes
     * online end the watch. `undo` indicates restoring previous bands or releasing watched locks.
     */
    watch: {
      lockUpdatedAtIso: string;
      deadlineIso: string;
      wanUpSinceIso: string | null;
      undo: "restore" | "unlock";
      /** Only while the fallback is in use, without response details or addresses. */
      probe?: { checkedAtIso: string; failures: number; pending: boolean };
    } | null;
  };
  reconnect: {
    /** `WAN_AUTO_RECONNECT_AFTER_MIN` (`null`: off). */
    afterMin: number | null;
    /** Redials that reached the router in the last 24 h, of at most `maxPer24h`. */
    redialsLast24h: number;
    maxPer24h: number;
    /** No redial before this (the backoff step or the 24 h cap); `null` when nothing holds one back. */
    nextAllowedAtIso: string | null;
    /** The outage being timed (`null`: the WAN is up, or not seen down yet). */
    wanDownSinceIso: string | null;
  };
  /**
   * The watches of changed settings, whatever the two parts above are set to: those open, and how the
   * last one of each kind ended since this daemon started. Left out while there is neither.
   */
  settings?: { watching: SettingWatchStatus[]; ended: SettingWatchEnd[] };
}

/** The status of a daemon with both parts off (no `WanSelfHeal` is built). */
export const SELF_HEAL_OFF: SelfHealStatus = {
  lockRollback: { afterMin: null, watch: null },
  reconnect: { afterMin: null, redialsLast24h: 0, maxPer24h: RECONNECT_MAX_PER_DAY, nextAllowedAtIso: null, wanDownSinceIso: null },
};
