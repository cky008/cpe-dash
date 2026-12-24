import type { FiveGOption, NetworkMode } from "./cellular.ts";
import type { AntennaModeName, GlobalTelemetrySnapshot, GuardedBands, GuardedCells, PersistedLockState, WanRepairSkipReason } from "./cpe-domain.ts";
import type { WriteFeature } from "./features.ts";
import type { ReadbackOutcome, WriteCheck } from "./device-access.ts";
import type { DriverNetworkMode } from "./protocols/readings.ts";
import type { SmsAbilities, SmsFetchResult, SmsSendResult, SmsWireMessage } from "./sms/types.ts";

/**
 * What the scheduler, the router backend and the drivers say to each other, with none of them in it:
 * a write's context, its summary and the outcomes a driver hands back. Types only, so a driver never
 * imports the scheduler or the backend for a type (`test/import-cycles.test.ts`). The scheduler and
 * the backend export these under their old names as well.
 */

/** How soon a queued session runs. */
export type SchedulerPriority = "high" | "normal" | "low";

/**
 * What a write learns in its own session, once the gate looked at the model right before it: whether
 * this write goes through the brand's shared implementation, checked and read back (`generic`: an
 * experimental write on any model, and every write on a model nobody verified), the LTE bands such a
 * band lock may use, and the check the write fills in as it goes.
 */
export interface WriteContext {
  readonly generic: boolean;
  readonly lteBands: ReadonlyArray<number> | null;
  readonly check: WriteCheck;
  /** A switch may also activate a dormant list with its own opt-out. */
  readonly requireFeature?: (feature: WriteFeature) => void;
  /**
   * The gate once more, for the write and every feature `requireFeature` named. A generic write is
   * checked with it before its first command; a verified one only where its driver asks.
   */
  readonly verify?: () => void;
  /** Before each further, independent command after one was already sent. */
  readonly recheck?: () => void;
  /**
   * For a write with several written forms on record (`kind`: the driver's own name for the write): the
   * form that took on this router's model before, tried first, and where to note the one that took now.
   * Left out, or `null`: none known yet.
   */
  readonly forms?: { known(kind: string): string | null; took(kind: string, form: string): void };
}

export interface ControlSummary {
  zh: string;
  en: string;
  /** Attached to the `control:applied` event (RF lock controls). */
  lockState?: PersistedLockState;
  /** A request only freeing bands may leave an older lock in place. */
  widensOnly?: true;
  /** Only deliberate owner actions. Reconnects inside other operations must not change this. */
  wanIntent?: "data_off" | "data_on" | "flight_on" | "flight_off";
}

/** Login-free CPE endpoints that may be probed outside the admin session (no queue, no slot). */
export type PublicProbePath = "/api/monitoring/check-notifications";

/** The one thing a driver may ask without a login: a login-free endpoint, outside the admin session. */
export interface LoginFreeProbe {
  probePublic(path: PublicProbePath): Promise<string>;
}

/** A settings write the router accepted. */
export interface AcceptedSetting<T> {
  /** The value asked for. */
  value: T;
  /** What the write's own session read back (`none`: it did not read, as with the H168-383's antenna and mobile data). */
  readback: ReadbackOutcome;
}

export interface AntennaChoice {
  mode: AntennaModeName;
  rawCode: number;
}

/** The Wi-Fi 7 switches as sent, with what the same session read before and, where it reads back, after. */
export interface Wifi7Outcome extends Wifi7Switches {
  before: Wifi7Switches;
  /** The switches that went out: the second of two waits for the first to read back as asked. One that stayed behind has the value read last. */
  sent: ReadonlyArray<keyof Wifi7Switches>;
  /** Left out: not read back. `null`: the read-back failed. */
  observed?: Wifi7Switches | null;
}

export interface Wifi7Switches {
  mloEnable: boolean;
  dbhoEnable: boolean;
}

export interface NetworkModeOutcome extends LinkChangeOutcome<NetworkMode> {
  /** The router was in this mode already: there is nothing to put back, and nothing to watch. */
  unchanged?: true;
  /** Separate 5G preference to restore with the preferred mode, if the router reported it. */
  previous5gOption?: FiveGOption;
}

/** A change that may cut the WAN, with the value the setting had right before it. */
export interface LinkChangeOutcome<T> {
  /** Read in the write's own session before it wrote (`null`: the router did not say, so nothing can be put back). */
  previous: T | null;
}

export interface SmsListRequest {
  /** `full`: every stored message; `incremental`: the newest (a family that lists everything at once answers with all of them). */
  mode: "incremental" | "full";
  /** How many of the newest inbox messages an incremental listing asks for. */
  recentCount: number;
  /** Where the router lists per conversation: whether the conversation of `latest` is fetched as well. */
  expandThread: (latest: SmsWireMessage) => boolean;
  priority: SchedulerPriority;
}

export interface SmsListing extends SmsFetchResult {
  /** Every message the router stores is in `messages`: what is missing from it is gone from the router. */
  complete: boolean;
  /**
   * Who keeps a message's read state. `router`: the router does, and FengSui follows it. `fengsui`:
   * the router's interface cannot mark a message read, or marks every one it lists, so the state
   * FengSui holds is the one that counts.
   */
  readState: "router" | "fengsui";
  /** What this router's interface can do besides reading, learnt in the same session. */
  abilities: SmsAbilities;
}

export interface SmsUnreadPeek {
  unreadMessages: number;
  storageFull: boolean;
}

export interface SmsSendOutcome {
  result: SmsSendResult;
  /** Per recipient, the router's own copies read back in the session (empty: none read). */
  readBack: ReadonlyMap<string, SmsWireMessage[]>;
  /**
   * The router keeps a copy of what it sends, so the next sync brings it. `false`: it keeps none, and
   * the copy FengSui holds is the only one.
   */
  routerKeepsSent: boolean;
}

/** What a band lock may need of the daemon's own records (read inside the write's session, never before it queues). */
export interface LockContext {
  /** A pre-write read confirmed a release or an outside edit superseded the old watch. */
  observedRelease?: (state: PersistedLockState, cells: GuardedCells, superseded?: true) => void;
  /** An earlier step was accepted and read back, but a later step failed. */
  partlyApplied?(outcome: BandLockOutcome): void;
  /** The lock state FengSui last applied. */
  previousLock(): PersistedLockState;
  /** The independent band and mode targets still under observation. */
  guardedBands?(lockUpdatedAtIso: string): GuardedBands | undefined;
  /** Both sides of a two-cell watch, only while the matching watch is still open. */
  guardedCells?(lockUpdatedAtIso: string): GuardedCells | undefined;
  /** The latest poll. */
  cachedTelemetry(): GlobalTelemetrySnapshot | null;
}

/** Read inside the queued operation. Only confirmed releases may narrow an existing watch. */
export interface UnlockContext {
  observedRelease?: LockContext["observedRelease"];
  previous: PersistedLockState;
  guarded?: GuardedCells | undefined;
  partlyApplied(state: PersistedLockState, remaining?: GuardedCells): void;
}

export interface LockOutcome {
  /** Independent releases confirmed by this or a later reading. */
  releasedBands?: GuardedBands;
  /** No new restrictive setting compared with the pre-write reading. */
  widensOnly?: true;
  /** A mismatch confirmed that the router kept the old selection. Leave its existing watch untouched. */
  unchanged?: true;
  state: PersistedLockState;
  /** A setting read in this session no longer agrees with the previous lock. */
  previousChanged?: true;
  /** A later command replaced or released these radios' previous cell locks. */
  clearedCells?: readonly ("LTE" | "NR")[];
  /** The other radio retained a settled cell from an earlier watch. */
  retainedCell?: NonNullable<PersistedLockState["cellLock"]>;
  /**
   * The lock went out as an experimental write (a router nobody verified): whoever asked for it, it
   * is watched, and undone if the WAN stays down.
   */
  experimental: boolean;
}

export interface BandLockOutcome extends LockOutcome {
  /** A separate band mask may leave two existing owner cells unchanged. */
  retainedPeer?: NonNullable<PersistedLockState["cellLock"]>;
  guardedBands?: GuardedBands;
  /** The command released all remaining band and mode targets from this watch. */
  onlyCells?: true;
  /** The band setting the router had right before the lock (`null`: none to write back), what that undo writes back. */
  saved: SavedBandSetting | null;
}

/**
 * A band setting read in a band lock's own session right before the lock: the LTE bands, and the NR
 * bands and the network mode where the lock changes them (a part the lock leaves alone is left out,
 * and stays as it is when the setting is written back).
 */
export interface SavedBandSetting {
  /** The LTE mask, `all`, or null when only the independent NR side is to be restored. */
  lteMask: string | null;
  /** The NR bands: `"all"` or a hexadecimal band mask. */
  nrMask?: string;
  /** Modems with separate SA and NSA preferences can have different baselines. */
  nrNsaMask?: string;
  networkMode?: DriverNetworkMode;
  nrDisable?: 0 | 1 | 2;
}

export interface RollbackRequest {
  /** Scope of the pending band changes, including in-session confirmations. */
  guardedBands?: () => GuardedBands | undefined;
  observedRelease?: LockContext["observedRelease"];
  guardedCells?: GuardedCells;
  /** Only independent connectivity evidence can substitute for an unsupported router WAN read. */
  hostChecked?: true;
  /** The watch, its settings and any host evidence must still be current at the first write. */
  checkCurrent?: () => boolean;
  /** Compare identity fields already read in the rollback session. Never retain the raw values. */
  checkIdentity?: (model: string | null, imei: string | null) => "lock_changed" | "check_expired" | null;
  /** `updatedAtIso` of the lock the rollback is for. */
  lockUpdatedAtIso: string;
  /** The band setting to write back instead of clearing every lock. */
  restore?: SavedBandSetting | undefined;
  /** The kind of lock watched, where the watch knows it (left out: told by the lock state's mode). */
  kind?: "band" | "cell";
  /** The lock state FengSui holds now (a lock queued before the rollback may have replaced the one it is for). */
  currentLock(): PersistedLockState;
  /**
   * Told by a rollback that took part of the locks off before the router refused a write: what is left on
   * the router. The rollback still fails with the router's own error (its code, and that the router
   * answered, still count) and is tried again; the caller keeps what is left as the watched lock's state.
   */
  partlyUndone?(left: PersistedLockState, remainingCells?: GuardedCells): void;
}

/**
 * Result of an automatic WAN repair: written, or skipped for the reason read inside the session
 * (`lock_changed`: the router reports a different lock or a later write replaced the lock while queued;
 * `airplane_mode`: the radio was switched off on purpose).
 */
/** `restored`: a lock rollback wrote the saved band setting back (left out: every lock was cleared, or another repair). */
/** `readback`: what the write's own session read of it, where that is not the value it put back (left out: it is, or the repair does not say). */
export type WanRepairOutcome = { applied: true; lockState?: PersistedLockState; restored?: true; readback?: Exclude<ReadbackOutcome, "match"> } | { applied: false; skipped: WanRepairSkipReason | "lock_changed" | "airplane_mode" | "check_expired" };
