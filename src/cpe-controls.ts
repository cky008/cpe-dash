import { readNickname, type NicknameChange, type NicknameResult } from "./device-nickname.ts";
import { type SecurityChange } from "./network-rules.ts";
import type { LanResult, ReservationChange } from "./lan-settings.ts";
import { ownsAccess, restoreSlots } from "./access-timer-state.ts";
import { type AccessControlSnapshot, type AccessRequestContext, type FirewallEvent, firewallNotes } from "./access-control.ts";
import { accessHosts } from "./access-state.ts";
import { type FirewallChange, type TimeRuleChange, type WifiAccessChange, cleanDeviceName, normalizeMac } from "./access-plan.ts";
import type {
  ApnChoice,
  CellularSettingsSnapshot,
  DataLimitSetting,
  LinkChange,
  LinkChangeKind,
  NetworkMode,
  OperatorChoice,
  OperatorSelection,
  SimPinOutcome,
  SimSlotRef,
  UssdAnswer,
  UssdRequest,
  FiveGMode,
} from "./cellular.ts";
import { sameOperatorSelection, sameSimSlot, simSlotLabel } from "./cellular.ts";
import {
  type AntennaModeName,
  type BandLockCommand,
  type CellLockCommand,
  type GlobalTelemetrySnapshot,
  CpeControlValidationError,
  type LockVerification,
  type NeighborScanSnapshot,
  type GuardedBands,
  type GuardedCells,
  type PersistedLockState,
  type RouterSettingsSnapshot,
  type SecurityUpdateCommand,
  validateSecurityUpdateCommand,
  verifyLockState,
} from "./cpe-domain.ts";
import type { CpeMonitor } from "./cpe-monitor.ts";
import { currentActor, currentRequesterIp } from "./audit-log.ts";
import { UssdAgentGuard } from "./ussd-agent-guard.ts";
import { type RouterBackend, SessionBackend } from "./router-backend.ts";
import { type I18nKey, t } from "./i18n.ts";
import { maskMacTail } from "./privacy-mask.ts";
import type { ReadbackOutcome } from "./device-access.ts";
import type { BandLockOutcome, ControlSummary, RollbackRequest, SavedBandSetting, WanRepairOutcome } from "./router-contract.ts";
import type { MutexSessionScheduler } from "./scheduler.ts";
import { guardedCellsFor, lockForNextCommand, type EncryptedStateStore } from "./state-store.ts";
import { type RedialStatus, type SettingWrite, acceptedWrite, observeSetting } from "./write-effect.ts";

export interface AccessControlResult {
  /** The router's state after the change (`null` only if it could not be read back). */
  accessControl: AccessControlSnapshot | null;
  /** `false` when the router already was in the requested state and nothing was written. */
  changed: boolean;
  /** False if the router accepted the request but the read-back could not confirm it. */
  verified?: boolean;
  /** MACs of other devices this change cut off (stored blacklist entries, devices left off a whitelist). */
  alsoBlocked: string[];
}

export type { SavedBandSetting, WanRepairOutcome } from "./router-contract.ts";

export interface CpeControlServiceOptions {
  scheduler: MutexSessionScheduler;
  monitor: CpeMonitor;
  stateStore: EncryptedStateStore;
}

/**
 * Write side of FengSui: RF locks, reboot/reconnect, router switches, device access control
 * (Wi-Fi MAC filter, internet time rules) and the cellular settings. Every command is validated
 * before it is queued (no session for bad input), runs as one write session of the scheduler (never
 * replayed, refused with `409` while a human is logged in), and updates the persisted lock state or
 * the cached settings snapshot afterwards. Every write goes through the one backend
 * (`RouterBackend`), so nothing here names a brand or opens a session: a write a family has no
 * implementation of is refused by the gate, with nothing sent.
 */
/**
 * A band or cell lock on a router nobody verified, which can cut the WAN (see
 * `WanSelfHeal.guardExperimentalLock`): the lock, and for a band lock the band setting the router had
 * right before it (`null`: not all of what the lock changes could be read, or a cell lock, which has no
 * setting to go back to).
 */
export interface ExperimentalLockChange {
  lock: PersistedLockState;
  saved: SavedBandSetting | null;
  /** A channel or cell lock (left out: a band lock). The rollback goes by it, not by the lock state, which a band lock beside a kept cell lock also reads as a cell lock. */
  cell?: boolean;
  /** A band request that only takes locks off (every band it names is "all"): it carries an open watch on, and opens none. */
  widensOnly?: boolean;
  guardedBands?: GuardedBands;
  /** Independent releases confirmed by the entire command, never by a partial reply. */
  releasedBands?: GuardedBands;
  /** Only cells from this watch can remain targets. */
  onlyCells?: true;
  /** A setting changed outside this sequence. Do not recover from the earlier snapshot. */
  previousChanged?: true;
  /** A later command replaced or released these radios' previous cell locks. */
  clearedCells?: readonly ("LTE" | "NR")[];
  /** Cells that had already proved online before this change. Compare them but never clear them. */
  retainedCells?: readonly NonNullable<PersistedLockState["cellLock"]>[];
}

/**
 * A change that can take the router off the network by accident (SIM slot, network mode, operator
 * selection, access point), after it applied: what it is put back to (`change: null`: the router did
 * not say what it had before, so nothing can be put back) and when it was made.
 */
export interface LinkChangeNotice {
  kind: LinkChangeKind;
  change: LinkChange | null;
  appliedAtMs: number;
}

export class CpeControlService {
  /**
   * A cellular setting whose change can cut the WAN was changed, by whoever asked: self-healing
   * watches the WAN and puts the setting back if it stays down.
   */
  onLinkChange: ((notice: LinkChangeNotice) => void) | null = null;

  /**
   * A band or cell lock on a router nobody verified, after it applied, whoever asked for it (the
   * console, a token, an AI agent, Telegram): self-healing watches it, and if the WAN stays down
   * writes the saved bands back or takes the locks off.
   */
  onExperimentalLock: ((change: ExperimentalLockChange) => void) | null = null;

  readonly scheduler: MutexSessionScheduler;
  readonly monitor: CpeMonitor;
  readonly stateStore: EncryptedStateStore;
  /** What a token or an AI agent may send as USSD (`MCP_USSD_CODES`, `MCP_USSD_LIMIT_PER_HOUR`). */
  readonly ussdAgentGuard = new UssdAgentGuard();

  /** The backend of the router's family: every write both stacks have goes through it. */
  readonly #backend: RouterBackend;

  constructor(options: CpeControlServiceOptions) {
    this.scheduler = options.scheduler;
    this.monitor = options.monitor;
    this.stateStore = options.stateStore;
    this.#backend = new SessionBackend(options.scheduler);
  }

  /**
   * FengSui's most recently applied RF lock configuration. The H168-383 cannot read
   * `GET /api/net/lock-freq` back (`100003`), so this is a local record, not router truth.
   */
  getPersistedLockState(): PersistedLockState {
    return this.stateStore.getState().lockState;
  }

  /** Reconcile the persisted lock state with the latest cached telemetry (see `verifyLockState`). */
  getLockVerification(): LockVerification {
    return this.lockVerificationOf(this.monitor.getCachedTelemetry());
  }

  /** Reconcile the persisted lock state with one telemetry snapshot, the way this router keeps its locks. */
  lockVerificationOf(telemetry: GlobalTelemetrySnapshot | null): LockVerification {
    // A model nobody verified unlocks to the bands it advertises, not the H168-383's
    const device = this.scheduler.device;
    const bands = device.generic ? (device.experimentalLteBands ?? []) : undefined;
    const lock = this.getPersistedLockState();
    const onNetMode = this.scheduler.driver.lteLockOnNetMode?.(device, lock) ?? true;
    // The other HiLink models read their lock-freq back; the H168-383 refuses to
    return verifyLockState(lock, telemetry, bands, onNetMode, device.generic);
  }

  #guardedCells(lockUpdatedAtIso: string): GuardedCells | undefined {
    return guardedCellsFor(this.stateStore.getState().selfHealLockWatch, lockUpdatedAtIso);
  }

  async lockBands(command: BandLockCommand): Promise<PersistedLockState> {
    // The scheduler announces success before the experimental callback runs.
    // Both watches must distinguish releasing one radio from placing a new lock.
    const widensOnly = (command.lteBands === undefined || command.lteBands === "all") &&
      (command.nrBands === undefined || command.nrBands === "all") &&
      (command.networkMode === undefined || command.networkMode === "00");
    const release = widensOnly ? { widensOnly: true as const } : {};
    // Capture inside the queued operation, before the applied event moves the
    // watch to the new timestamp. A separate band mask can leave both cells in place.
    let settled: NonNullable<PersistedLockState["cellLock"]>[] = [];
    const retained = (lock: PersistedLockState, changed?: true, cleared?: ExperimentalLockChange["clearedCells"]) => {
      // An independently edited mask or mode ends the old band watch.
      // Keep any settled cell the driver still identifies as the same one.
      if (!lock.cellLock || (changed && !settled.some(cell => sameCell(cell, lock.cellLock!)))) return {};
      const kept = settled.filter(cell => !cleared?.includes(cell.rat));
      return kept.length ? { retainedCells: kept } : {};
    };
    const guard = (result: BandLockOutcome) => {
      const { state, saved, previousChanged, clearedCells, retainedCell, retainedPeer, onlyCells, guardedBands, widensOnly } = result;
      this.onExperimentalLock?.({
        lock: state, saved, ...(widensOnly ? { widensOnly } : release),
        ...(guardedBands ? { guardedBands } : {}), ...(onlyCells ? { onlyCells } : {}),
        ...(result.releasedBands ? { releasedBands: result.releasedBands } : {}),
        ...(retainedCell ? { retainedCells: retainedPeer ? [retainedCell, retainedPeer] : [retainedCell] } : retained(state, previousChanged, clearedCells)),
        ...(clearedCells ? { clearedCells } : {}), ...(previousChanged ? { previousChanged } : {}),
      });
    };
    const outcome = await this.#backend.lockBands(
      command,
      {
        previousLock: () => {
          const { lockState, selfHealLockWatch: watch } = this.stateStore.getState();
          const pending = guardedCellsFor(watch, lockState.updatedAtIso);
          settled = [pending?.retained, pending?.retainedPeer].filter(cell => cell !== undefined);
          if (lockState.cellLock && watch?.settled && watch.lockUpdatedAtIso === lockState.updatedAtIso) {
            settled = watch.settledPeer ? [watch.settledPeer, lockState.cellLock] : [lockState.cellLock];
          }
          return lockForNextCommand(lockState, watch);
        },
        guardedBands: at => {
          const watch = this.stateStore.getState().selfHealLockWatch;
          return watch?.guard && !watch.settled && watch.lockUpdatedAtIso === at ? watch.guardedBands : undefined;
        },
        guardedCells: at => this.#guardedCells(at) ?? (settled.length === 2 ? { retained: settled[0]! } : undefined),
        cachedTelemetry: () => this.monitor.getCachedTelemetry(),
        partlyApplied: partial => {
          // Keep the original error for the caller and audit. Only a
          // confirmed restriction enters the same watch as a full write.
          this.stateStore.update({ lockState: partial.state });
          guard(partial);
          void this.stateStore.flushAsync().catch(() => undefined);
        },
      },
      (state, ignored) => {
        if (ignored) return summaryOf("controls.lock_unchanged");
        const summaryText = `LTE=${JSON.stringify(state.lteBands)}, NR=${JSON.stringify(state.nrBands)}`;
        return { ...this.#commitLockState(state, {
          zh: t("zh-CN", "controls.band_lock_applied", { summary: summaryText }),
          en: t("en", "controls.band_lock_applied", { summary: summaryText }),
        }), ...release };
      }
    );
    // A lock on a router nobody verified is watched, and undone if the WAN stays down; a request that only
    // takes a lock off opens no watch of its own (its undo would put that lock back), but keeps an open one going
    if (outcome.experimental && !outcome.unchanged) guard(outcome);
    return outcome.state;
  }

  /** The bounds the router's own brand puts on a cell lock, checked without queueing anything (`lockCell` checks them too). */
  checkCellLock(command: CellLockCommand): void {
    this.#backend.checkCellLock(command);
  }

  async lockCell(command: CellLockCommand): Promise<PersistedLockState> {
    const { state, experimental, unchanged, previousChanged, clearedCells, retainedCell, widensOnly, releasedBands } = await this.#backend.lockCell(command, (state, ignored) => {
      if (ignored) return summaryOf("controls.lock_unchanged");
      const params = { rat: state.cellLock?.rat ?? command.rat, band: String(state.cellLock?.band ?? command.band), arfcn: state.cellLock?.arfcn ?? command.arfcn };
      return this.#commitLockState(state, {
        zh: t("zh-CN", "controls.cell_lock_applied", params),
        en: t("en", "controls.cell_lock_applied", params),
      });
    });
    // Watched like a band lock; a cell lock has nothing to write back, so its way back is the unlock
    if (experimental && !unchanged) this.onExperimentalLock?.({ lock: state, saved: null, ...(releasedBands ? { releasedBands } : {}), ...(widensOnly ? { widensOnly } : { cell: true }), ...(retainedCell ? { retainedCells: [retainedCell] } : {}), ...(clearedCells ? { clearedCells } : {}), ...(previousChanged ? { previousChanged } : {}) });
    return state;
  }

  async unlockAllLocks(): Promise<PersistedLockState> {
    return await this.#backend.unlockAll((state, remaining) => {
      const key = state.mode === "unlocked" ? "controls.unlock_all_applied" : "controls.unlock_incomplete";
      return this.#commitLockState(state, summaryOf(key), false, remaining);
    });
  }

  /**
   * Automatic lock rollback (`LOCK_ROLLBACK_AFTER_MIN`) of the lock applied at `lockUpdatedAtIso`:
   * undo the watched lock unless, inside the session, that lock turns out replaced, or the WAN re-reads as
   * back (on the HiLink stack also: mobile data as switched off). After a band lock on a router
   * nobody verified, `restore` writes back the band setting the router had before it instead.
   * Broadcasts only when it wrote.
   */
  async rollBackLocks(lockUpdatedAtIso: string, restore?: SavedBandSetting, kind?: "band" | "cell", checkCurrent?: () => boolean, hostChecked = false, checkIdentity?: RollbackRequest["checkIdentity"]): Promise<WanRepairOutcome> {
    // What a rollback that failed part-way left on the router, as it told us
    const undone: { left: PersistedLockState | null; cells?: GuardedCells } = { left: null };
    const guardedCells = this.#guardedCells(lockUpdatedAtIso);
    const request: RollbackRequest = {
      lockUpdatedAtIso,
      ...(guardedCells ? { guardedCells } : {}),
      restore,
      ...(kind ? { kind } : {}),
      ...(checkCurrent ? { checkCurrent } : {}),
      ...(checkIdentity ? { checkIdentity } : {}),
      ...(checkCurrent && hostChecked ? { hostChecked: true } : {}),
      currentLock: () => this.getPersistedLockState(),
      partlyUndone: (state, remainingCells) => {
        undone.left = state;
        if (remainingCells) undone.cells = remainingCells;
      },
    };
    try {
      return await this.#backend.rollBackLocks(request, (outcome, restored) => {
        if (!outcome.applied || !outcome.lockState) return null;
        const key = restored ? "controls.auto_restore_applied" : kind === "cell" ? "controls.auto_cell_unlock_applied" : "controls.auto_unlock_applied";
        return this.#commitLockState(outcome.lockState, summaryOf(key), true);
      });
    } catch (err) {
      // Part of the locks came off: the state says what is left, still as the watched lock, so the next try goes ahead
      const partial = undone.left;
      if (partial !== null && this.getPersistedLockState().updatedAtIso === lockUpdatedAtIso) {
        // Publish the remaining target and this watch's remaining radios in
        // one update. Never rearm a watch that ended while the command ran.
        const active = this.stateStore.getState().selfHealLockWatch;
        this.stateStore.update({
          lockState: { ...partial, updatedAtIso: lockUpdatedAtIso },
          ...(undone.cells && active?.guard && !active.settled && active.lockUpdatedAtIso === lockUpdatedAtIso
            ? { selfHealLockWatch: { ...active, guardedCells: undone.cells } } : {}),
        });
        void this.stateStore.flushAsync().catch(() => undefined);
      }
      throw err;
    }
  }


  /** Automatic reconnect (`WAN_AUTO_RECONNECT_AFTER_MIN`), guarded like `rollBackLocks`. Never a reboot. */
  async reconnectWan(): Promise<WanRepairOutcome> {
    return await this.#backend.autoReconnect((outcome, sentAtMs) => {
      if (!outcome.applied) return null;
      this.monitor.noteRedial("self_heal", sentAtMs);
      return summaryOf("controls.auto_reconnect_applied");
    });
  }

  async rebootRouter(params: { confirm: boolean }): Promise<{ rebooting: true; requestedAtIso: string }> {
    if (params.confirm !== true) {
      throw new CpeControlValidationError(
        "Remote reboot rejected: explicit { confirm: true } is mandatory"
      );
    }
    return await this.#backend.reboot(params, summaryOf("controls.reboot_triggered"));
  }

  /**
   * Redial, once. The router's answer only says it took the command: `redial` starts out with nothing
   * seen, and the regular polls fill it in (`GlobalTelemetrySnapshot.redial`).
   */
  async reconnectCellular(): Promise<{ reconnecting: true; requestedAtIso: string; redial: RedialStatus }> {
    // Noted by the summary, before the next session in the queue can poll
    let redial: RedialStatus | undefined;
    const done = await this.#backend.reconnect((sentAtMs) => {
      redial = this.monitor.noteRedial("request", sentAtMs);
      return summaryOf("controls.reconnect_triggered");
    });
    return { ...done, redial: redial! };
  }

  #preparingSchedule = false;
  #manualEdits = 0;

  /** The scheduler serializes each router session. A new schedule also needs its access
   * read, host read and durable claim to observe the same set of manual edits. */
  async prepareAccessSchedule(prepare: () => Promise<void>): Promise<void> {
    if (this.#preparingSchedule || this.#manualEdits) throw new CpeControlValidationError("Wait for the access edit to finish");
    this.#preparingSchedule = true;
    try { await prepare(); } finally { this.#preparingSchedule = false; }
  }

  async #accessEdit<T>(scheduled: boolean, run: () => Promise<T>): Promise<T> {
    if (scheduled) return run();
    if (this.#preparingSchedule) throw new CpeControlValidationError("Wait for the access schedule to finish saving");
    this.#manualEdits++;
    try { return await run(); } finally { this.#manualEdits--; }
  }

  #listContext(layer: "wifi" | "firewall", ctx: AccessRequestContext): AccessRequestContext {
    return {
      ...ctx,
      restoreSlots: () => restoreSlots(this.stateStore.getState().accessTimers.jobs, layer, ctx.schedule?.target.macAddress),
      protectSchedules: wouldRestrict => {
        if (this.stateStore.getState().accessTimers.jobs.some(job => job.layer !== layer && ownsAccess(job) && wouldRestrict(job.macAddress))) {
          throw new CpeControlValidationError("End this device's access schedule before restricting it on the other list");
        }
      },
    };
  }

  /** A timer owns only its selected device. Finish it or explicitly leave the list as
   * it is before a manual change that would contradict a scheduled transition. */
  #manualAccess(layer: "wifi" | "firewall" | "time", change: WifiAccessChange | FirewallChange): void {
    const timers = this.stateStore.getState().accessTimers.jobs.filter(ownsAccess);
    if (!timers.length) return;
    const involved = (raw: string) => timers.some(job => job.macAddress === normalizeMac(raw));
    // A replacement may cut off a device by omitting it. Compare its
    // effect on the other layer in the session with the actual lists.
    const conflict = change.kind === "mode" ? timers.some(job => job.layer === layer) :
      change.kind === "entries" ? change.add?.some(e => involved(e.macAddress)) || change.remove?.some(involved) :
        involved(change.macAddress);
    if (conflict) throw new CpeControlValidationError("End this device's access schedule before editing its access manually");
  }

  /** Apply the switches, then re-read the full settings in a second read session (`null` if skipped). */
  async setSecuritySwitches({ expectedRouter, expectedRevision, ...command }: SecurityUpdateCommand & Pick<AccessRequestContext, "expectedRouter" | "expectedRevision">): Promise<RouterSettingsSnapshot | null> {
    validateSecurityUpdateCommand(command);
    if (command.firewall && (command.firewall.mainSwitch !== undefined || command.firewall.macFilterSwitch !== undefined) &&
        this.stateStore.getState().accessTimers.jobs.some(job => ownsAccess(job) && job.layer === "firewall")) {
      throw new CpeControlValidationError("End the firewall schedules before changing these switches");
    }
    const write = () => this.#backend.setSecuritySwitches(command, summaryOf("controls.security_updated"),
      this.#listContext("firewall", { expectedRouter, expectedRevision, requesterIp: currentRequesterIp() }));
    if (command.firewall) await this.#accessEdit(false, write);
    else await write();
    // The edit already completed. Do not retry it or leave the previous
    // switches in caches when the separate settings read cannot finish.
    const before = this.monitor.getCachedSettings();
    const list = this.monitor.getCachedAccessControl()?.firewallMacFilter;
    const settings = await this.monitor.refreshSettings({ ignoreCooldown: true }).catch(() => null);
    if (!settings) {
      this.monitor.invalidateSettings(before);
      if (list && command.firewall && this.monitor.getCachedAccessControl()?.firewallMacFilter === list) {
        this.monitor.patchCachedAccessControl({ firewallMacFilter: null });
      }
    }
    return settings;
  }

  /**
   * The three writes below return what was asked for, and in `writes` what is known of it. The cached
   * settings keep the values last read from the router: only a reading changes them (the write's own
   * read-back where the driver has one, else the next settings read), never the router's "OK". Each
   * record is made in the summary, which runs before the next session in the queue.
   */
  async setWifi7Settings(input: {
    mloEnable?: boolean;
    dbhoEnable?: boolean;
  }): Promise<{ mloEnable: boolean; dbhoEnable: boolean; writes: SettingWrite[] }> {
    if (input.mloEnable === undefined && input.dbhoEnable === undefined) {
      throw new CpeControlValidationError("Specify mloEnable and/or dbhoEnable");
    }
    let writes: SettingWrite[] = [];
    const { value: { mloEnable, dbhoEnable } } = await this.#backend.setWifi7(input, ({ value }) => {
      const { before, observed, sent } = value;
      writes = this.monitor.noteSettingWrites(sent.map((key) => ({
        setting: key, requested: value[key], before: before[key],
        ...(observed ? { observed: observed[key] } : observed === null ? { missedRead: "failed" as const } : {}),
      })), () => ({ wifi7: { ...(observed ?? before) } }));
      return summaryOf("controls.wifi7_updated");
    });
    return { mloEnable, dbhoEnable, writes };
  }

  async setAntennaMode(mode: AntennaModeName): Promise<{ mode: AntennaModeName; rawCode: number; writes: SettingWrite[] }> {
    if (mode !== "auto" && mode !== "internal" && mode !== "external" && mode !== "hybrid") {
      throw new CpeControlValidationError(`Invalid antenna mode "${String(mode)}"`);
    }
    let writes: SettingWrite[] = [];
    const { value: antenna } = await this.#backend.setAntennaMode(mode, ({ value, readback }) => {
      const before = this.monitor.getCachedSettings()?.antenna.mode ?? null;
      writes = this.monitor.noteSettingWrites([{
        setting: "antennaMode", requested: value.mode, before,
        ...(readback === "match" ? { observed: value.mode } : readback === "unknown" ? { missedRead: "failed" as const } : {}),
        // The mode or the antenna in use differed, and the driver does not say what it read
        ...(readback === "mismatch" ? { mismatch: true as const } : {}),
      }], (current) => readback === "match" ? { antenna: { ...current.antenna, mode: value.mode, rawCode: String(value.rawCode) } } : {});
      return summaryOf("controls.antenna_updated", { mode });
    });
    return { ...antenna, writes };
  }

  async setMobileData(enabled: boolean): Promise<{ mobileDataEnabled: boolean; writes: SettingWrite[] }> {
    let writes: SettingWrite[] = [];
    const { value: mobileDataEnabled } = await this.#backend.setMobileData(enabled, ({ value, readback }) => {
      const before = this.monitor.getCachedSettings()?.mobileDataEnabled ?? null;
      const observed = readback === "match" ? value : readback === "mismatch" ? !value : undefined;
      writes = this.monitor.noteSettingWrites([{
        setting: "mobileDataEnabled", requested: value, before,
        ...(observed !== undefined ? { observed } : readback === "unknown" ? { missedRead: "failed" as const } : {}),
      }], () => (observed !== undefined ? { mobileDataEnabled: observed } : {}));
      return summaryOf("controls.mobile_data_updated");
    });
    return { mobileDataEnabled, writes };
  }

  /**
   * Block / unblock a Wi-Fi device or change the Wi-Fi MAC filter's mode and list. The change is
   * planned against the router's live state inside the control session (so the daemon's host and
   * the requesting device are never cut off) and verified by reading it back.
   */
  async setWifiAccess(change: WifiAccessChange, ctx: AccessRequestContext & { confirm: boolean }): Promise<AccessControlResult> {
    requireAccessConfirmation(ctx.confirm);
    if (!ctx.schedule) this.#manualAccess("wifi", change);
    const result = await this.#accessEdit(!!ctx.schedule, () =>
      this.#backend.setWifiAccess(change, this.#listContext("wifi", ctx), r =>
        !r.verified ? summaryOf("controls.access_submitted") : r.plan.write ? wifiAccessSummary(change) : null));
    return {
      accessControl: await this.#foldAccessControl({ wifiMacFilter: result.wifiMacFilter, wifiUnavailable: !!result.wifiUnavailable }),
      changed: result.verified && result.plan.write !== null,
      verified: result.verified,
      alsoBlocked: result.plan.alsoBlocked,
    };
  }

  setSecurityRules(change: SecurityChange, ctx: AccessRequestContext & { confirm: boolean }): Promise<LanResult> {
    requireAccessConfirmation(ctx.confirm);
    return this.#backend.setSecurityRules(change, ctx, result => accessSummary(result, "controls.security_rules_updated"));
  }

  async setDeviceNickname(change: NicknameChange, confirm: boolean): Promise<NicknameResult> {
    requireAccessConfirmation(confirm);
    const target = readNickname(change);
    // Discarding a local name needs a current router reading too. The
    // other resolution re-reads in the native write session itself.
    if ("resolve" in target && this.monitor.nicknames.needsFreshList(target)) {
      if (!await this.monitor.refreshTopology({ ignoreCooldown: true })) {
        throw new CpeControlValidationError("Refresh the device list and select the device again.");
      }
    }
    return await this.monitor.nicknames.change(target,
      request => this.#backend.setDeviceNickname(request, reply => accessSummary(reply, "controls.nickname_updated")),
      patch => this.monitor.patchCachedNickname(target.revision, patch));
  }

  setDhcpReservation(change: ReservationChange, ctx: AccessRequestContext & { confirm: boolean }): Promise<LanResult> {
    requireAccessConfirmation(ctx.confirm);
    return this.#backend.setDhcpReservation(change, ctx, result => accessSummary(result, "controls.dhcp_updated"));
  }

  /** Remember only verified differences. A name and the actor stay in encrypted local state. */
  async setFirewallMacFilter(change: FirewallChange, ctx: AccessRequestContext & { confirm: boolean }): Promise<AccessControlResult> {
    requireAccessConfirmation(ctx.confirm);
    const actor = currentActor();
    if (!ctx.schedule) this.#manualAccess("firewall", change);
    const result = await this.#accessEdit(!!ctx.schedule, () =>
      this.#backend.setFirewallMacFilter(change, this.#listContext("firewall", ctx), outcome => accessSummary(outcome, "controls.firewall_list_updated")));
    const { before, after, changed, verified } = result;
    const journal = this.monitor.getFirewallJournal();
    const history = journal.firewallHistory ?? [];
    const notes = firewallNotes(before, journal);
    const events: FirewallEvent[] = [];
    if (changed && after) {
      const names = change.kind === "mode" ? change.entries : change.kind === "entries" ? change.add ?? [] : [change];
      const atIso = new Date().toISOString();
      const hosts = accessHosts(this.monitor.getCachedTopology()?.hosts ?? []);
      const record = (macAddress: string, action: FirewallEvent["action"]): void => {
        const note = names.find(e => normalizeMac(e.macAddress) === macAddress)?.name;
        const previous = notes.find(e => e.macAddress === macAddress)?.name ?? history.find(e => e.macAddress === macAddress)?.name;
        const host = hosts.get(macAddress);
        const name = cleanDeviceName(note || previous || host?.displayName || "");
        events.push({ macAddress, name, channel: actor.channel, actor: cleanDeviceName(actor.label ?? ""), atIso, action,
          policy: action === "add" ? after.policy : before.policy });
      };
      for (const e of before.entries) {
        if (before.policy !== after.policy || !after.entries.some(a => a.macAddress === e.macAddress)) record(e.macAddress, "remove");
      }
      for (const e of after.entries) {
        if (before.policy !== after.policy || !before.entries.some(b => b.macAddress === e.macAddress && b.active === e.active)) record(e.macAddress, "add");
      }
    }
    const patch = {
      firewallMacFilter: after, firewallHistory: [...events, ...history].slice(0, 256),
      firewallNotes: firewallNotes(after ?? before, { firewallNotes: notes }, events),
    };
    const accessControl = await this.#foldAccessControl(patch);
    if (events.length) await this.stateStore.flushAsync();
    return { accessControl, changed, verified, alsoBlocked: [] };
  }

  /** Create, update or delete an internet time rule ("allowed online window") for one device. */
  async manageTimeRule(change: TimeRuleChange, ctx: AccessRequestContext & { confirm: boolean }): Promise<AccessControlResult> {
    requireAccessConfirmation(ctx.confirm);
    if (change.kind !== "delete" && change.rule.enabled !== false) {
      this.#manualAccess("time", { kind: "block", macAddress: change.rule.macAddress, name: "" });
    }
    const { verified, ...timeRules } = await this.#accessEdit(false, () =>
      this.#backend.manageTimeRule(change, ctx, r => r.verified ? timeRuleSummary(change) : summaryOf("controls.access_submitted")));
    // Unverified, the table may be the one from before the write (its read-back failed)
    return { accessControl: await this.#foldAccessControl({ timeRules }, !verified), changed: verified, verified, alsoBlocked: [] };
  }

  // ------------------------------------------------------------------ cellular settings (`src/cellular.ts`)

  /** The cellular settings as the router reports them now (one read session; `null`: skipped, or none on this router). */
  async readCellular(): Promise<CellularSettingsSnapshot | null> {
    return await this.monitor.refreshCellular({ ignoreCooldown: true });
  }

  /** The settings after a write, read in a session of their own; a read that fails says nothing about the write. */
  async #cellularAfter(): Promise<CellularSettingsSnapshot | null> {
    return await this.monitor.refreshCellular({ ignoreCooldown: true }).catch(() => null);
  }

  #noteLinkChange(change: LinkChange | null, kind: LinkChangeKind): void {
    this.onLinkChange?.({ kind, change, appliedAtMs: Date.now() });
  }

  async setNetworkMode(mode: NetworkMode, opts: { confirm: boolean; fiveGMode?: FiveGMode }): Promise<{ networkMode: NetworkMode; readback: ReadbackOutcome; cellular: CellularSettingsSnapshot | null }> {
    requireCellularConfirmation(opts.confirm);
    const outcome = await this.#backend.setNetworkMode(mode, summaryOf("controls.network_mode_updated", { mode }), opts.fiveGMode);
    const { previous, previous5gOption } = outcome;
    // The same mode again: an outage is not this write's doing, and an earlier watch keeps its way back
    if (!outcome.unchanged) this.#noteLinkChange(previous === null ? null : { kind: "network_mode", previous, ...(previous5gOption === undefined ? {} : { previous5gOption }) }, "network_mode");
    return { networkMode: mode, readback: outcome.readback, cellular: await this.#cellularAfter() };
  }

  /** Search for networks in range: one to three minutes, and many routers drop the connection meanwhile. */
  async scanOperators(opts: { confirm: boolean }): Promise<OperatorChoice[]> {
    requireCellularConfirmation(opts.confirm);
    return await this.#backend.scanOperators((found) => summaryOf("controls.operators_scanned", { count: found.length }));
  }

  /**
   * Have the router itself scan for nearby cells: it goes offline for up to a minute meanwhile. The list
   * goes where a sweep's does. An empty one does not: the router may only not have been done, and
   * the cells of the sweep before it are still the best answer.
   */
  async scanNearbyCells(opts: { confirm: boolean }): Promise<{ neighbors: NeighborScanSnapshot; note: string | null }> {
    if (opts.confirm !== true) throw new CpeControlValidationError("Letting the router scan for nearby cells takes it offline for up to a minute: send confirm: true");
    const neighbors = await this.#backend.scanNeighbors((found) => (found.totalCount > 0 ? summaryOf("controls.neighbors_scanned", { count: found.totalCount }) : summaryOf("controls.neighbors_scan_empty")));
    if (neighbors.totalCount === 0) return { neighbors, note: "The router found none or was not done. The scan was not sent again; the earlier list of nearby cells was kept" };
    this.monitor.keepNeighbors(neighbors);
    return { neighbors, note: null };
  }

  async selectOperator(selection: OperatorSelection, opts: { confirm: boolean }): Promise<{ operator: OperatorSelection; readback: ReadbackOutcome; cellular: CellularSettingsSnapshot | null }> {
    requireCellularConfirmation(opts.confirm);
    const summary = selection.mode === "auto" ? summaryOf("controls.operator_auto") : summaryOf("controls.operator_selected", { plmn: selection.plmn });
    const { previous, readback } = await this.#backend.selectOperator(selection, summary);
    // Handing the choice back to the router is the safe state: nothing to put back from there
    // The same operator again changes nothing: no watch, and an earlier one keeps its way back. With a technology
    // named it can (5G to 4G): the router does not report the one it had, so that is watched like every other change
    if (selection.mode === "manual" && !(selection.rat === null && previous !== null && sameOperatorSelection(previous, selection))) this.#noteLinkChange(previous === null ? null : { kind: "operator", previous }, "operator");
    return { operator: selection, readback, cellular: await this.#cellularAfter() };
  }

  async setSimSlot(slot: SimSlotRef, opts: { confirm: boolean }): Promise<{ simSlot: SimSlotRef; cellular: CellularSettingsSnapshot | null }> {
    requireCellularConfirmation(opts.confirm);
    const { previous } = await this.#backend.setSimSlot(slot, { zh: t("zh-CN", "controls.sim_slot_updated", { slot: simSlotLabel("zh-CN", slot) }), en: t("en", "controls.sim_slot_updated", { slot: simSlotLabel("en", slot) }) });
    // The slot already in use changes nothing: no watch, and an earlier one keeps its way back
    if (!sameSimSlot(previous, slot)) this.#noteLinkChange(previous === null ? null : { kind: "sim_slot", previous }, "sim_slot");
    return { simSlot: slot, cellular: await this.#cellularAfter() };
  }

  /** The summary names no access point: an APN can name a company's private network. */
  async setApn(choice: ApnChoice, opts: { confirm: boolean }): Promise<{ apnMode: ApnChoice["mode"]; cellular: CellularSettingsSnapshot | null }> {
    requireCellularConfirmation(opts.confirm);
    const { previous } = await this.#backend.setApn(choice, summaryOf(choice.mode === "auto" ? "controls.apn_auto" : "controls.apn_updated"));
    this.#noteLinkChange(previous === null ? null : { kind: "apn", previous }, "apn");
    return { apnMode: choice.mode, cellular: await this.#cellularAfter() };
  }

  /** Self-healing's way back from one of the changes above (`WanSelfHeal.guardLinkChange`). Broadcasts only when it wrote. */
  async revertLinkChange(change: LinkChange): Promise<WanRepairOutcome> {
    return await this.#backend.revertLinkChange(change, (outcome) =>
      outcome.applied
        ? { zh: t("zh-CN", "controls.link_restored", { setting: t("zh-CN", LINK_SETTING_KEYS[change.kind]) }), en: t("en", "controls.link_restored", { setting: t("en", LINK_SETTING_KEYS[change.kind]) }) }
        : null
    );
  }

  /** Enter the SIM card's PIN, once. The PIN goes to the router and nowhere else. */
  async enterSimPin(pin: string, opts: { confirm: boolean }): Promise<SimPinOutcome> {
    requireCellularConfirmation(opts.confirm);
    return await this.#backend.enterSimPin(pin, (outcome) => summaryOf(outcome.accepted ? "controls.sim_pin_accepted" : "controls.sim_pin_refused"));
  }

  async setSimPinLock(enabled: boolean, pin: string, opts: { confirm: boolean }): Promise<SimPinOutcome> {
    requireCellularConfirmation(opts.confirm);
    return await this.#backend.setSimPinLock(enabled, pin, (outcome) => summaryOf(!outcome.accepted ? "controls.sim_pin_refused" : enabled ? "controls.sim_pin_lock_on" : "controls.sim_pin_lock_off"));
  }

  /** Airplane mode is a deliberate disconnect, like mobile data off: nothing undoes it but its owner. */
  async setAirplaneMode(enabled: boolean, opts: { confirm: boolean }): Promise<{ airplaneMode: boolean }> {
    requireCellularConfirmation(opts.confirm);
    return await this.#backend.setAirplaneMode(enabled, summaryOf(enabled ? "controls.airplane_on" : "controls.airplane_off"));
  }

  /**
   * `dataRoaming` is the switch as the write's session read it back, or what was asked for where it
   * could not be read: `write.state` tells which. The cached settings only ever take the reading.
   */
  async setRoaming(enabled: boolean, opts: { confirm: boolean }): Promise<{ dataRoaming: boolean; write: SettingWrite<"dataRoaming"> }> {
    requireCellularConfirmation(opts.confirm);
    const before = this.monitor.getCachedCellular()?.dataRoaming ?? null;
    let write!: SettingWrite<"dataRoaming">;
    const { observed } = await this.#backend.setRoaming(enabled, (done) => {
      const nowMs = Date.now();
      write = acceptedWrite("dataRoaming", enabled, before, nowMs);
      if (done.observed !== null) {
        write = observeSetting(write, done.observed, nowMs);
        this.monitor.patchCachedCellularRoaming(done.observed);
      } else write = { ...write, missedRead: "failed" };
      return summaryOf(enabled ? "controls.roaming_on" : "controls.roaming_off");
    });
    return { dataRoaming: observed ?? enabled, write };
  }

  async setDataLimit(limit: DataLimitSetting, opts: { confirm: boolean }): Promise<{ dataLimit: DataLimitSetting; cellular: CellularSettingsSnapshot | null }> {
    requireCellularConfirmation(opts.confirm);
    const dataLimit = await this.#backend.setDataLimit(limit, summaryOf(limit.enabled ? "controls.data_limit_on" : "controls.data_limit_off"));
    return { dataLimit, cellular: await this.#cellularAfter() };
  }

  async resetTraffic(opts: { confirm: boolean }): Promise<{ reset: true }> {
    requireCellularConfirmation(opts.confirm);
    await this.#backend.resetTraffic(summaryOf("controls.traffic_reset"));
    return { reset: true };
  }

  /** The code and the answer stay out of the summary: one is typed by a person, the other written by an operator. */
  async sendUssd(request: UssdRequest, opts: { confirm: boolean }): Promise<UssdAnswer> {
    requireCellularConfirmation(opts.confirm);
    // A token or an agent is held to the owner's USSD limits; the console and Telegram are the owner
    const channel = currentActor().channel;
    if (channel === "token" || channel === "mcp") this.ussdAgentGuard.admit(request);
    return await this.#backend.sendUssd(request, summaryOf(request.kind === "cancel" ? "controls.ussd_cancelled" : "controls.ussd_sent"));
  }

  async #foldAccessControl(patch: Partial<Pick<AccessControlSnapshot, "wifiMacFilter" | "wifiUnavailable" | "timeRules" | "firewallMacFilter" | "firewallHistory" | "firewallNotes">>, unread = false): Promise<AccessControlSnapshot | null> {
    if (this.monitor.patchCachedAccessControl(patch, unread)) return this.monitor.getCachedAccessControl();
    // The verified edit and its journal are already saved locally. A missing
    // initial snapshot must not turn it into a failed write or invite a retry.
    return await this.monitor.refreshAccessControl({ ignoreCooldown: true }).catch(() => null);
  }

  /** Persist the applied lock state before `control:applied` is broadcast with it. */
  #commitLockState(state: PersistedLockState, text: { zh: string; en: string }, recovered = false, remaining?: GuardedCells): ControlSummary {
    // A successful rollback may restore a narrower mask or leave a band lock
    // beside a released cell. Persist its settled timestamp with the state.
    const prior = recovered && state.cellLock ? this.#guardedCells(this.getPersistedLockState().updatedAtIso) : undefined;
    const peer = [prior?.retained, prior?.retainedPeer].find(c => c && c.rat !== state.cellLock?.rat);
    const active = this.stateStore.getState().selfHealLockWatch;
    this.stateStore.update({ lockState: state, ...(remaining && active?.guard && !active.settled && active.lockUpdatedAtIso === state.updatedAtIso
      ? { selfHealLockWatch: { ...active, guardedCells: remaining } }
      : recovered && state.mode !== "unlocked" ? {
      selfHealLockWatch: { lockUpdatedAtIso: state.updatedAtIso, settled: true, ...(peer ? { settledPeer: peer } : {}) },
    } : {}) });
    void this.stateStore.flushAsync().catch(() => undefined);
    return { ...text, lockState: state };
  }
}

/** The watch and public lock are separately deserialized after a restart. */
function sameCell(a: NonNullable<PersistedLockState["cellLock"]>, b: NonNullable<PersistedLockState["cellLock"]>): boolean {
  return a.rat === b.rat && a.band === b.band && a.arfcn === b.arfcn && a.pci === b.pci && a.scsKhz === b.scsKhz &&
    (a.more?.length ?? 0) === (b.more?.length ?? 0) && (a.more ?? []).every((c, i) => {
      const other = b.more?.[i];
      return other && c.band === other.band && c.pci === other.pci && c.arfcn === other.arfcn;
    });
}

function requireAccessConfirmation(confirm: boolean): void {
  if (confirm !== true) {
    throw new CpeControlValidationError("Access control changes require explicit { confirm: true }");
  }
}

function requireCellularConfirmation(confirm: boolean): void {
  if (confirm !== true) {
    throw new CpeControlValidationError("Cellular setting changes require explicit { confirm: true }");
  }
}

/** How a summary names the setting a change is put back to. */
const LINK_SETTING_KEYS: Readonly<Record<LinkChangeKind, I18nKey>> = {
  sim_slot: "controls.link_sim_slot",
  network_mode: "controls.link_network_mode",
  operator: "controls.link_operator",
  apn: "controls.link_apn",
};

/** A link change's setting as a sentence names it. */
export function linkSettingName(locale: "zh-CN" | "en", kind: LinkChangeKind): string {
  return t(locale, LINK_SETTING_KEYS[kind]);
}

/** A SIM slot as a summary names it. */
function summaryOf(key: I18nKey, params: Record<string, string | number> = {}): ControlSummary {
  return { zh: t("zh-CN", key, params), en: t("en", key, params) };
}

/** A POST without a conclusive read-back is still audited with its actor and read-back suffix. */
function accessSummary(result: { changed: boolean; verified: boolean }, key: I18nKey): ControlSummary | null {
  if (!result.verified) return summaryOf("controls.access_submitted");
  return result.changed ? summaryOf(key) : null;
}

/** Control summaries are broadcast and logged, so MACs keep only their vendor prefix. */
function wifiAccessSummary(change: WifiAccessChange): ControlSummary {
  switch (change.kind) {
    case "block":
      return summaryOf("controls.wifi_access_blocked", { mac: maskMacTail(change.macAddress) });
    case "unblock":
      return summaryOf("controls.wifi_access_unblocked", { mac: maskMacTail(change.macAddress) });
    case "mode":
      return summaryOf("controls.wifi_filter_mode", { mode: change.mode });
    case "entries":
      return summaryOf("controls.wifi_filter_entries", { count: (change.add?.length ?? 0) + (change.remove?.length ?? 0) });
  }
}

/** The number at the end of a path such as `…TimeRule.3.` (one trailing dot allowed), or `null`; one pass, no backtracking. */
export function trailingNumber(id: string): string | null {
  const body = id.endsWith(".") ? id.slice(0, -1) : id;
  let start = body.length;
  while (start > 0 && body.charCodeAt(start - 1) >= 48 && body.charCodeAt(start - 1) <= 57) start -= 1;
  return start < body.length ? body.slice(start) : null;
}

function timeRuleSummary(change: TimeRuleChange): ControlSummary {
  // The router's IDs are TR-069 paths (`InternetGatewayDevice.X_FireWall.TimeRule.3.`); show the number
  if (change.kind === "delete") return summaryOf("controls.time_rule_deleted", { detail: `#${trailingNumber(change.id) ?? change.id}` });
  const r = change.rule;
  const detail = `${maskMacTail(r.macAddress)} ${r.weekMask} ${r.startTime}-${r.endTime}`;
  return summaryOf(change.kind === "create" ? "controls.time_rule_created" : "controls.time_rule_updated", { detail });
}
