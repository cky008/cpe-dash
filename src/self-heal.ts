import { PartialRollbackConflict } from "./control-error.ts";
import type { LinkChange, LinkChangeKind } from "./cellular.ts";
import { type CpeControlService, type ExperimentalLockChange, type LinkChangeNotice, type SavedBandSetting, type WanRepairOutcome, linkSettingName } from "./cpe-controls.ts";
import { reportedWan } from "./router-status.ts";
import { LOCK_SETTLE_MS, bandsAfterReleases, confirmLteMaskRelease, lteMaskReplaced, type GlobalTelemetrySnapshot, type PersistedLockState } from "./cpe-domain.ts";
import type { DriverNetworkMode } from "./protocols/readings.ts";
import type { CpeMonitor } from "./cpe-monitor.ts";
import { runAsActor } from "./audit-log.ts";
import { type I18nKey, t } from "./i18n.ts";
import { sanitizeFreeText } from "./sanitize.ts";
import {
  CircuitBreakerOpenError,
  type ControlAppliedEvent,
  DeviceReadOnlyError,
  type MutexSessionScheduler,
  PeerDaemonStandbyError,
  SchedulerStoppedError,
  isRefusal,
} from "./scheduler.ts";
import { EXPERIMENT_GUARD_MIN, LOCK_CONFIRM_MS, RECONNECT_MAX_PER_DAY, type SelfHealStatus, type SettingWatchEnd, type SettingWatchOutcome } from "./self-heal-status.ts";
import { checkLockInternet, LOCK_PROBE_INTERVAL_MS, WAN_PROBE_FAILURES_BEFORE_DOWN } from "./wan-probe.ts";
import type { PauseBlock } from "./connection-pause.ts";
import { narrowedWatch } from "./state-store.ts";
import type { AlertEventRecord, SelfHealLockWatchState, SelfHealReconnectState, SelfHealTarget } from "./state-store.ts";

export { LOCK_CONFIRM_MS, RECONNECT_MAX_PER_DAY, SELF_HEAL_OFF, type SelfHealStatus } from "./self-heal-status.ts";

export interface WanSelfHealOptions {
  scheduler: MutexSessionScheduler;
  /** Source of `telemetry` events. */
  monitor: CpeMonitor;
  controls: Pick<CpeControlService, "getPersistedLockState" | "rollBackLocks" | "reconnectWan"> & Partial<Pick<CpeControlService, "revertLinkChange">>;
  /** Lock rollback window in ms (`0` keeps every lock: off); a function is read each time (the console's setting, else `LOCK_ROLLBACK_AFTER_MIN`). */
  lockRollbackAfterMs: number | (() => number);
  /** Redial after this long down, in ms (`0` never redials: off); a function as above (else `WAN_AUTO_RECONNECT_AFTER_MIN`). */
  reconnectAfterMs: number | (() => number);
  now?: () => number;
  log?: (line: string) => void;
  /** The optional internet check (`WAN_PROBE_URL`) has failed: a router reporting itself connected counts as down. */
  internetDown?: () => boolean;
  /** Fixed-target HTTPS checks are injected only by the daemon or a simulated transport. */
  lockProbeFetch?: typeof fetch;
  lockProbeEnabled?: () => boolean;
}

/** After the deadline a rollback that keeps being refused (human on the WebUI, router errors) gives up. */
export const ROLLBACK_GIVE_UP_MS = 60 * 60_000;
/**
 * How long the WAN may stay down after a band or cell lock on a router nobody verified before the
 * saved band setting is written back, or the locks are taken off.
 */
export const EXPERIMENT_GUARD_MS = EXPERIMENT_GUARD_MIN * 60_000;
/** Wait before trying again after a refusal or failure. */
export const SELF_HEAL_RETRY_MS = 60_000;
/** Gaps between redials of one outage: 10, 30, then 60 min. */
export const RECONNECT_BACKOFF_MS: ReadonlyArray<number> = [10 * 60_000, 30 * 60_000, 60 * 60_000];
const DAY_MS = 24 * 60 * 60_000;
/** Snapshots older than this (restored from disk at startup) never drive a write. */
const STALE_SNAPSHOT_MS = 2 * 60_000;
const MAX_ROLLBACK_FAILURES = 3;

interface LockWatch {
  lockUpdatedAtIso: string;
  armedAtMs: number;
  deadlineMs: number;
  /** A lock on a router nobody verified: watched at least this long whatever the rollback setting says (0: none). */
  minWindowMs: number;
  /** Such a band lock: the band setting from before it, written back instead of clearing every lock (`null`: none). */
  restore: SavedBandSetting | null;
  /** Such a lock's kind, where known. */
  kind?: "band" | "cell";
  upSinceMs: number | null;
  lastOnlineMs?: number;
  /** Recovery invalidates failed checks, but never removes the per-lock rate limit. */
  lastProbeAt?: number;
  retryAtMs: number;
  failures: number;
}

/** The setting from before the first of two band locks, with the 5G bands from the second where the first left them alone. */
function mergeSaved(first: SavedBandSetting, second: SavedBandSetting | null): SavedBandSetting {
  const nrMask = first.nrMask ?? second?.nrMask;
  const nrNsaMask = first.nrNsaMask ?? second?.nrNsaMask;
  const networkMode = first.networkMode ?? second?.networkMode;
  const nrDisable = first.networkMode ? first.nrDisable : second?.nrDisable;
  return { ...(nrDisable === undefined ? {} : { nrDisable }), lteMask: first.lteMask ?? second?.lteMask ?? null, ...(nrMask === undefined ? {} : { nrMask }), ...(nrNsaMask === undefined ? {} : { nrNsaMask }), ...(networkMode === undefined ? {} : { networkMode }) };
}

/** Never reimpose a restriction explicitly released while changing
 * another setting. A rejected or incomplete command keeps its baseline. */
function afterReleases(saved: SavedBandSetting | null, releases: ExperimentalLockChange["releasedBands"], active: ExperimentalLockChange["guardedBands"]): SavedBandSetting | null {
  if (!saved || !releases) return saved;
  const next = { ...saved };
  // The combined driver form needs an LTE value even when keeping it.
  if (releases.lte) next.lteMask = "all";
  if (releases.nr) {
    if (active?.nr) {
      next.nrMask = "all";
      if (next.nrNsaMask !== undefined) next.nrNsaMask = "all";
    } else {
      delete next.nrMask;
      delete next.nrNsaMask;
    }
  }
  if (releases.networkMode) {
    delete next.nrDisable;
    if (active?.networkMode) next.networkMode = "auto";
    else delete next.networkMode;
  }
  return next;
}

/** A cellular setting watched after a change that can cut the WAN, and what it is put back to. */
interface LinkWatch {
  kind: LinkChangeKind;
  /** `null`: no value was read before the change, so the watch can only say so. */
  change: LinkChange | null;
  armedAtMs: number;
  deadlineMs: number;
  upSinceMs: number | null;
  /** The last poll that saw the WAN up: a gap after it breaks the proof, as with a lock. */
  lastOnlineMs?: number;
  retryAtMs: number;
  failures: number;
}

/**
 * WAN self-healing. Two opt-in parts (both default off, because they write to the router without a
 * human request):
 *
 * - **Lock rollback** (`LOCK_ROLLBACK_AFTER_MIN`): after a band or cell lock, the WAN must come back
 *   and stay up for 2 min; if it is still down when the window ends, every lock is cleared once.
 * - **Reconnect** (`WAN_AUTO_RECONNECT_AFTER_MIN`): a WAN down that long is redialled, then again
 *   after 10, 30 and 60 min, at most 4 times in 24 h (kept in state.json, so a restart neither
 *   refills the budget nor shortens the wait). Never a reboot.
 *
 * And one part that is always on, because the write it undoes was never checked on a real router:
 *
 * - **Experimental lock fallback** (`guardExperimentalLock`): a band or cell lock on a router nobody
 *   verified, asked for through the console, a token, an AI agent or Telegram alike, is watched for
 *   `EXPERIMENT_GUARD_MS` whatever the rollback setting says. Still down then, a band lock is put
 *   back to the bands read right before it, and a cell lock (or a band lock with nothing read) is
 *   taken off.
 *
 * - **Setting fallback** (`guardLinkChange`): a change of the SIM slot, the network mode, the operator
 *   selection or the access point, on any router and whoever asked for it, is watched the same
 *   `EXPERIMENT_GUARD_MS`. Still down then, the setting is put back to the value read right before
 *   the change, once; with no such value read, an alert says so and nothing is written. Airplane mode
 *   and mobile data off are deliberate disconnects: never undone, and a setting is not put back while
 *   either is on.
 *
 * The lock watch is kept in state.json too, the fallback's saved bands with it: a restart picks up a
 * watch still open (until the rollback, or giving up an hour after the deadline) and never re-arms a
 * lock the WAN proved.
 *
 * All act only on fresh telemetry, go through the control queue (so a human logged into the WebUI
 * is never overridden and the breaker is respected), re-read the WAN and the mobile-data switch
 * inside the session, and raise an alert for every write. On a router of an unverified model the
 * write gate refuses what it has no open write for: nothing is written, and one
 * `SELF_HEAL_READ_ONLY` alert per outage or lock says what would have been done.
 */
export class WanSelfHeal {
  readonly scheduler: MutexSessionScheduler;
  readonly monitor: CpeMonitor;
  readonly controls: WanSelfHealOptions["controls"];
  readonly #lockRollbackAfterMs: () => number;
  readonly #reconnectAfterMs: () => number;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #internetDown: () => boolean;
  readonly #evidenceGapMs: number;
  readonly #probeFetch: typeof fetch | undefined;
  readonly #probeEnabled: () => boolean;
  #probe: { at: number; failures: number; pending: boolean; controller: AbortController } | null = null;

  #started = false;
  #busy: Promise<void> | null = null;
  #activeLock: LockWatch | null = null;
  // A preparatory read can retire the last target even when the new
  // command is refused. Observe that decision before merging any watches.
  get #lockWatch(): LockWatch | null {
    const active = this.#activeLock;
    if (active && active.minWindowMs > 0) {
      const current = watchRecordFor(this.scheduler.stateStore.getState().selfHealLockWatch, active.lockUpdatedAtIso);
      if (current?.settled) return null;
      if (current?.guard && current.kind === "cell" && active.kind === "band") {
        active.kind = "cell";
        active.restore = null;
      }
    }
    return active;
  }
  /** A change of policy or a recovery while queued also cancels a router-only decision. */
  #decisionVersion = 0;
  #manualOnline: { since: number; last: number } | null = null;
  /** The settings watched after a change that can cut the WAN, one per kind. */
  readonly #linkWatches = new Map<LinkChangeKind, LinkWatch>();
  /** How the last watch of each kind ended (in memory: a restart starts with none). */
  readonly #linkEnds = new Map<LinkChangeKind, SettingWatchEnd>();
  #downSinceMs: number | null = null;
  /** Whether this router has ever said if the WAN is up, and since when its polls have not (`null`: the last one did). */
  #statusSeen = false;
  #statuslessSinceMs: number | null = null;
  #reconnects: number[] = [];
  #backoffIndex = 0;
  #nextReconnectAtMs = 0;
  /** The redials and backoff step last saved, to write state.json only when they change. */
  #savedReconnects = budgetKey([], 0);
  #exhaustedAlerted = false;
  /** The `SELF_HEAL_READ_ONLY` alert of this outage was raised (the gate refuses the redial on this unverified model). */
  #readOnlyAlerted = false;
  #lastFailure: string | null = null;

  readonly #onTelemetry = (snap: GlobalTelemetrySnapshot): void => {
    void this.ingestTelemetry(snap);
  };

  readonly #onControl = (event: ControlAppliedEvent): void => {
    this.noteControl(event);
  };

  constructor(opts: WanSelfHealOptions) {
    this.scheduler = opts.scheduler;
    this.monitor = opts.monitor;
    // Allow normal spacing on a slow poll schedule, plus one check interval for jitter.
    this.#evidenceGapMs = Math.max(3 * LOCK_PROBE_INTERVAL_MS, this.monitor.pollIntervalMs + LOCK_PROBE_INTERVAL_MS);
    this.controls = opts.controls;
    const rollback = opts.lockRollbackAfterMs;
    const redial = opts.reconnectAfterMs;
    this.#lockRollbackAfterMs = typeof rollback === "function" ? rollback : () => rollback;
    this.#reconnectAfterMs = typeof redial === "function" ? redial : () => redial;
    this.#now = opts.now ?? Date.now;
    this.#log = opts.log ?? (() => undefined);
    this.#internetDown = opts.internetDown ?? (() => false);
    this.#probeFetch = opts.lockProbeFetch;
    this.#probeEnabled = opts.lockProbeEnabled ?? (() => true);
  }

  get lockRollbackAfterMs(): number {
    return Math.max(0, this.#lockRollbackAfterMs());
  }

  get reconnectAfterMs(): number {
    return Math.max(0, this.#reconnectAfterMs());
  }

  get enabled(): boolean {
    return this.lockRollbackAfterMs > 0 || this.reconnectAfterMs > 0;
  }

  /** When the watched lock is rolled back if the WAN is still down (`null`: no lock is watched). */
  get lockDeadlineMs(): number | null {
    return this.#lockWatch?.deadlineMs ?? null;
  }

  /** What it will do next: the open lock window and the redial budget (read-only, from memory). */
  status(): SelfHealStatus {
    const now = this.#now();
    const iso = (ms: number): string => new Date(ms).toISOString();
    const watch = this.#lockWatch;
    const redialing = this.reconnectAfterMs > 0;
    const recent = this.#reconnects.filter((ts) => now - ts < DAY_MS).sort((a, b) => a - b);
    // The day's cap also holds one back: until enough of the last 24 h's redials have aged out
    const capUntil = recent.length >= RECONNECT_MAX_PER_DAY ? (recent[recent.length - RECONNECT_MAX_PER_DAY] ?? now) + DAY_MS : 0;
    const next = Number.isFinite(this.#nextReconnectAtMs) ? Math.max(this.#nextReconnectAtMs, capUntil) : this.#nextReconnectAtMs;
    const watching = [...this.#linkWatches.values()].map((link) => ({
      kind: link.kind,
      changedAtIso: iso(link.armedAtMs),
      deadlineIso: iso(link.deadlineMs),
      wanUpSinceIso: link.upSinceMs === null ? null : iso(link.upSinceMs),
      restorable: link.change !== null,
    }));
    const ended = [...this.#linkEnds.values()].map((end) => ({ ...end }));
    return {
      ...(watching.length + ended.length > 0 ? { settings: { watching, ended } } : {}),
      lockRollback: {
        ...(this.#probeFetch ? { probeEnabled: this.#probeEnabled() } : {}),
        afterMin: this.lockRollbackAfterMs > 0 ? Math.round(this.lockRollbackAfterMs / 60_000) : null,
        watch: watch
          ? {
              lockUpdatedAtIso: watch.lockUpdatedAtIso,
              deadlineIso: iso(watch.deadlineMs),
              wanUpSinceIso: watch.upSinceMs === null ? null : iso(watch.upSinceMs),
              undo: watch.restore === null ? "unlock" : "restore",
              ...(this.#probe ? { probe: { checkedAtIso: iso(this.#probe.at), failures: this.#probe.failures, pending: this.#probe.pending } } : {}),
            }
          : null,
      },
      reconnect: {
        afterMin: redialing ? Math.round(this.reconnectAfterMs / 60_000) : null,
        redialsLast24h: recent.length,
        maxPer24h: RECONNECT_MAX_PER_DAY,
        nextAllowedAtIso: redialing && Number.isFinite(next) && next > now ? iso(next) : null,
        wanDownSinceIso: redialing && this.#downSinceMs !== null ? iso(this.#downSinceMs) : null,
      },
    };
  }

  /**
   * Listen even while both parts are off: the console can turn either on at any time, and nothing is
   * written to the router unless one is on.
   */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.scheduler.on("control:applied", this.#onControl);
    this.scheduler.on("connection:changed", this.#onAnotherRouter);
    this.scheduler.on("device:changed", this.#onAnotherRouter);
    this.monitor.on("telemetry", this.#onTelemetry);
    // The redials of the last 24 h count whenever redialing is on, so the budget is read even while it is off
    this.#restoreReconnects(this.scheduler.stateStore.getState().selfHealReconnect);
    this.#pickUpLockInPlace();
    this.#pickUpLinkWatches();
    // Older versions only saved the last reading. Migrate its identity before a new
    // identification or poll can replace it.
    if ((this.#lockWatch || this.#linkWatches.size) && !this.scheduler.stateStore.getState().selfHealTarget) {
      this.#saveTarget(this.#target(this.monitor.getCachedTelemetry(), true));
    }
  }

  /**
   * The settings changed (in the console): turning the rollback off ends an open watch without a write, a
   * new window moves the deadline of the lock being watched, and a lock already in place is picked up
   * if it is still inside the new window. Redialing reads its setting on every snapshot.
   */
  reconfigure(): void {
    this.#decisionVersion += 1;
    const watch = this.#lockWatch;
    if (!this.#probeEnabled() && this.#probe) {
      this.#resetLockProbe();
      if (watch) watch.upSinceMs = null;
    }
    if (watch && this.lockRollbackAfterMs <= 0 && watch.minWindowMs <= 0) {
      this.#setWatch(null);
      this.#log("[self-heal] lock rollback turned off; the lock in place is kept");
    } else if (watch) {
      watch.deadlineMs = watch.armedAtMs + Math.max(this.lockRollbackAfterMs, watch.minWindowMs);
    } else {
      this.#pickUpLockInPlace();
    }
  }

  /**
   * At a start (deploy, crash) or when the rollback is turned on: watch the lock in place. One still open
   * runs to its end, one that ended stays ended; a lock with no record (from before it was kept) only inside the window.
   */
  #pickUpLockInPlace(): void {
    if (!this.#started) return;
    const lock = this.controls.getPersistedLockState();
    if (lock.mode === "unlocked") return;
    const appliedMs = Date.parse(lock.updatedAtIso);
    const record = watchRecordFor(this.scheduler.stateStore.getState().selfHealLockWatch, lock.updatedAtIso);
    // The 3 minutes of a lock on a router nobody verified go on across a restart, rollback on or off
    const guardMs = record?.guard === true ? EXPERIMENT_GUARD_MS : 0;
    const windowMs = Math.max(this.lockRollbackAfterMs, guardMs);
    if (windowMs <= 0) return;
    const openForMs = record ? windowMs + ROLLBACK_GIVE_UP_MS : windowMs;
    if (!record?.settled && Number.isFinite(appliedMs) && this.#now() - appliedMs < openForMs) this.#arm(lock, appliedMs, guardMs, guardMs > 0 ? savedSettingOf(record) : null, guardMs > 0 && (record?.kind === "band" || record?.kind === "cell") ? record.kind : undefined);
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    this.#decisionVersion += 1;
    this.#resetLockProbe();
    this.scheduler.off("control:applied", this.#onControl);
    this.scheduler.off("connection:changed", this.#onAnotherRouter);
    this.scheduler.off("device:changed", this.#onAnotherRouter);
    this.monitor.off("telemetry", this.#onTelemetry);
    await this.#busy;
  }

  /** Use only observations of the current router. Firmware can omit the identifier
   * for an individual poll even on a modem which normally reports one. */
  #target(snap: GlobalTelemetrySnapshot | null, fresh: boolean): SelfHealTarget {
    const device = this.scheduler.device;
    const confirmed = device.confirmed ? device.current?.model : undefined;
    const name = snap?.device.deviceName?.trim();
    const model = fresh ? name || confirmed : confirmed || name;
    const imei = snap && !snap.device.sensitiveRedacted && (!confirmed || !name || confirmed === name) ? snap.device.imei?.trim() : "";
    return this.#targetOf(model, imei);
  }

  #targetOf(model?: string | null, imei?: string | null): SelfHealTarget {
    return {
      connection: this.scheduler.routerKey(),
      ...(model ? { model: this.scheduler.routerKey(model) } : {}),
      ...(imei ? { hardware: this.scheduler.routerKey("", imei) } : {}),
    };
  }

  #saveTarget(target: SelfHealTarget | null): void {
    this.scheduler.stateStore.update({ selfHealTarget: target });
    void this.scheduler.stateStore.flushAsync().catch(() => undefined);
  }

  /** All active watches share one router. An explicit change disarms the old ones
   * before a new action can inherit settings read from a different device. */
  #bindChange(replacingLock = false): void {
    const next = this.#target(this.monitor.getCachedTelemetry(), false);
    const stored = this.scheduler.stateStore.getState().selfHealTarget;
    if (stored && differentTarget(stored, next)) this.#retireTarget(replacingLock);
    const previous = this.scheduler.stateStore.getState().selfHealTarget;
    if (!previous || (!previous.hardware && next.hardware) || (!previous.model && next.model)) this.#saveTarget({ ...previous, ...next });
  }

  #acceptRouter(snap: GlobalTelemetrySnapshot, at: number): boolean {
    const stored = this.scheduler.stateStore.getState().selfHealTarget;
    const current = this.#target(snap, true);
    if (stored && differentTarget(stored, current)) {
      this.#onAnotherRouter();
      return false;
    }
    if (stored && incompleteTarget(stored, current)) {
      this.#decisionVersion += 1;
      this.#resetLockProbe();
      if (this.#lockWatch) {
        this.#lockWatch.upSinceMs = null;
        if (at - this.#lockWatch.deadlineMs > ROLLBACK_GIVE_UP_MS) this.#expireLock(this.#lockWatch);
      }
      for (const link of this.#linkWatches.values()) {
        link.upSinceMs = null;
        if (at - link.deadlineMs > ROLLBACK_GIVE_UP_MS) this.#endLinkWatch(link, "stopped");
      }
      return false;
    }
    if (!stored || (!stored.model && current.model) || (!stored.hardware && current.hardware)) this.#saveTarget({ ...stored, ...current });
    return true;
  }

  /**
   * A band or cell lock on a router nobody verified, whoever asked for it: if the WAN is down and
   * not back within `EXPERIMENT_GUARD_MS`, whatever the self-healing settings say, a band lock is put
   * back to the band setting read right before it in the lock's own session (the LTE bands, and the NR
   * bands and the network mode where the lock changed them), and a cell lock (or a band lock with no
   * setting to write back) is taken off. A lock the WAN proves (up 2 min) is kept, as with the lock
   * rollback. Never a reboot.
   */
  guardExperimentalLock(change: ExperimentalLockChange): void {
    if (change.lock.mode === "unlocked") {
      if (this.#lockWatch) this.#setWatch(null);
      return;
    }
    this.#bindChange(true);
    // Releasing bands cannot turn a superseded cell-only watch into
    // permission to clear every remaining band and the network mode.
    const retainedCell = change.widensOnly && (this.#lockWatch?.kind === "cell" || change.onlyCells);
    if (retainedCell && this.#lockWatch) {
      const prior = watchRecordFor(this.scheduler.stateStore.getState().selfHealLockWatch, this.#lockWatch.lockUpdatedAtIso);
      if (change.previousChanged || change.lock.mode !== "cell_lock" || !retainsGuardedCell(prior, change.lock.cellLock)) {
        this.#settleRetainedLock(change.lock);
        return;
      }
    }
    const appliedMs = Date.parse(change.lock.updatedAtIso);
    const at = Number.isFinite(appliedMs) ? appliedMs : this.#now();
    // A replacement made outside FengSui ends the old recovery chain.
    // The following restriction may start a fresh watch from its own snapshot.
    if (change.previousChanged && this.#lockWatch) this.#setWatch(null);
    const kind = change.cell || retainedCell ? ("cell" as const) : ("band" as const);
    // A watch still open from an earlier experimental lock: the WAN has not proved that lock, so what the
    // rollback puts back stays the setting from before it (read right after it, the new one would restore it)
    const open = this.#lockWatch !== null && this.#lockWatch.minWindowMs > 0 ? this.#lockWatch : null;
    if (open) {
      const bothBands = open.kind !== "cell" && kind === "band";
      const restore = bothBands && open.restore !== null && (change.widensOnly || change.saved !== null) ? mergeSaved(open.restore, change.saved) : null;
      const prior = watchRecordFor(this.scheduler.stateStore.getState().selfHealLockWatch, open.lockUpdatedAtIso)?.guardedBands;
      if (restore && change.saved && prior && change.guardedBands) {
        // A radio released and then restricted anew must use its *new*
        // baseline even while the other radio is still under observation.
        if (!prior.lte && change.guardedBands.lte) restore.lteMask = change.saved.lteMask;
        if (!prior.networkMode && change.guardedBands.networkMode && change.saved.networkMode) {
          restore.networkMode = change.saved.networkMode;
          if (change.saved.nrDisable === undefined) delete restore.nrDisable;
          else restore.nrDisable = change.saved.nrDisable;
        }
        if (!prior.nr && change.guardedBands.nr && change.saved.nrMask !== undefined) {
          restore.nrMask = change.saved.nrMask;
          if (change.saved.nrNsaMask !== undefined) restore.nrNsaMask = change.saved.nrNsaMask;
        }
      }
      // Mixed kinds, or nothing saved: every lock comes off ("band"); two cell locks: the cell locks only
      const narrowed = change.cell && change.releasedBands ? bandsAfterReleases(prior, change.releasedBands) : undefined;
      const cellsOnly = retainedCell || (narrowed && !Object.keys(narrowed).length);
      const merged = !cellsOnly && (bothBands || open.kind !== kind) ? ("band" as const) : kind;
      // The new lock gets its own window and must prove itself (2 min up) like the first
      const deadlineMs = Math.max(open.deadlineMs, at + Math.max(this.lockRollbackAfterMs, EXPERIMENT_GUARD_MS));
      this.#setWatch({ ...open, lockUpdatedAtIso: change.lock.updatedAtIso, armedAtMs: at, deadlineMs, upSinceMs: null, retryAtMs: 0, failures: 0, restore: afterReleases(restore, change.releasedBands, change.guardedBands), kind: merged }, { cell: change.cell ? change.lock.cellLock : null, cleared: change.clearedCells, retained: change.retainedCells, bands: narrowed ?? change.guardedBands });
      return;
    }
    if (change.widensOnly) {
      // A partially applied command can reach this callback without an applied event.
      if (!this.#lockWatch) this.#settleRetainedLock(change.lock, change.retainedCells);
      return;
    }
    this.#arm(change.lock, at, EXPERIMENT_GUARD_MS, change.saved, kind, change.retainedCells, change.guardedBands);
  }

  /**
   * A change of the SIM slot, the network mode, the operator selection or the access point, whoever
   * asked for it: if the WAN is down and not back within `EXPERIMENT_GUARD_MS`, the setting is put back
   * to the value it had right before the change. A second change of the same setting inside the watch
   * keeps the value from before the first one: the last the WAN was seen up with.
   *
   * Choosing again what is already in use does not come here (the same operator over a named technology
   * does: that can be a change), so it neither opens a watch nor extends
   * an open one: where it makes the router attach again just before the deadline, the earlier change
   * can be put back. The session that would put it back reads the WAN first and writes nothing if it is up.
   */
  guardLinkChange(notice: LinkChangeNotice): void {
    this.#bindChange();
    const open = this.#linkWatches.get(notice.kind);
    const armedAtMs = Number.isFinite(notice.appliedAtMs) ? notice.appliedAtMs : this.#now();
    this.#linkEnds.delete(notice.kind);
    this.#linkWatches.set(notice.kind, {
      kind: notice.kind,
      change: open?.change ?? notice.change,
      armedAtMs,
      deadlineMs: armedAtMs + EXPERIMENT_GUARD_MS,
      upSinceMs: null,
      retryAtMs: 0,
      failures: 0,
    });
    this.#saveLinkWatches();
  }

  /**
   * What keeps the connection from being paused: a lock or a setting still watched, which a paused
   * connection could not put back (`null`: nothing is watched). `untilIso` is the last deadline.
   */
  pauseBlock(): PauseBlock | null {
    const deadlines = [...(this.#lockWatch ? [this.#lockWatch.deadlineMs] : []), ...[...this.#linkWatches.values()].map((watch) => watch.deadlineMs)];
    if (deadlines.length === 0) return null;
    const last = Math.max(...deadlines);
    return { reason: "watch", untilIso: Number.isFinite(last) ? new Date(last).toISOString() : null };
  }

  /** The settings still watched. */
  get linkWatches(): Array<{ kind: LinkChangeKind; deadlineMs: number; restorable: boolean }> {
    return [...this.#linkWatches.values()].map((watch) => ({ kind: watch.kind, deadlineMs: watch.deadlineMs, restorable: watch.change !== null }));
  }

  /** At a start: carry on with the watches an earlier run left open (until an hour past their deadline). */
  #pickUpLinkWatches(): void {
    const now = this.#now();
    for (const saved of this.scheduler.stateStore.getState().selfHealLinkWatches) {
      const deadlineMs = saved.armedAtMs + EXPERIMENT_GUARD_MS;
      if (now - deadlineMs > ROLLBACK_GIVE_UP_MS || saved.armedAtMs - now > EXPERIMENT_GUARD_MS) continue;
      this.#linkWatches.set(saved.kind, { kind: saved.kind, change: saved.change, armedAtMs: saved.armedAtMs, deadlineMs, upSinceMs: null, retryAtMs: 0, failures: 0 });
    }
    this.#saveLinkWatches();
  }

  #endLinkWatch(watch: LinkWatch, outcome: SettingWatchOutcome, unconfirmed = false): void {
    // A newer change of the same setting may have taken over while a way back waited: that one is still open
    if (this.#linkWatches.get(watch.kind) === watch) {
      this.#linkWatches.delete(watch.kind);
      this.#linkEnds.set(watch.kind, { kind: watch.kind, changedAtIso: new Date(watch.armedAtMs).toISOString(), endedAtIso: new Date(this.#now()).toISOString(), outcome, ...(unconfirmed ? { unconfirmed } : {}) });
    }
    this.#saveLinkWatches();
  }

  /** The open watches go to state.json whenever one opens or ends (a few times per change). */
  #saveLinkWatches(): void {
    const next = [...this.#linkWatches.values()].map((watch) => ({ kind: watch.kind, change: watch.change, armedAtMs: watch.armedAtMs }));
    const stored = this.scheduler.stateStore.getState().selfHealLinkWatches;
    if (JSON.stringify(stored) === JSON.stringify(next)) return;
    this.scheduler.stateStore.update({ selfHealLinkWatches: next });
    void this.scheduler.stateStore.flushAsync().catch(() => undefined);
  }

  /** The watch that has something to do at this snapshot (the WAN proving a change, or its deadline). */
  #watchLinks(up: boolean, at: number): Promise<void> | null {
    for (const watch of [...this.#linkWatches.values()]) {
      if (at < watch.armedAtMs) continue;
      if (up) {
        // Long past its deadline with polls too far apart to prove anything: up now, so nothing to put back
        if (at - watch.deadlineMs > ROLLBACK_GIVE_UP_MS) {
          this.#endLinkWatch(watch, "stopped");
          continue;
        }
        // Two readings with a silence between them are not two minutes online
        const gap = at - (watch.lastOnlineMs ?? at);
        if (gap < 0 || gap > this.#evidenceGapMs) watch.upSinceMs = null;
        watch.lastOnlineMs = at;
        watch.upSinceMs ??= at;
        if (at - watch.upSinceMs >= LOCK_CONFIRM_MS) {
          this.#endLinkWatch(watch, "kept");
          this.#log(`[self-heal] WAN stayed up after the ${watch.kind} change; keeping it`);
        }
        continue;
      }
      watch.upSinceMs = null;
      if (at < watch.deadlineMs || at < watch.retryAtMs) continue;
      const minutes = Math.round((at - watch.armedAtMs) / 60_000);
      if (watch.change === null) {
        this.#endLinkWatch(watch, "no_previous");
        this.#raiseLink("warning", "SETTING_NOT_ROLLED_BACK", "alerts.link_change_not_rolled_back", watch.kind, { minutes });
        continue;
      }
      if (at - watch.deadlineMs > ROLLBACK_GIVE_UP_MS) {
        this.#endLinkWatch(watch, "failed");
        this.#raiseLink("critical", "SETTING_ROLLBACK_FAILED", "alerts.link_change_rollback_failed", watch.kind, { reason: this.#lastFailure ?? "timeout" });
        continue;
      }
      return this.#revertLink(watch, watch.change, at);
    }
    return null;
  }

  async #revertLink(watch: LinkWatch, change: LinkChange, at: number): Promise<void> {
    const failed = (reason: string): void => {
      this.#endLinkWatch(watch, "failed");
      this.#raiseLink("critical", "SETTING_ROLLBACK_FAILED", "alerts.link_change_rollback_failed", watch.kind, { reason });
    };
    let outcome: WanRepairOutcome;
    try {
      const revert = this.controls.revertLinkChange;
      if (!revert) throw new Error("no way back is wired");
      outcome = await runAsActor({ channel: "self-heal" }, () => revert.call(this.controls, change));
    } catch (err) {
      const reason = describe(err);
      this.#noteFailure(`${watch.kind} fallback`, reason);
      // The gate refuses the write now (turned off meanwhile), the breaker is latched, or another daemon leads: no retry reaches the router
      if (err instanceof DeviceReadOnlyError || err instanceof CircuitBreakerOpenError || err instanceof PeerDaemonStandbyError) return failed(reason);
      watch.retryAtMs = at + SELF_HEAL_RETRY_MS;
      // A human on the router's page, or any other refusal that sent nothing, is not a failure: wait and try again
      if (!isWaitNotFailure(err)) watch.failures += 1;
      if (watch.failures >= MAX_ROLLBACK_FAILURES) failed(reason);
      return;
    }
    this.#lastFailure = null;
    if (!outcome.applied) {
      if (outcome.skipped === "wan_up") {
        watch.upSinceMs = at;
        watch.lastOnlineMs = at;
        watch.retryAtMs = at + SELF_HEAL_RETRY_MS;
      } else {
        // Mobile data or the radio is switched off on purpose: the outage is not this change's doing
        this.#endLinkWatch(watch, "stopped");
        this.#log(`[self-heal] ${outcome.skipped === "airplane_mode" ? "airplane mode is on" : "mobile data is switched off"}; not putting the ${watch.kind} change back`);
      }
      return;
    }
    // The router took the request; whether it is back at the earlier value is what the same session read afterwards
    const unconfirmed = outcome.readback !== undefined;
    this.#endLinkWatch(watch, "restored", unconfirmed);
    // The modem needs time to attach again before a redial could help
    this.#downSinceMs = at;
    this.#raiseLink("warning", "SETTING_ROLLED_BACK", unconfirmed ? "alerts.link_change_restore_unconfirmed" : "alerts.link_change_rolled_back", watch.kind, { minutes: Math.round((at - watch.armedAtMs) / 60_000) });
  }

  #raiseLink(severity: AlertEventRecord["severity"], code: string, key: I18nKey, kind: LinkChangeKind, params: Readonly<Record<string, string | number>>): void {
    this.scheduler.raiseAlert({
      severity,
      code,
      messageZh: t("zh-CN", key, { ...params, setting: linkSettingName("zh-CN", kind) }),
      messageEn: t("en", key, { ...params, setting: linkSettingName("en", kind) }),
    });
  }

  #noteIntent(intent: NonNullable<ControlAppliedEvent["wanIntent"]>, mismatch: boolean): void {
    this.#bindChange();
    const target = this.scheduler.stateStore.getState().selfHealTarget;
    if (!target) return;
    const { disconnected, ...key } = target;
    const next = { data: false, flight: false, ...disconnected };
    const off = intent === "data_off" || intent === "flight_on";
    if (!off && mismatch) return;
    if (intent === "data_off" || intent === "data_on") next.data = off;
    else next.flight = off;
    this.#saveTarget(next.data || next.flight ? { ...key, disconnected: next } : key);
    this.#manualOnline = null;
    this.#downSinceMs = null;
    if (!off) return;
    this.#decisionVersion += 1;
    if (this.#lockWatch) this.#endWatch(this.#lockWatch);
    for (const link of this.#linkWatches.values()) this.#endLinkWatch(link, "stopped");
  }

  /** Some modems report only a disconnected PPP link, not the owner's switch.
   * Keep respecting that choice until explicitly reversed or sustained recovery. */
  #stillDisconnected(at: number, up: boolean): boolean {
    const target = this.scheduler.stateStore.getState().selfHealTarget;
    if (!target?.disconnected) return false;
    const last = this.#manualOnline;
    if (!up) this.#manualOnline = null;
    else if (!last || at < last.last || at - last.last > this.#evidenceGapMs) this.#manualOnline = { since: at, last: at };
    else if (at - last.since >= LOCK_CONFIRM_MS) {
      const connected = { ...target };
      delete connected.disconnected;
      this.#saveTarget(connected);
      this.#manualOnline = null;
      return false;
    } else last.last = at;
    return true;
  }

  /** Arm the rollback for a new lock; any unlock (by anyone, through FengSui) disarms it. */
  noteControl(event: ControlAppliedEvent): void {
    if (event.wanIntent) this.#noteIntent(event.wanIntent, event.check?.readback === "mismatch");
    const lock = event.lockState;
    if (!lock) return;
    if (lock.mode === "unlocked") {
      this.#setWatch(null);
    } else if (event.action === "lock_band" || event.action === "lock_cell") {
      this.#bindChange(true);
      if (event.widensOnly && !this.#lockWatch) {
        this.#settleRetainedLock(lock);
        return;
      }
      if (this.lockRollbackAfterMs <= 0) return;
      // An experimental lock's watch still open keeps its saved setting: the experimental lock that follows carries it on
      if (this.#lockWatch !== null && this.#lockWatch.minWindowMs > 0) return;
      const appliedMs = Date.parse(lock.updatedAtIso);
      this.#arm(lock, Number.isFinite(appliedMs) ? appliedMs : this.#now());
    }
  }

  /**
   * A router that does not say whether the WAN is up (some models report no connection state at all): a
   * watch without another source of evidence could never be settled, and would keep the connection from being paused for good. At its
   * deadline it ends without a write, since nothing shows the change cut the WAN. One that has ever said
   * it is waited for until the same upper bound as a refused rollback.
   */
  #watchWithoutStatus(at: number, probingLock: boolean): void {
    this.#statuslessSinceMs ??= at;
    if (this.#busy) return;
    const lock = this.#lockWatch;
    if (this.#statusSeen || at - this.#statuslessSinceMs < LOCK_CONFIRM_MS) {
      if (!probingLock && lock && at - lock.deadlineMs > ROLLBACK_GIVE_UP_MS) this.#expireLock(lock);
      for (const watch of this.#linkWatches.values()) {
        if (at - watch.deadlineMs <= ROLLBACK_GIVE_UP_MS) continue;
        this.#endLinkWatch(watch, "failed");
        this.#raiseLink("critical", "SETTING_ROLLBACK_FAILED", "alerts.link_change_rollback_failed", watch.kind, { reason: "timeout" });
      }
      return;
    }
    if (!probingLock && lock && at >= lock.deadlineMs) {
      this.#endWatch(lock);
      this.#log("[self-heal] this router does not say whether the WAN is up; keeping the lock");
    }
    for (const watch of [...this.#linkWatches.values()]) {
      if (at < watch.deadlineMs) continue;
      this.#endLinkWatch(watch, "no_status");
      this.#log(`[self-heal] this router does not say whether the WAN is up; keeping the ${watch.kind} change`);
    }
  }

  #resetLockProbe(): void {
    this.#probe?.controller.abort();
    this.#probe = null;
  }

  /** Only lock watches consult the host's route. A fresh round can establish reachability
   * or supply one negative observation. Cached failures never trigger a router write. */
  async #probeLock(watch: LockWatch, at: number, transport: typeof fetch, reported: boolean): Promise<void> {
    const previous = this.#probe;
    watch.lastProbeAt = at;
    const continuous = previous && at - previous.at <= this.#evidenceGapMs;
    const probe = { at, failures: continuous ? previous.failures : 0, pending: true, controller: new AbortController() };
    this.#probe = probe;
    const up = await checkLockInternet(transport, probe.controller.signal);
    if (this.#probe !== probe || this.#lockWatch !== watch) return;
    if (up === null || !this.#probeEnabled() || this.#now() - at > STALE_SNAPSHOT_MS) {
      this.#resetLockProbe();
      watch.upSinceMs = null;
      return;
    }
    probe.pending = false;
    probe.failures = up ? 0 : probe.failures + 1;
    if (up) {
      // Do not immediately redial because the router was reporting a false outage during the watch.
      this.#downSinceMs = null;
    } else {
      watch.upSinceMs = null;
    }
    const work = up || probe.failures >= WAN_PROBE_FAILURES_BEFORE_DOWN ? this.#watchLock(watch, up, at) : null;
    // A probe never provides evidence for a cellular setting change or a redial.
    await (work ?? (reported ? this.#watchLinks(false, at) : null));
  }

  /** Evaluate one telemetry snapshot; resolves once any write it started has finished. */
  async ingestTelemetry(snap: GlobalTelemetrySnapshot): Promise<void> {
    const at = snap.capturedAtMs;
    if (!Number.isFinite(at) || this.#now() - at > STALE_SNAPSHOT_MS) return;
    const lock = this.#lockWatch;
    const status = lock ? reportedWan(snap.device) : snap.device.connectionStatus;
    const watching = lock !== null || this.#linkWatches.size > 0;
    if ((watching || this.scheduler.stateStore.getState().selfHealTarget?.disconnected) && !this.#acceptRouter(snap, at)) return;
    const manual = snap.status?.airplaneMode === true;
    const up = status === "901" && !this.#internetDown();
    if (this.#stillDisconnected(at, up && !manual && !snap.device.connectionInferred)) {
      if (lock) this.#endWatch(lock);
      for (const link of this.#linkWatches.values()) this.#endLinkWatch(link, "stopped");
      return;
    }
    if (manual) {
      this.#downSinceMs = null;
      for (const link of this.#linkWatches.values()) {
        link.upSinceMs = null;
        if (at >= link.deadlineMs) this.#endLinkWatch(link, "stopped");
      }
      if (!lock) return;
    }
    const probe = lock && at >= lock.armedAtMs && !manual && status !== "901" && this.#probeEnabled() ? this.#probeFetch : undefined;
    if (lock && at >= lock.armedAtMs) {
      const device = this.scheduler.device;
      const current = this.controls.getPersistedLockState();
      if (current.updatedAtIso === lock.lockUpdatedAtIso && at - lock.armedAtMs >= LOCK_SETTLE_MS &&
          snap.bandConfig?.lteBandHex && (this.scheduler.driver.lteLockOnNetMode?.(device, current) ?? true)) {
        const supported = device.generic ? device.experimentalLteBands ?? [] : undefined;
        const observed = confirmLteMaskRelease(current, snap.bandConfig.activeLteBands, supported ?? []);
        if (observed !== current) {
          const store = this.scheduler.stateStore;
          const record = watchRecordFor(store.getState().selfHealLockWatch, observed.updatedAtIso);
          const next = record?.guard ? narrowedWatch(record, observed, record.guardedCells ?? {}) : null;
          store.update({ lockState: observed, ...(next ? { selfHealLockWatch: next } : {}) });
          void store.flushAsync().catch(() => undefined);
          if (this.#lockWatch !== lock) return;
        }
        if (observed.mode === "unlocked" || lteMaskReplaced(observed, snap.bandConfig.activeLteBands, supported)) {
          this.#endWatch(lock);
          this.#log("[self-heal] the LTE mask changed on the router, keeping its new setting");
          return;
        }
      }
      // A polling gap breaks proof of continuous WAN even when only the router supplies it.
      if (lock.upSinceMs !== null) {
        const gap = at - (lock.lastOnlineMs ?? lock.upSinceMs);
        if (gap < 0 || gap > this.#evidenceGapMs) lock.upSinceMs = null;
      }
      if (manual || up) this.#decisionVersion += 1;
      if (!probe) this.#resetLockProbe();
      if (manual) {
        lock.upSinceMs = null;
        if (at >= lock.deadlineMs) this.#endWatch(lock);
        return;
      }
    }
    if (!status) {
      this.#watchWithoutStatus(at, !!probe);
      if (!probe) return;
    } else {
      this.#statusSeen = true;
      this.#statuslessSinceMs = null;
      if (up) {
        this.#downSinceMs = null;
        this.#backoffIndex = 0;
        this.#nextReconnectAtMs = 0;
        this.#exhaustedAlerted = false;
        this.#readOnlyAlerted = false;
        this.#saveReconnects();
      } else {
        this.#downSinceMs ??= at;
      }
    }
    // A later connected reading can cancel an in-flight check above, even during a busy spell.
    if (this.#busy) return;
    let work: Promise<void> | null;
    if (lock && probe) {
      if (at - lock.deadlineMs > ROLLBACK_GIVE_UP_MS) {
        this.#expireLock(lock);
        return;
      }
      const due = lock.lastProbeAt === undefined || at - lock.lastProbeAt >= LOCK_PROBE_INTERVAL_MS;
      work = due ? this.#probeLock(lock, at, probe, !!status) : status ? this.#watchLinks(false, at) : null;
    } else {
      // A lock's watch first, then a changed setting's; redialling waits until neither is open.
      work = (lock ? this.#watchLock(lock, up, at) : null) ?? this.#watchLinks(up, at) ?? (watching ? null : this.#watchOutage(up, at));
    }
    if (!work) return;
    const running = work.finally(() => {
      this.#busy = null;
    });
    this.#busy = running;
    await running;
  }

  #arm(lock: PersistedLockState, appliedMs: number, minWindowMs = 0, restore: SavedBandSetting | null = null, kind?: "band" | "cell", retained?: ExperimentalLockChange["retainedCells"], bands?: ExperimentalLockChange["guardedBands"]): void {
    this.#setWatch({
      lockUpdatedAtIso: lock.updatedAtIso,
      armedAtMs: appliedMs,
      deadlineMs: appliedMs + Math.max(this.lockRollbackAfterMs, minWindowMs),
      minWindowMs,
      restore,
      ...(kind ? { kind } : {}),
      upSinceMs: null,
      retryAtMs: 0,
      failures: 0,
    }, { cell: kind === "cell" ? lock.cellLock : null, retained, bands });
  }

  /**
   * The connection now points at another router (another address or brand was saved, or the router at
   * the address reports another model): every open watch ends without a write. What a watch would
   * put back was read on the earlier router, and is not this one's to be given.
   */
  readonly #onAnotherRouter = (): void => this.#retireTarget(false);

  #retireTarget(replacingLock: boolean): void {
    this.#manualOnline = null;
    this.#decisionVersion += 1;
    this.#downSinceMs = null;
    // A lock applied with rollback turned off has no watch yet. After switching
    // routers it must stay retired even if the owner turns rollback on or restarts.
    // A new lock that revealed the switch already belongs to the new router.
    if (!this.#lockWatch && !replacingLock) {
      const current = this.controls.getPersistedLockState();
      if (current.mode !== "unlocked") {
        this.#settleRetainedLock(current);
      }
    }
    this.#saveTarget(null);
    this.#statusSeen = false;
    this.#statuslessSinceMs = null;
    const lock = this.#lockWatch;
    const links = [...this.#linkWatches.values()];
    if (lock) this.#endWatch(lock);
    for (const watch of links) this.#endLinkWatch(watch, "stopped");
    // How the earlier router's changes went says nothing about this one
    this.#linkEnds.clear();
    if (lock === null && links.length === 0) return;
    this.#log("[self-heal] the connection points at another router; the changes watched on the earlier one are not put back");
    this.#raise("warning", "ROLLBACK_WATCH_ENDED", "alerts.rollback_watch_ended");
  }

  /** A new timestamp for an older restriction must not reopen its watch on restart. */
  #settleRetainedLock(lock: PersistedLockState, retained?: ExperimentalLockChange["retainedCells"]): void {
    this.#setWatch(null, { retainedAt: lock.updatedAtIso, retained });
  }

  /** End `watch` if it is still the open one: a newer lock may have replaced it while a rollback waited. */
  #endWatch(watch: LockWatch, recovered?: PersistedLockState): void {
    if (this.#lockWatch !== watch) return;
    this.#setWatch(null, { retainedAt: recovered?.mode !== "unlocked" ? recovered?.updatedAtIso : undefined });
  }

  /**
   * Open, replace or end the lock watch, and record it in state.json at once (it changes once or
   * twice per lock), so a restart picks it up where it was.
   */
  #setWatch(next: LockWatch | null, options: {
    cell?: PersistedLockState["cellLock"];
    bands?: ExperimentalLockChange["guardedBands"];
    cleared?: ExperimentalLockChange["clearedCells"];
    retained?: ExperimentalLockChange["retainedCells"];
    retainedAt?: string | undefined;
    confirmed?: boolean;
  } = {}): void {
    const { cell, cleared = [], retained, retainedAt } = options;
    this.#resetLockProbe();
    const ended = this.#lockWatch;
    this.#activeLock = next;
    const settledAt = retainedAt ?? ended?.lockUpdatedAtIso;
    const record: SelfHealLockWatchState | null = next
      ? { lockUpdatedAtIso: next.lockUpdatedAtIso, settled: false, ...(next.minWindowMs > 0 ? { guard: true, ...savedSettingRecord(next.restore), ...(next.kind ? { kind: next.kind } : {}) } : {}) }
      : settledAt
        ? { lockUpdatedAtIso: settledAt, settled: true }
        : null;
    const stored = this.scheduler.stateStore.getState().selfHealLockWatch;
    if (record?.settled && stored?.settled && stored.lockUpdatedAtIso === settledAt && stored.settledPeer) {
      record.settledPeer = stored.settledPeer;
    }
    if (record?.settled && (retained || (options.confirmed && stored?.guard && stored.lockUpdatedAtIso === settledAt) ||
        (retainedAt && ended && stored?.lockUpdatedAtIso === ended.lockUpdatedAtIso))) {
      // The public lock state names the most recent cell only. Keep the
      // other one separately for comparison after this watch has finished.
      const last = this.controls.getPersistedLockState().cellLock;
      const peer = last?.rat === "LTE" ? "NR" : "LTE";
      const tracked = stored?.guardedCells;
      const candidates = retained ?? [options.confirmed ? tracked?.[peer] : undefined, tracked?.retained, tracked?.retainedPeer];
      const other = candidates.find(c => c?.rat === peer);
      if (last && other) record.settledPeer = other;
    }
    if (record?.guard) {
      // Only carry targets from the same unproven watch, never cells that
      // happened to be present on the other radio when this watch began.
      const continuing = stored?.guard === true && stored.settled === false &&
        (stored.lockUpdatedAtIso === ended?.lockUpdatedAtIso || stored.lockUpdatedAtIso === record.lockUpdatedAtIso);
      const bands = options.bands ?? (continuing ? stored.guardedBands : undefined);
      if (bands) record.guardedBands = bands;
      const prior = continuing ? stored.guardedCells : undefined;
      if (cell || cleared.length || retained) {
        const kept = { ...prior };
        delete kept.retained;
        delete kept.retainedPeer;
        delete kept.frequencyChecked;
        for (const rat of cleared) delete kept[rat];
        if (cell) kept[cell.rat] = cell;
        for (const target of retained ?? [prior?.retained, prior?.retainedPeer]) {
          if (!target || cleared.includes(target.rat) || kept[target.rat]) continue;
          if (!kept.retained) kept.retained = target;
          else if (target.rat !== kept.retained.rat) kept.retainedPeer = target;
        }
        if (kept.LTE || kept.NR || kept.retained) record.guardedCells = kept;
      } else if (prior) record.guardedCells = prior;
    }
    if (record === null || sameWatchRecord(stored, record)) return;
    this.scheduler.stateStore.update({ selfHealLockWatch: record });
    void this.scheduler.stateStore.flushAsync().catch(() => undefined);
  }

  #watchLock(watch: LockWatch, up: boolean, at: number): Promise<void> | null {
    if (at < watch.armedAtMs) return null;
    if (up) {
      if (at - watch.deadlineMs > ROLLBACK_GIVE_UP_MS) {
        this.#endWatch(watch);
        return null;
      }
      watch.lastOnlineMs = at;
      watch.upSinceMs ??= at;
      if (at - watch.upSinceMs >= LOCK_CONFIRM_MS) {
        this.#setWatch(null, { confirmed: true });
        this.#log("[self-heal] WAN stayed up after the lock; keeping it");
      }
      return null;
    }
    watch.upSinceMs = null;
    if (at < watch.deadlineMs || at < watch.retryAtMs) return null;
    if (this.controls.getPersistedLockState().updatedAtIso !== watch.lockUpdatedAtIso) {
      this.#setWatch(null);
      return null;
    }
    if (at - watch.deadlineMs > ROLLBACK_GIVE_UP_MS) {
      this.#expireLock(watch);
      return null;
    }
    return this.#rollBack(watch, at);
  }

  #expireLock(watch: LockWatch): void {
    this.#endWatch(watch);
    this.#raise("critical", "LOCK_ROLLBACK_FAILED", "alerts.lock_rollback_failed", { reason: this.#lastFailure ?? "timeout" });
  }

  async #rollBack(watch: LockWatch, at: number): Promise<void> {
    let outcome: WanRepairOutcome;
    try {
      const restore = watch.restore ?? undefined;
      const probe = this.#probe;
      const version = this.#decisionVersion;
      const observation = this.scheduler.device.observation;
      const enabled = this.#probeEnabled();
      const checkCurrent = () => {
        const now = this.#now();
        return this.#decisionVersion === version && this.scheduler.device.observation === observation && this.#lockWatch === watch && this.#probeEnabled() === enabled &&
          now >= watch.deadlineMs && now - watch.deadlineMs <= ROLLBACK_GIVE_UP_MS && now >= at &&
          (probe ? this.#probe === probe && enabled && now - probe.at <= LOCK_PROBE_INTERVAL_MS : now - at <= STALE_SNAPSHOT_MS);
      };
      // A replacement may answer at the same address during a failed probe, before
      // the next background poll could invalidate the watch. Missing evidence waits.
      const checkIdentity = (model: string | null, imei: string | null) => {
        if (!checkCurrent()) return "check_expired";
        const stored = this.scheduler.stateStore.getState().selfHealTarget;
        const current = this.#targetOf(model?.trim(), imei?.trim());
        if (!stored) return "check_expired";
        if (differentTarget(stored, current)) {
          this.#onAnotherRouter();
          return "lock_changed";
        }
        return incompleteTarget(stored, current) ? "check_expired" : null;
      };
      outcome = await runAsActor({ channel: "self-heal" }, () => this.controls.rollBackLocks(
        watch.lockUpdatedAtIso, restore, watch.kind, checkCurrent, probe !== null, checkIdentity,
      ));
    } catch (err) {
      const reason = describe(err);
      this.#noteFailure("lock rollback", reason);
      // The gate refuses the unlock on this unverified model (no lock write for it, or both turned off): say so once instead of retrying a write that never comes
      if (err instanceof DeviceReadOnlyError) {
        this.#endWatch(watch);
        this.#raise("warning", "SELF_HEAL_READ_ONLY", "alerts.self_heal_read_only_rollback", { model: err.model });
        return;
      }
      if (err instanceof CircuitBreakerOpenError || err instanceof PeerDaemonStandbyError || err instanceof PartialRollbackConflict) {
        this.#endWatch(watch);
        this.#raise("critical", "LOCK_ROLLBACK_FAILED", "alerts.lock_rollback_failed", { reason });
        return;
      }
      watch.retryAtMs = at + SELF_HEAL_RETRY_MS;
      // A human on the WebUI is not a failure of the rollback (wait for them, never fight them), nor is any other refusal that sent nothing
      if (!isWaitNotFailure(err)) watch.failures += 1;
      if (watch.failures >= MAX_ROLLBACK_FAILURES) {
        this.#endWatch(watch);
        this.#raise("critical", "LOCK_ROLLBACK_FAILED", "alerts.lock_rollback_failed", { reason });
      }
      return;
    }
    this.#lastFailure = null;
    if (!outcome.applied) {
      if (outcome.skipped === "wan_up") {
        // The session has newer evidence than the probes. A subsequent outage needs its
        // own failed rounds. Do not disturb a different lock that took over while queued.
        if (this.#lockWatch !== watch) return;
        this.#resetLockProbe();
        watch.lastOnlineMs = at;
        watch.upSinceMs = at;
        watch.retryAtMs = at + SELF_HEAL_RETRY_MS;
      } else if (outcome.skipped === "check_expired") {
        if (this.#lockWatch === watch) this.#resetLockProbe();
      } else if (outcome.skipped === "lock_changed") {
        // Replaced while the rollback waited in the queue: the newer lock has its own watch
        this.#endWatch(watch);
      } else {
        this.#endWatch(watch);
        this.#log(`[self-heal] ${outcome.skipped === "airplane_mode" ? "airplane mode is on" : "mobile data is switched off"}; not rolling the lock back`);
      }
      return;
    }
    this.#endWatch(watch, outcome.lockState);
    // The unlocked modem needs time to attach before a redial could help
    this.#downSinceMs = at;
    const key = outcome.restored === true ? "alerts.experiment_lock_restored"
      : watch.kind === "cell" ? "alerts.cell_lock_rolled_back"
      : watch.minWindowMs > this.lockRollbackAfterMs ? "alerts.experiment_lock_rolled_back" : "alerts.lock_rolled_back";
    this.#raise("warning", "LOCK_ROLLED_BACK", key, { minutes: Math.round((at - watch.armedAtMs) / 60_000) });
  }

  #watchOutage(up: boolean, at: number): Promise<void> | null {
    const downSince = this.#downSinceMs;
    if (this.reconnectAfterMs <= 0 || up || downSince === null) return null;
    if (at - downSince < this.reconnectAfterMs || at < this.#nextReconnectAtMs) return null;
    this.#reconnects = this.#reconnects.filter((ts) => at - ts < DAY_MS);
    if (this.#reconnects.length >= RECONNECT_MAX_PER_DAY) {
      if (!this.#exhaustedAlerted) {
        this.#exhaustedAlerted = true;
        this.#raise("critical", "WAN_RECONNECT_EXHAUSTED", "alerts.wan_reconnect_exhausted", { max: RECONNECT_MAX_PER_DAY });
      }
      return null;
    }
    return this.#reconnect(downSince, at);
  }

  async #reconnect(downSince: number, at: number): Promise<void> {
    let outcome: WanRepairOutcome;
    try {
      outcome = await runAsActor({ channel: "self-heal" }, () => this.controls.reconnectWan());
    } catch (err) {
      this.#noteFailure("reconnect", describe(err));
      // The gate refuses the redial on this unverified model (none for it, or turned off): no redial in this outage, one alert saying so
      if (err instanceof DeviceReadOnlyError) {
        this.#nextReconnectAtMs = Number.POSITIVE_INFINITY;
        if (!this.#readOnlyAlerted) {
          this.#readOnlyAlerted = true;
          this.#raise("warning", "SELF_HEAL_READ_ONLY", "alerts.self_heal_read_only_reconnect", {
            minutes: Math.max(1, Math.round((at - downSince) / 60_000)),
            model: err.model,
          });
        }
        return;
      }
      // Refusals never reached the router; anything else spends one of the day's attempts
      const reachedRouter = !isRefusal(err);
      if (reachedRouter) {
        // It may have redialled: it spends one of the day's attempts and waits its step like a redial
        this.#reconnects.push(at);
        this.#nextReconnectAtMs = at + this.#takeBackoffStep();
        this.#saveReconnects();
      } else {
        this.#nextReconnectAtMs = at + SELF_HEAL_RETRY_MS;
      }
      return;
    }
    this.#lastFailure = null;
    if (!outcome.applied) {
      // Back already, or mobile data is off on purpose: look again after the first backoff step
      this.#nextReconnectAtMs = at + (RECONNECT_BACKOFF_MS[0] ?? SELF_HEAL_RETRY_MS);
      if (outcome.skipped === "mobile_data_off") this.#log("[self-heal] mobile data is switched off; not redialling");
      return;
    }
    this.#reconnects.push(at);
    this.#nextReconnectAtMs = at + this.#takeBackoffStep();
    this.#saveReconnects();
    this.#raise("warning", "WAN_AUTO_RECONNECT", "alerts.wan_auto_reconnect", {
      minutes: Math.max(1, Math.round((at - downSince) / 60_000)),
      count: this.#reconnects.length,
      max: RECONNECT_MAX_PER_DAY,
    });
  }

  /** The wait before the next redial of this outage (10, 30, then 60 min); each redial moves one step on. */
  #takeBackoffStep(): number {
    const gap = RECONNECT_BACKOFF_MS[Math.min(this.#backoffIndex, RECONNECT_BACKOFF_MS.length - 1)] ?? SELF_HEAL_RETRY_MS;
    this.#backoffIndex += 1;
    return gap;
  }

  /**
   * Take back what an earlier run saved, as far as it is plausible now: redials within 24 h of this
   * clock, and a wait no longer than the longest backoff step (a clock that has moved since says nothing).
   */
  #restoreReconnects(saved: SelfHealReconnectState | null): void {
    if (!saved) return;
    const now = this.#now();
    const reconnects = Array.isArray(saved.reconnectsMs) ? saved.reconnectsMs : [];
    this.#reconnects = reconnects.filter((ts) => typeof ts === "number" && Math.abs(now - ts) < DAY_MS);
    const next = saved.nextReconnectAtMs;
    this.#nextReconnectAtMs = typeof next === "number" && next - now <= Math.max(...RECONNECT_BACKOFF_MS) ? next : 0;
    // The backoff belongs to the outage of those redials: with none left within the day (a long stop, or an
    // older version that never updated the record), a new outage starts from the first step
    const step = saved.backoffIndex;
    this.#backoffIndex = this.#reconnects.length > 0 && Number.isSafeInteger(step) && step > 0 ? Math.min(step, RECONNECT_BACKOFF_MS.length) : 0;
    this.#savedReconnects = budgetKey(this.#reconnects, this.#backoffIndex);
  }

  /**
   * Save the day's redials and the backoff step when either changed (a redial, or the WAN back up),
   * at once: a daemon crashing in a loop would otherwise start each run with a full budget. The
   * one-minute retries after a refusal are not worth a write.
   */
  #saveReconnects(): void {
    const key = budgetKey(this.#reconnects, this.#backoffIndex);
    if (key === this.#savedReconnects) return;
    this.#savedReconnects = key;
    const next = Number.isFinite(this.#nextReconnectAtMs) ? this.#nextReconnectAtMs : 0;
    this.scheduler.stateStore.update({ selfHealReconnect: { reconnectsMs: [...this.#reconnects], nextReconnectAtMs: next, backoffIndex: this.#backoffIndex } });
    void this.scheduler.stateStore.flushAsync().catch(() => undefined);
  }

  /** Log a failure once per distinct reason (a tripped breaker would otherwise log every minute). */
  #noteFailure(what: string, reason: string): void {
    if (reason === this.#lastFailure) return;
    this.#lastFailure = reason;
    this.#log(`[self-heal] ${what} not done: ${reason}`);
  }

  #raise(severity: AlertEventRecord["severity"], code: string, key: I18nKey, params?: Readonly<Record<string, string | number>>): void {
    this.scheduler.raiseAlert({ severity, code, messageZh: t("zh-CN", key, params), messageEn: t("en", key, params) });
  }
}

function incompleteTarget(saved: SelfHealTarget, current: SelfHealTarget): boolean {
  return (saved.hardware !== undefined && !current.hardware) || (saved.model !== undefined && !current.model);
}

function differentTarget(saved: SelfHealTarget, current: SelfHealTarget): boolean {
  return saved.connection !== current.connection ||
    (saved.model !== undefined && current.model !== undefined && saved.model !== current.model) ||
    (saved.hardware !== undefined && current.hardware !== undefined && saved.hardware !== current.hardware);
}

/** The saved watch record when it is about the lock `lockUpdatedAtIso` and reads as one (state.json is input). */
function watchRecordFor(saved: SelfHealLockWatchState | null, lockUpdatedAtIso: string): SelfHealLockWatchState | null {
  return saved !== null && typeof saved === "object" && saved.lockUpdatedAtIso === lockUpdatedAtIso && typeof saved.settled === "boolean" ? saved : null;
}

/** A router may have kept a cell set outside FengSui. A band release does
 * not authorize adopting it as the target of an earlier cell-only watch. */
function retainsGuardedCell(record: SelfHealLockWatchState | null, cell: PersistedLockState["cellLock"]): boolean {
  if (!cell || !record?.guard || record.settled) return false;
  const prior = record.guardedCells?.[cell.rat];
  if (!prior || prior.rat !== cell.rat || prior.arfcn !== cell.arfcn || prior.band !== cell.band ||
      prior.pci !== cell.pci || prior.scsKhz !== cell.scsKhz) return false;
  const before = prior.more ?? [];
  const after = cell.more ?? [];
  return Array.isArray(before) && Array.isArray(after) && before.length === after.length &&
    before.every((row, i) => row && row.arfcn === after[i]?.arfcn && row.band === after[i]?.band && row.pci === after[i]?.pci);
}

/** Every network mode a saved band setting may name (state.json is input: anything else is not one). */
const SAVED_NETWORK_MODES: Readonly<Record<DriverNetworkMode, true>> = { auto: true, lte: true, nr_sa: true, nr_nsa: true };

function isSavedNetworkMode(value: unknown): value is DriverNetworkMode {
  return typeof value === "string" && Object.hasOwn(SAVED_NETWORK_MODES, value);
}

/** A saved band setting as the watch record stores it, part by part beside the LTE mask (`null`: nothing to write back). */
function savedSettingRecord(saved: SavedBandSetting | null): Pick<SelfHealLockWatchState, "restoreLteMask" | "restoreNrMask" | "restoreNrNsaMask" | "restoreNetworkMode" | "restoreNrDisable"> {
  if (saved === null) return { restoreLteMask: null };
  return {
    restoreLteMask: saved.lteMask,
    ...(saved.nrMask !== undefined ? { restoreNrMask: saved.nrMask } : {}),
    ...(saved.nrNsaMask !== undefined ? { restoreNrNsaMask: saved.nrNsaMask } : {}),
    ...(saved.networkMode !== undefined ? { restoreNetworkMode: saved.networkMode } : {}),
    ...(saved.nrDisable !== undefined ? { restoreNrDisable: saved.nrDisable } : {}),
  };
}

/**
 * The band setting a stored watch says to write back, when every part of it reads as one (else `null`:
 * every lock is cleared, never half of the setting). A watch stored by 1.9.0 has the LTE mask alone.
 */
function savedSettingOf(record: SelfHealLockWatchState | null): SavedBandSetting | null {
  const lteMask = record?.restoreLteMask;
  if (lteMask === null) {
    if (record?.restoreNrMask === undefined || record.restoreNrNsaMask !== undefined || record.restoreNetworkMode !== undefined) return null;
  } else if (typeof lteMask !== "string" || (lteMask !== "all" && !/^[0-9a-f]{1,32}$/i.test(lteMask))) return null;
  const saved: SavedBandSetting = { lteMask };
  const nrMask: unknown = record?.restoreNrMask;
  if (nrMask !== undefined) {
    if (typeof nrMask !== "string" || (nrMask !== "all" && !/^[0-9a-f]{1,72}$/i.test(nrMask))) return null;
    saved.nrMask = nrMask;
  }
  const nsa: unknown = record?.restoreNrNsaMask;
  if (nsa !== undefined) {
    if (!saved.nrMask || typeof nsa !== "string" || (nsa !== "all" && !/^[0-9a-f]{1,72}$/i.test(nsa))) return null;
    saved.nrNsaMask = nsa;
  }
  const mode: unknown = record?.restoreNetworkMode;
  if (mode !== undefined) {
    if (!isSavedNetworkMode(mode)) return null;
    saved.networkMode = mode;
    const disable: unknown = record?.restoreNrDisable;
    if (disable !== undefined) {
      if (disable !== 0 && disable !== 1 && disable !== 2) return null;
      saved.nrDisable = disable;
    }
  }
  return saved;
}

function sameWatchRecord(stored: SelfHealLockWatchState | null, next: SelfHealLockWatchState): boolean {
  return (
    stored !== null &&
    stored.lockUpdatedAtIso === next.lockUpdatedAtIso &&
    stored.settled === next.settled &&
    (stored.guard === true) === (next.guard === true) &&
    (stored.restoreLteMask ?? null) === (next.restoreLteMask ?? null) &&
    stored.restoreNrMask === next.restoreNrMask &&
    stored.restoreNrNsaMask === next.restoreNrNsaMask &&
    stored.restoreNetworkMode === next.restoreNetworkMode &&
    stored.restoreNrDisable === next.restoreNrDisable &&
    stored.guardedBands === next.guardedBands &&
    stored.guardedCells === next.guardedCells &&
    stored.settledPeer === next.settledPeer &&
    stored.kind === next.kind
  );
}

function budgetKey(reconnects: ReadonlyArray<number>, backoffIndex: number): string {
  return `${reconnects.join(",")}/${backoffIndex}`;
}

/**
 * A way back that did not happen but did not fail either: the scheduler refused it before anything was
 * written (a person on the router's page, the model not read, another router connected, no
 * connection yet, the queue full, the connection paused), or FengSui is stopping. The refusals that
 * no retry can get past (the gate, the breaker, another daemon) end the watch before this is asked.
 */
function isWaitNotFailure(err: unknown): boolean {
  return isRefusal(err) || err instanceof SchedulerStoppedError;
}

function describe(err: unknown): string {
  return sanitizeFreeText(err instanceof Error ? err.message : String(err)).slice(0, 160);
}
