import type { NicknameChange, NicknameUpdate } from "./device-nickname.ts";
import { SECURITY_ACTIONS, type SecurityChange } from "./network-rules.ts";
import type { LanSection, LanSettings, LanResult, ReservationChange } from "./lan-settings.ts";
import type { AccessControlSnapshot, AccessRequestContext, FirewallResult, TimeRuleResult } from "./access-control.ts";
import type { FirewallChange, TimeRuleChange, WifiAccessChange, WifiWriteResult } from "./access-plan.ts";
import type {
  ApnChoice,
  ApnRestore,
  CellularSettingsSnapshot,
  DataLimitSetting,
  LinkChange,
  NetworkMode,
  OperatorChoice,
  OperatorSelection,
  SimPinOutcome,
  SimSlotRef,
  UssdAnswer,
  UssdRequest,
  FiveGMode,
} from "./cellular.ts";
import {
  type AntennaModeName,
  type BandLockCommand,
  type CellLockCommand,
  CpeControlValidationError,
  type GlobalTelemetrySnapshot,
  type NeighborScanSnapshot,
  type GuardedCells,
  type PersistedLockState,
  type RouterSettingsSnapshot,
  type SecurityUpdateCommand,
  type TerminalTopologySnapshot,
} from "./cpe-domain.ts";
import { type ControlAction, CONTROL_FEATURES, type SecuritySwitch, securitySwitchesIn } from "./features.ts";
import { type ReadbackOutcome, gateRefuses } from "./device-access.ts";
import type { DeviceProbeResult } from "./device-profile.ts";
import { type DiscoveredEndpoint, discoverEndpoints } from "./endpoint-discovery.ts";
import { guardedCellsFor, lockForNextCommand, narrowedWatch } from "./state-store.ts";
import type { RouterFamily } from "./router-family.ts";
import type { RouterDriver, RouterSession, SessionlessRead } from "./router-session.ts";
import type {
  AcceptedSetting,
  AntennaChoice,
  BandLockOutcome,
  ControlSummary,
  LinkChangeOutcome,
  NetworkModeOutcome,
  LockContext,
  LockOutcome,
  RollbackRequest,
  SchedulerPriority,
  SmsListRequest,
  SmsListing,
  SmsSendOutcome,
  SmsUnreadPeek,
  WanRepairOutcome,
  Wifi7Outcome,
  WriteContext,
} from "./router-contract.ts";
import type { MutexSessionScheduler } from "./scheduler.ts";
import type { PreparedSmsSubmission, SubmitSmsOptions } from "./sms/submission.ts";

/**
 * What FengSui asks of a router, whatever its brand: one verb per thing the daemon reads or writes,
 * each a single scheduled session. The services above it (`CpeMonitor`, `CpeControlService`,
 * `SmsService`) speak only this interface, and it has one implementation, `SessionBackend` below,
 * which knows no brand: it queues, gates, audits and records, and leaves what goes to the router to
 * the brand's `RouterSession` (`src/router-session.ts`) and what is checked before queueing to the
 * brand's `RouterDriver`.
 *
 * A verb a router has no implementation of resolves `null` (a read: nothing to show) or is refused by
 * the write gate (a write: nothing is sent). To give a brand a capability another one already has,
 * implement it in that brand's session; to add a capability, add the verb here and to
 * `RouterSession`, and implement it where a brand's interface can do it.
 */
export interface RouterBackend {
  readonly family: RouterFamily;

  // ------------------------------------------------------------------ reads (`null`: skipped, yielded, or not on this router)

  /** Who the router is and what it can do: once at start, and when the console tests the connection. */
  identify(priority: SchedulerPriority): Promise<DeviceProbeResult | null>;
  /** The 5 s poll: signal, carriers, traffic, temperature (`smsCounters`: also the SMS counts, where the family has SMS). */
  readTelemetry(opts: ReadRequest & { smsCounters: boolean; pollIntervalMs?: number }): Promise<GlobalTelemetrySnapshot | null>;
  readNeighbors(opts: ReadRequest): Promise<NeighborScanSnapshot | null>;
  readTopology(opts: ReadRequest): Promise<TerminalTopologySnapshot | null>;
  readSettings(opts: ReadRequest): Promise<RouterSettingsSnapshot | null>;
  readLanSettings(section: LanSection): Promise<LanSettings | null>;
  readAccessControl(opts: ReadRequest): Promise<AccessControlSnapshot | null>;
  /**
   * The messages the router stores. The SMS counts ride on `readTelemetry`; this is the session a
   * sync opens when they moved. `null`: skipped, yielded, or no SMS on this router.
   */
  listSms(request: SmsListRequest): Promise<SmsListing | null>;
  /**
   * The unread count without a session, for the badge while a person is signed in to the router's
   * page. `null`: the family has no login-free count (nothing is sent).
   */
  peekSmsUnread(): Promise<SmsUnreadPeek | null>;
  /**
   * The cellular settings the console shows beside the poll's status: the network mode and the ones
   * on offer, the SIM slots, how the operator is chosen, the access point, the data limit. `null`:
   * skipped, yielded, or the router's interface has no read for any of them.
   */
  readCellular(opts: ReadRequest): Promise<CellularSettingsSnapshot | null>;
  /**
   * An agent's read-only look at endpoints FengSui does not read yet (`probe_router_endpoints`), one
   * GET each in one session. `null`: no session (someone on the router's page, the breaker, or a
   * router whose interface this discovery does not speak).
   */
  probeEndpoints(paths: ReadonlyArray<string>): Promise<DiscoveredEndpoint[] | null>;

  // ------------------------------------------------------------------ writes (checked before queueing, gated, never replayed)

  /** Lock LTE / NR bands. `summary` commits the new lock state before the write is broadcast. */
  lockBands(command: BandLockCommand, ctx: LockContext, summary: LockSummary): Promise<BandLockOutcome>;
  lockCell(command: CellLockCommand, summary: LockSummary): Promise<LockOutcome>;
  /**
   * What `lockCell` checks before it queues anything, on its own: the bounds of the router's own
   * brand (bands, channels, how many cells one lock takes). Throws `CpeControlValidationError`;
   * nothing is sent. For an entry with a rule of its own to apply after it (an agent's tool).
   */
  checkCellLock(command: CellLockCommand): void;
  /** Take every band and cell lock off. */
  unlockAll(summary: (state: PersistedLockState, remaining?: GuardedCells) => ControlSummary): Promise<PersistedLockState>;
  /**
   * The automatic way back from a lock that cut the WAN: skipped when the lock was replaced meanwhile
   * or the WAN re-reads as up; otherwise the bands saved before a band lock on a router nobody
   * verified are written back (`restore`), or every lock is cleared. `summary` gets whether the
   * saved bands went back.
   */
  rollBackLocks(request: RollbackRequest, summary: (outcome: WanRepairOutcome, restored: boolean) => ControlSummary | null): Promise<WanRepairOutcome>;
  reboot(params: { confirm: boolean }, summary: ControlSummary): Promise<{ rebooting: true; requestedAtIso: string }>;
  /** Redial the cellular connection (someone asked for it). `summary` runs before the next session begins, with the time right before the command went out. */
  reconnect(summary: (sentAtMs: number) => ControlSummary): Promise<{ reconnecting: true; requestedAtIso: string }>;
  /**
   * Self-healing's redial (`WAN_AUTO_RECONNECT_AFTER_MIN`): skipped when, inside the session, the WAN
   * re-reads as up or mobile data as switched off. Never a reboot.
   */
  autoReconnect(summary: (outcome: WanRepairOutcome, sentAtMs: number) => ControlSummary | null): Promise<WanRepairOutcome>;
  /** As for the two below, `summary` runs once the router accepted the write and before the next session begins. */
  setMobileData(enabled: boolean, summary: (done: AcceptedSetting<boolean>) => ControlSummary): Promise<AcceptedSetting<boolean>>;
  /** UPnP, DMZ and the firewall switches (checked before queueing). */
  setSecuritySwitches(command: SecurityUpdateCommand, summary: ControlSummary, ctx: AccessRequestContext): Promise<void>;
  setWifi7(input: { mloEnable?: boolean; dbhoEnable?: boolean }, summary: (done: AcceptedSetting<Wifi7Outcome>) => ControlSummary): Promise<AcceptedSetting<Wifi7Outcome>>;
  setAntennaMode(mode: AntennaModeName, summary: (done: AcceptedSetting<AntennaChoice>) => ControlSummary): Promise<AcceptedSetting<AntennaChoice>>;
  /**
   * Block or unblock a Wi-Fi device, or change the Wi-Fi MAC filter's mode and list: planned against
   * the router's state inside the session (the daemon's host and the requesting device are never cut
   * off) and read back.
   */
  setSecurityRules(change: SecurityChange, ctx: AccessRequestContext, summary: (result: LanResult) => ControlSummary | null): Promise<LanResult>;
  setDeviceNickname(change: NicknameChange, summary: (result: NicknameUpdate) => ControlSummary | null): Promise<NicknameUpdate>;
  setDhcpReservation(change: ReservationChange, ctx: AccessRequestContext, summary: (result: LanResult) => ControlSummary | null): Promise<LanResult>;
  setFirewallMacFilter(change: FirewallChange, ctx: AccessRequestContext, summary: (result: FirewallResult) => ControlSummary | null): Promise<FirewallResult>;
  setWifiAccess(change: WifiAccessChange, ctx: AccessRequestContext, summary: (result: WifiWriteResult) => ControlSummary | null): Promise<WifiWriteResult>;
  /** Create, update or delete an internet time rule for one device. */
  manageTimeRule(change: TimeRuleChange, ctx: AccessRequestContext, summary: (result: TimeRuleResult) => ControlSummary): Promise<TimeRuleResult>;
  /**
   * Send one message to the recipients of `prepared` (checked before any session is queued). Sent
   * once: after the router took it (`options.onAccepted`), nothing that goes wrong makes it a failed
   * send, so no caller sends it again.
   */
  sendSms(prepared: PreparedSmsSubmission, options: SubmitSmsOptions, summary: (outcome: SmsSendOutcome) => ControlSummary): Promise<SmsSendOutcome>;
  /** Mark the messages at these storage indices read on the router; resolves how many it wrote (`0`: the family keeps no read state to write). */
  markSmsRead(indices: ReadonlyArray<number>, summary: (count: number) => ControlSummary): Promise<number>;
  /** Delete the messages at these storage indices from the router. */
  deleteSms(indices: ReadonlyArray<number>, summary: (count: number) => ControlSummary): Promise<number>;

  // ------------------------------------------------------------------ cellular settings (`src/cellular.ts`; each sent once, read back)

  /**
   * Switch the network mode. Like the three below it can take the router off the network by accident:
   * `previous` is the value read right before the write in its session (`null`: none read), what
   * `revertLinkChange` puts back if the WAN stays down.
   */
  setNetworkMode(mode: NetworkMode, summary: ControlSummary, fiveGMode?: FiveGMode): Promise<ReadBack<NetworkModeOutcome>>;
  /** Have the router itself scan for nearby cells, sent once: it goes offline for up to a minute meanwhile. Empty: it found none or was not done. */
  scanNeighbors(summary: (found: NeighborScanSnapshot) => ControlSummary): Promise<NeighborScanSnapshot>;
  /** Search for the networks in range (one to three minutes; the connection may drop meanwhile). Their names are the operators' own text. */
  scanOperators(summary: (found: OperatorChoice[]) => ControlSummary): Promise<OperatorChoice[]>;
  /** Register with one operator's network, or hand the choice back to the router. */
  selectOperator(selection: OperatorSelection, summary: ControlSummary): Promise<ReadBack<LinkChangeOutcome<OperatorSelection>>>;
  setSimSlot(slot: SimSlotRef, summary: ControlSummary): Promise<LinkChangeOutcome<SimSlotRef>>;
  setApn(choice: ApnChoice, summary: ControlSummary): Promise<LinkChangeOutcome<ApnRestore>>;
  /**
   * The way back from one of the four changes above when the WAN stayed down: skipped when the WAN
   * re-reads as up, or mobile data or the radio as switched off on purpose, inside the session.
   */
  revertLinkChange(change: LinkChange, summary: (outcome: WanRepairOutcome) => ControlSummary | null): Promise<WanRepairOutcome>;
  /**
   * Enter the SIM card's PIN, once: refused before anything is sent unless the router reports, in this
   * session, more than one attempt left. A PIN the card refuses resolves `accepted: false`.
   */
  enterSimPin(pin: string, summary: (outcome: SimPinOutcome) => ControlSummary): Promise<SimPinOutcome>;
  /** Turn the card's "ask for the PIN at every start" on or off, under the same rule. */
  setSimPinLock(enabled: boolean, pin: string, summary: (outcome: SimPinOutcome) => ControlSummary): Promise<SimPinOutcome>;
  /** `true` switches the cellular radio off. A deliberate disconnect, like mobile data off: never undone on its own. */
  setAirplaneMode(enabled: boolean, summary: ControlSummary): Promise<{ airplaneMode: boolean }>;
  /** Whether data may be used while roaming. */
  setRoaming(enabled: boolean, summary: (done: RoamingOutcome) => ControlSummary): Promise<RoamingOutcome>;
  /** The monthly data limit the router itself keeps. */
  setDataLimit(limit: DataLimitSetting, summary: ControlSummary): Promise<DataLimitSetting>;
  /** Clear the router's own traffic counters. */
  resetTraffic(summary: ControlSummary): Promise<void>;
  /** Send a USSD code, answer the network's question, or end the session. The answer is the operator's text. */
  sendUssd(request: UssdRequest, summary: ControlSummary): Promise<UssdAnswer>;
}

export interface ReadRequest {
  ignoreCooldown?: boolean | undefined;
  /** Told once the read is in its session: every write before it in the queue is over, none after it has begun. */
  onSession?: (() => void) | undefined;
}

/** What a write's session found, with how its read-back went. */
export type ReadBack<T> = T & { readback: ReadbackOutcome };

/** The roaming switch as the write's session read it back (`null`: it could not). */
export interface RoamingOutcome {
  observed: boolean | null;
  readback: ReadbackOutcome;
}

/** Commits a lock state and words the write for the broadcast and the audit log. */
export type LockSummary = (state: PersistedLockState, unchanged?: true) => ControlSummary;

/** The write that puts each kind of link change back, filed under the setting's own feature. */
const LINK_REVERTS: Readonly<Record<LinkChange["kind"], ControlAction>> = {
  sim_slot: "auto_restore_sim_slot",
  network_mode: "auto_restore_network_mode",
  operator: "auto_restore_operator",
  apn: "auto_restore_apn",
};

/**
 * The one `RouterBackend`: each verb is one session through the scheduler's queue, avoidance, breaker
 * and write gate, on the connection in use (`scheduler.driver`, `scheduler.read`, `scheduler.control`).
 * Stateless: a connection saved with another brand is spoken to by that brand's session from the next
 * verb on.
 */
export class SessionBackend implements RouterBackend {
  readonly #scheduler: MutexSessionScheduler;

  constructor(scheduler: MutexSessionScheduler) {
    this.#scheduler = scheduler;
  }

  get family(): RouterFamily {
    return this.#scheduler.getFamily();
  }

  get #driver(): RouterDriver {
    return this.#scheduler.driver;
  }

  /** Whether a read is worth a session on this router. */
  #reads(section: SessionlessRead): boolean {
    return this.#driver.reads(section, this.#scheduler.device);
  }

  /** A write: refused before anything is queued where no form of the brand's interface has it. */
  #write<T>(action: ControlAction, run: (session: RouterSession, write: WriteContext) => Promise<T>, summary?: ControlSummary | ((value: T) => ControlSummary | null), purpose?: "restoreBands", switches?: ReadonlyArray<SecuritySwitch>): Promise<T> {
    if (!this.#driver.writes(CONTROL_FEATURES[action])) return this.#scheduler.refuse(action);
    return this.#scheduler.control(action, run, summary, purpose, switches);
  }

  identify(priority: SchedulerPriority): Promise<DeviceProbeResult | null> {
    return this.#scheduler.read((session) => session.identify("startup"), { priority });
  }

  readTelemetry(opts: ReadRequest & { smsCounters: boolean; pollIntervalMs?: number }): Promise<GlobalTelemetrySnapshot | null> {
    const scheduler = this.#scheduler;
    return scheduler.read((session) => scheduler.readSection("telemetry", () => session.readTelemetry({ smsCounters: opts.smsCounters, pollIntervalMs: opts.pollIntervalMs })), { priority: "normal", ignoreCooldown: opts.ignoreCooldown });
  }

  readNeighbors(opts: ReadRequest): Promise<NeighborScanSnapshot | null> {
    const scheduler = this.#scheduler;
    return scheduler.read((session) => scheduler.readSection("neighbors", () => session.readNeighbors()), { priority: "low", ignoreCooldown: opts.ignoreCooldown });
  }

  async readTopology(opts: ReadRequest): Promise<TerminalTopologySnapshot | null> {
    if (!this.#reads("topology")) return null;
    const scheduler = this.#scheduler;
    return await scheduler.read((session) => scheduler.readSection("topology", () => session.readTopology()), { priority: "low", ignoreCooldown: opts.ignoreCooldown });
  }

  async readSettings(opts: ReadRequest): Promise<RouterSettingsSnapshot | null> {
    if (!this.#reads("settings")) return null;
    const scheduler = this.#scheduler;
    return await scheduler.read((session) => {
      opts.onSession?.();
      return scheduler.readSection("settings", () => session.readSettings());
    }, { priority: "normal", ignoreCooldown: opts.ignoreCooldown });
  }

  async readLanSettings(section: LanSection): Promise<LanSettings | null> {
    if (!this.#reads(section)) return null;
    return await this.#scheduler.read(async session => {
      const result = await session.readLanSettings(section);
      // A switched-off service or an empty list is no evidence about the data in a mapping.
      if (result?.section === "routerLog") this.#scheduler.noteRead(result.section, { available: true });
      if (result?.section === "upnpMappings" && result.entries.length) this.#scheduler.noteRead(result.section, { available: true });
      return result;
    }, { priority: "normal" });
  }

  async readAccessControl(opts: ReadRequest): Promise<AccessControlSnapshot | null> {
    if (!this.#reads("accessControl")) return null;
    const scheduler = this.#scheduler;
    return await scheduler.read((session) => scheduler.readSection("accessControl", () => session.readAccessControl()), { priority: "low", ignoreCooldown: opts.ignoreCooldown });
  }

  async listSms(request: SmsListRequest): Promise<SmsListing | null> {
    if (!this.#reads("sms")) return null;
    const scheduler = this.#scheduler;
    return await scheduler.read((session) => scheduler.readSection("sms", () => session.listSms(request)), { priority: request.priority });
  }

  async peekSmsUnread(): Promise<SmsUnreadPeek | null> {
    return this.#driver.peekSmsUnread ? await this.#driver.peekSmsUnread(this.#scheduler) : null;
  }

  async readCellular(opts: ReadRequest): Promise<CellularSettingsSnapshot | null> {
    if (!this.#reads("cellular")) return null;
    return (await this.#scheduler.read((session) => session.readCellular(), { priority: "normal", ignoreCooldown: opts.ignoreCooldown })) ?? null;
  }

  async probeEndpoints(paths: ReadonlyArray<string>): Promise<DiscoveredEndpoint[] | null> {
    if (!this.#reads("endpoints")) return null;
    return await discoverEndpoints(paths, (probe) =>
      this.#scheduler.read((session) => {
        if (!session.discovery) throw new CpeControlValidationError("This router's interface has no endpoint discovery");
        return probe(session.discovery);
      }, { priority: "low" })
    );
  }

  /** A confirmed release narrows the old watch, without restarting its clock
   * or making its survival depend on the success of the next write. */
  readonly #observedRelease = (state: PersistedLockState, guardedCells: GuardedCells, superseded?: true): void => {
    const store = this.#scheduler.stateStore;
    const { lockState, selfHealLockWatch: watch } = store.getState();
    if (lockState.updatedAtIso !== state.updatedAtIso) return;
    const active = watch?.guard && !watch.settled && watch.lockUpdatedAtIso === state.updatedAtIso;
    const peer = guardedCells.retained;
    store.update({ lockState: state, ...(superseded ? {
      selfHealLockWatch: { lockUpdatedAtIso: state.updatedAtIso, settled: true, ...(peer ? { settledPeer: peer } : {}) },
    } : active ? { selfHealLockWatch: narrowedWatch(watch, state, guardedCells) } : {}) });
    void store.flushAsync().catch(() => undefined);
  };

  lockBands(command: BandLockCommand, ctx: LockContext, summary: LockSummary): Promise<BandLockOutcome> {
    // Checked before queueing against the router the gate goes by (a write it refuses says so first), and again in the session
    this.#driver.checkBandLock?.(command, this.#scheduler.device);
    return this.#write("lock_band", (session, write) => session.lockBands(command, { ...ctx, observedRelease: this.#observedRelease }, write),
      outcome => ({ ...summary(outcome.state, outcome.unchanged), ...(outcome.widensOnly ? { widensOnly: true } : {}) }));
  }

  checkCellLock(command: CellLockCommand): void {
    this.#driver.checkCellLock?.(command, this.#scheduler.device);
  }

  lockCell(command: CellLockCommand, summary: LockSummary): Promise<LockOutcome> {
    this.checkCellLock(command);
    return this.#write("lock_cell", async (session, write) => {
      const { lockState, selfHealLockWatch } = this.#scheduler.stateStore.getState();
      const settled = selfHealLockWatch?.settled && selfHealLockWatch.lockUpdatedAtIso === lockState.updatedAtIso;
      const peer = settled ? selfHealLockWatch.settledPeer : undefined;
      const previous = peer ? { retained: peer } : guardedCellsFor(selfHealLockWatch, lockState.updatedAtIso);
      const outcome = await session.lockCell(command, write, lockForNextCommand(lockState, selfHealLockWatch), previous, this.#observedRelease);
      const prior = lockState.cellLock?.rat === command.rat ? peer : lockState.cellLock;
      if (settled && outcome.experimental && !outcome.previousChanged && prior && prior.rat !== command.rat &&
          !outcome.clearedCells?.includes(prior.rat)) return { ...outcome, retainedCell: prior };
      return outcome;
    }, outcome => ({ ...summary(outcome.state, outcome.unchanged), ...(outcome.widensOnly ? { widensOnly: true } : {}) }));
  }

  unlockAll(summary: (state: PersistedLockState, remaining?: GuardedCells) => ControlSummary): Promise<PersistedLockState> {
    let remaining: GuardedCells | undefined;
    return this.#write("unlock_rf_locks", async (session, write) => {
      const { lockState, selfHealLockWatch } = this.#scheduler.stateStore.getState();
      let partial: PersistedLockState | undefined;
      try {
        return await session.unlockAll(write, {
          observedRelease: this.#observedRelease,
          previous: lockState,
          guarded: guardedCellsFor(selfHealLockWatch, lockState.updatedAtIso),
          partlyApplied: (left, cells) => { partial = left; if (cells) remaining = cells; },
        });
      } catch (error) {
        if (partial) summary(partial, remaining);
        throw error;
      }
    }, state => summary(state, remaining));
  }

  async rollBackLocks(request: RollbackRequest, summary: (outcome: WanRepairOutcome, restored: boolean) => ControlSummary | null): Promise<WanRepairOutcome> {
    // A band watch needs the band switch even when the previous mask was unreadable.
    // The cell switch alone cannot authorize recovery of that setting.
    const bands = request.restore !== undefined || request.kind === "band";
    const action = bands ? "lock_band" : "auto_unlock_rf_locks";
    const checkCurrent = () => !this.#manualDisconnect() && !gateRefuses(this.#scheduler.device.actionAccess(action)) && (request.checkCurrent?.() ?? true);
    const guardedBands = () => {
      const current = this.#scheduler.stateStore.getState().selfHealLockWatch;
      return current?.guard && !current.settled && current.lockUpdatedAtIso === request.lockUpdatedAtIso ? current.guardedBands : undefined;
    };
    const done = await this.#write("auto_unlock_rf_locks",
      (session, write) => session.rollBackLocks({ ...request, checkCurrent, guardedBands, observedRelease: this.#observedRelease }, write),
      (result) => summary(result.outcome, result.restored), bands ? "restoreBands" : undefined);
    return done.outcome.applied && done.restored ? { ...done.outcome, restored: true } : done.outcome;
  }

  reboot(params: { confirm: boolean }, summary: ControlSummary): Promise<{ rebooting: true; requestedAtIso: string }> {
    return this.#write("reboot_cpe", (session, write) => session.reboot(params, write), summary);
  }

  reconnect(summary: (sentAtMs: number) => ControlSummary): Promise<{ reconnecting: true; requestedAtIso: string }> {
    let sentAtMs = 0;
    return this.#write("reconnect_cellular", (session, write) => {
      sentAtMs = Date.now();
      return session.reconnect(write);
    }, () => summary(sentAtMs));
  }

  /** The owner may have switched mobile data off while a repair waited in the queue. */
  #manualDisconnect(): WanRepairOutcome | null {
    const off = this.#scheduler.stateStore.getState().selfHealTarget?.disconnected;
    return off ? { applied: false, skipped: off.flight ? "airplane_mode" : "mobile_data_off" } : null;
  }

  autoReconnect(summary: (outcome: WanRepairOutcome, sentAtMs: number) => ControlSummary | null): Promise<WanRepairOutcome> {
    let sentAtMs = 0;
    return this.#write("auto_reconnect_cellular", async (session, write) => {
      sentAtMs = Date.now();
      return this.#manualDisconnect() ?? await session.autoReconnect(write);
    }, outcome => summary(outcome, sentAtMs));
  }

  setMobileData(enabled: boolean, summary: (done: AcceptedSetting<boolean>) => ControlSummary): Promise<AcceptedSetting<boolean>> {
    return this.#write("set_mobile_data", async (session, write) => ({ value: (await session.setMobileData(enabled, write)).mobileDataEnabled, readback: write.check.readback }),
      done => ({ ...summary(done), wanIntent: enabled ? "data_on" : "data_off" }));
  }

  setSecuritySwitches(command: SecurityUpdateCommand, summary: ControlSummary, ctx: AccessRequestContext): Promise<void> {
    return this.#write("set_security_switches", (session, write) => session.setSecuritySwitches(command, write, ctx), summary, undefined, securitySwitchesIn(command));
  }

  setWifi7(input: { mloEnable?: boolean; dbhoEnable?: boolean }, summary: (done: AcceptedSetting<Wifi7Outcome>) => ControlSummary): Promise<AcceptedSetting<Wifi7Outcome>> {
    return this.#write("set_wifi7_mlo", async (session, write) => ({ value: await session.setWifi7(input, write), readback: write.check.readback }), summary);
  }

  setAntennaMode(mode: AntennaModeName, summary: (done: AcceptedSetting<AntennaChoice>) => ControlSummary): Promise<AcceptedSetting<AntennaChoice>> {
    this.#driver.checkAntennaMode?.(mode);
    return this.#write("set_antenna_mode", async (session, write) => ({ value: await session.setAntennaMode(mode, write), readback: write.check.readback }), summary);
  }

  setSecurityRules(change: SecurityChange, ctx: AccessRequestContext, summary: (result: LanResult) => ControlSummary | null): Promise<LanResult> {
    return this.#write(SECURITY_ACTIONS[change.section], (session, write) => session.setSecurityRules(change, ctx, write), summary);
  }

  setDeviceNickname(change: NicknameChange, summary: (result: NicknameUpdate) => ControlSummary | null): Promise<NicknameUpdate> {
    return this.#write("set_device_nickname", (session, write) => session.setDeviceNickname(change, write), summary);
  }

  setDhcpReservation(change: ReservationChange, ctx: AccessRequestContext, summary: (result: LanResult) => ControlSummary | null): Promise<LanResult> {
    return this.#write("set_dhcp_reservation", (session, write) => session.setDhcpReservation(change, ctx, write), summary);
  }

  setFirewallMacFilter(change: FirewallChange, ctx: AccessRequestContext, summary: (result: FirewallResult) => ControlSummary | null): Promise<FirewallResult> {
    return this.#write("set_firewall_mac_filter", (session, write) => session.setFirewallMacFilter(change, ctx, write), summary);
  }

  setWifiAccess(change: WifiAccessChange, ctx: AccessRequestContext, summary: (result: WifiWriteResult) => ControlSummary | null): Promise<WifiWriteResult> {
    return this.#write("set_wifi_access", (session, write) => session.setWifiAccess(change, ctx, write), summary);
  }

  manageTimeRule(change: TimeRuleChange, ctx: AccessRequestContext, summary: (result: TimeRuleResult) => ControlSummary): Promise<TimeRuleResult> {
    return this.#write("manage_time_rule", (session, write) => session.manageTimeRule(change, ctx, write), summary);
  }

  sendSms(prepared: PreparedSmsSubmission, options: SubmitSmsOptions, summary: (outcome: SmsSendOutcome) => ControlSummary): Promise<SmsSendOutcome> {
    this.#driver.checkSms?.(prepared, this.#scheduler.device);
    return this.#write("sms_send", (session, write) => {
      options.beforeSubmit?.();
      return session.sendSms(prepared, options, write);
    }, summary);
  }

  /** Where FengSui keeps the read state itself there is nothing to write, and no session. */
  async markSmsRead(indices: ReadonlyArray<number>, summary: (count: number) => ControlSummary): Promise<number> {
    if (this.#driver.keepsSmsReadState) return 0;
    return await this.#write("sms_mark_read", (session, write) => session.markSmsRead(indices, write), summary);
  }

  deleteSms(indices: ReadonlyArray<number>, summary: (count: number) => ControlSummary): Promise<number> {
    return this.#write("sms_delete", (session, write) => session.deleteSms(indices, write), summary);
  }

  setNetworkMode(mode: NetworkMode, summary: ControlSummary, fiveGMode?: FiveGMode): Promise<ReadBack<NetworkModeOutcome>> {
    // A 5G mode is checked before queueing (a write the gate refuses says so first), and again in the session
    const device = this.#scheduler.device;
    if (fiveGMode !== undefined && this.#driver.writes("networkMode") && !gateRefuses(device.writeAccess("networkMode"))) {
      if (!this.#driver.checkNetworkMode) throw new CpeControlValidationError("This router has no 5G mode apart from its network mode: leave fiveGMode out");
      this.#driver.checkNetworkMode(mode, fiveGMode, device);
    }
    return this.#write("set_network_mode", async (session, write) => ({ ...await session.setNetworkMode(mode, write, fiveGMode), readback: write.check.readback }), summary);
  }

  scanNeighbors(summary: (found: NeighborScanSnapshot) => ControlSummary): Promise<NeighborScanSnapshot> {
    return this.#write("scan_neighbors", (session, write) => session.scanNeighbors(write), summary);
  }

  scanOperators(summary: (found: OperatorChoice[]) => ControlSummary): Promise<OperatorChoice[]> {
    return this.#write("scan_operators", (session, write) => session.scanOperators(write), summary);
  }

  selectOperator(selection: OperatorSelection, summary: ControlSummary): Promise<ReadBack<LinkChangeOutcome<OperatorSelection>>> {
    return this.#write("select_operator", async (session, write) => ({ ...await session.selectOperator(selection, write), readback: write.check.readback }), summary);
  }

  setSimSlot(slot: SimSlotRef, summary: ControlSummary): Promise<LinkChangeOutcome<SimSlotRef>> {
    return this.#write("set_sim_slot", (session, write) => session.setSimSlot(slot, write), summary);
  }

  setApn(choice: ApnChoice, summary: ControlSummary): Promise<LinkChangeOutcome<ApnRestore>> {
    return this.#write("set_apn", (session, write) => session.setApn(choice, write), summary);
  }

  revertLinkChange(change: LinkChange, summary: (outcome: WanRepairOutcome) => ControlSummary | null): Promise<WanRepairOutcome> {
    return this.#write(LINK_REVERTS[change.kind], async (session, write) => {
      const outcome = this.#manualDisconnect() ?? await session.revertLinkChange(change, write);
      const { readback } = write.check;
      return outcome.applied && readback !== "match" ? { ...outcome, readback } : outcome;
    }, summary);
  }

  enterSimPin(pin: string, summary: (outcome: SimPinOutcome) => ControlSummary): Promise<SimPinOutcome> {
    return this.#write("enter_sim_pin", (session, write) => session.enterSimPin(pin, write), summary);
  }

  setSimPinLock(enabled: boolean, pin: string, summary: (outcome: SimPinOutcome) => ControlSummary): Promise<SimPinOutcome> {
    return this.#write("set_sim_pin_lock", (session, write) => session.setSimPinLock(enabled, pin, write), summary);
  }

  setAirplaneMode(enabled: boolean, summary: ControlSummary): Promise<{ airplaneMode: boolean }> {
    return this.#write("set_airplane_mode", (session, write) => session.setAirplaneMode(enabled, write), { ...summary, wanIntent: enabled ? "flight_on" : "flight_off" });
  }

  setRoaming(enabled: boolean, summary: (done: RoamingOutcome) => ControlSummary): Promise<RoamingOutcome> {
    return this.#write("set_roaming", async (session, write) => ({ observed: (await session.setRoaming(enabled, write)).dataRoaming, readback: write.check.readback }), summary);
  }

  setDataLimit(limit: DataLimitSetting, summary: ControlSummary): Promise<DataLimitSetting> {
    return this.#write("set_data_limit", (session, write) => session.setDataLimit(limit, write), summary);
  }

  resetTraffic(summary: ControlSummary): Promise<void> {
    return this.#write("reset_traffic", (session, write) => session.resetTraffic(write), summary);
  }

  sendUssd(request: UssdRequest, summary: ControlSummary): Promise<UssdAnswer> {
    return this.#write("send_ussd", (session, write) => session.sendUssd(request, write), summary);
  }
}
