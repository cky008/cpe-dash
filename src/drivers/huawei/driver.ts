import type { NicknameChange, NicknameUpdate } from "../../device-nickname.ts";
import type { RatName } from "../../rf-bounds.ts";
import { nicknameRows } from "../../protocols/hilink/host-identity.ts";
import { offerNicknames, renameHost } from "./device-nickname.ts";
import { applySecurityRules, checkSecurityActivation, versionedLan } from "./security-rules.ts";
import { type SecurityChange } from "../../network-rules.ts";
import { isLanSection, type LanSection, type LanSettings, type LanResult, type ReservationChange } from "../../lan-settings.ts";
import type { AccessControlSnapshot, AccessRequestContext, FirewallResult, TimeRuleResult } from "../../access-control.ts";
import type { FirewallChange, TimeRuleChange, WifiAccessChange, WifiWriteResult } from "../../access-plan.ts";
import { type ApnRestore, type CellularSettingsSnapshot, type DataLimitSetting, FIVE_G_OPTION, type FiveGMode, type LinkChange, type NetworkMode, type OperatorChoice, type OperatorSelection, type SimPinOutcome, type SimSlotRef, type UssdAnswer, type UssdRequest } from "../../cellular.ts";
import { type GenericBandTargets, assertOneCell, validateGenericBandLock } from "../../control-input.ts";
import {
  type AntennaModeName,
  type BandLockCommand,
  type CellLockCommand,
  CpeControlValidationError,
  type GlobalTelemetrySnapshot,
  type NeighborScanSnapshot,
  confirmLteMaskRelease,
  lteMaskReplaced,
  onlyCellTargets,
  releaseComplete,
  remainingBandTargets,
  type GuardedBands,
  remainingCells,
  type GuardedCells,
  type PersistedLockState,
  type RouterSettingsSnapshot,
  type SecurityUpdateCommand,
  type TerminalTopologySnapshot,
} from "../../cpe-domain.ts";
import { type DeviceAccess, type WriteCheck, gateRefuses, mergeWriteChecks, newWriteCheck, settleCheck } from "../../device-access.ts";
import { type WriteFeature, CELLULAR_WRITE_FEATURES } from "../../features.ts";
import { type DeviceProbeResult, type ProbeOrigin, probeDevice } from "../../device-profile.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import {
  genericBandLock,
  genericCellularRead,
  genericMobileData,
  genericNetworkMode,
  genericReboot,
  genericReconnect,
  genericRoaming,
  genericScanOperators,
  genericSelectOperator,
  genericTrafficReset,
  genericUssd,
  readLteMask,
  bandsOfMask,
  readWanRepairBlockerTolerant,
} from "../../protocols/hilink/generic-writes.ts";
import { getXmlTag } from "../../protocols/hilink/xml.ts";
import { ALL_BANDS_64, hexToBands, hexToMask, maskOfBands } from "../../band-mask.ts";
import type {
  BandLockOutcome,
  LinkChangeOutcome,
  NetworkModeOutcome,
  LockContext,
  UnlockContext,
  LockOutcome,
  LoginFreeProbe,
  RollbackRequest,
  SavedBandSetting,
  SmsListRequest,
  SmsListing,
  SmsSendOutcome,
  SmsUnreadPeek,
  WanRepairOutcome,
  Wifi7Outcome,
  WriteContext,
} from "../../router-contract.ts";
import type { RouterDriver, RouterSession, RouterSessionContext, SessionlessRead, TestedIdentity } from "../../router-session.ts";
import type { PreparedSmsSubmission, SubmitSmsOptions } from "../../sms/submission.ts";
import { PartialRollbackConflict, RouterIdentityUnavailableError } from "../../control-error.ts";
import { CpeApiError } from "../../session-errors.ts";
import { validateGenericSmsContent } from "../../sms/text-mode.ts";
import type { SmsWireMessage } from "../../sms/types.ts";
import { h165NetworkMode, h165ReadLimit, h165ReadMode, h165Reconnect } from "./h165.ts";
import { checkedRollback, RollbackExpired, verifyRollbackReadback } from "../readback.ts";
import { bindFormMemory, bindWriteGate, markRollback } from "../write-forms.ts";
import { genericLockState } from "../lock-state.ts";
import { applyReservation, fetchLanSettings } from "./lan-settings.ts";
import { checkFirewallActivation, applyFirewallChange, applyTimeRuleChange, applyWifiAccessChange, fetchAccessControl } from "./access-control.ts";
import { antennaCodes } from "./antenna-codes.ts";
import { unverifiedModeSettings, unverifiedNetworkMode } from "./mode-forms.ts";
import type { LockBandCheck, NetModeKeep } from "./band-lock.ts";
import {
  applyBandLock,
  applyCellLock,
  fetchGlobalTelemetry,
  fetchRouterSettings,
  fetchTerminalTopology,
  mergeBandLockState,
  mergeCellLockState,
  netModeKeepOf,
  prepareBandLockPayloads,
  prepareCellLockPayload,
  readRouterIdentity,
  readWanRepairBlocker,
  rebootCpe,
  scanNeighborCells,
  triggerCellularReconnect,
  unlockAllRfLocks,
  updateAntennaMode,
  updateMobileDataSwitch,
  updateSecuritySettings,
  updateWifi7Mlo,
} from "./requests.ts";
import {
  checkedAntennaMode,
  checkedCellLock,
  checkedLockFreqBands,
  checkedLockFreqCell,
  checkedLockFreqUnlock,
  checkedNrBandLock,
  confirmedFrequencyTargets,
  ignoredFrequency,
  matchesPeerCell,
  ignoredRadio,
  pendingReleases,
  frequencyAfter,
  remainingFrequency,
  releasedRadios,
  checkedSecuritySwitches,
  hilinkLockBands,
  LOCK_FREQ_WRITE,
  confirmedAllBands,
  listAllBands,
  lockFreqForms,
  type ListReview,
  type LockFreqGuard,
  compareLockFreq,
  lockFreqOrNull,
  lockFreqBefore,
  lockFreqTargetOf,
  lteOnLockFreq,
  reviewListActivation,
  savedLockFreqBands,
  savedNrMask,
  lockFreqStateAfter,
} from "./shared-writes.ts";
import { checkSmsNotifications, deleteSmsByIndex, fetchAllMessages, fetchPhoneThread, fetchRecentMessages, genericDeleteSms, genericMarkSmsRead, genericSendSms, markSmsRead, submitSms } from "./sms.ts";

/**
 * Huawei HiLink as a brand driver: the H168-383's verified request sequences, the shared writes the
 * gate has open as experimental ones, on the H168-383 as on another HiLink model, and the tolerant
 * reads of a model nobody verified (`write.generic`, appendix A.11
 * and A.12 of the protocol notes). The session is `EphemeralCpeSession`
 * (`src/protocols/hilink/client.ts`). The requests themselves are beside this file: the H168-383's
 * verified sequences in `requests.ts`, `access-control.ts` and `sms.ts` (its lock payloads in
 * `band-lock.ts`); the generic ones are the protocol's, `src/protocols/hilink/generic-writes.ts`.
 *
 * The cellular settings came after the H168-383 was verified: every model gets the ones whose requests
 * the notes give (network mode, operator, data roaming, traffic counters, USSD), verified where they
 * were checked in person and filed in `VERIFIED_FEATURES`, experimental elsewhere. All send the same
 * requests (`generic-writes.ts`), which go by what the router reports (a 5G router's two-field network mode). None of the H168-383's own requests changed;
 * its band lock writes the mode the latest poll saw along, byte for byte the verified request in the
 * default one (`NetModeKeep`).
 */
export class HilinkRouterSession implements RouterSession {
  readonly family = "huawei" as const;
  readonly #session: EphemeralCpeSession;
  readonly #ctx: RouterSessionContext;

  constructor(session: EphemeralCpeSession, ctx: RouterSessionContext) {
    this.#session = session;
    this.#ctx = ctx;
  }

  guardWrite<T>(write: WriteContext, verify: () => void, work: () => Promise<T>): Promise<T> {
    // The forms of a write look up what this model took before, and ask its gate again, by its check
    bindFormMemory(write.check, write.forms);
    bindWriteGate(write.check, write.recheck);
    return this.#session.withFirstPostCheck(verify, work);
  }

  get #usesH165Controls(): boolean {
    return this.#ctx.device.confirmed && this.#ctx.device.current?.model === "H165-383";
  }

  /** The HiLink session itself (its GETs serve an agent's read-only endpoint discovery). */
  get hilink(): EphemeralCpeSession {
    return this.#session;
  }

  get discovery(): EphemeralCpeSession {
    return this.#session;
  }

  #readIdentity() {
    return readRouterIdentity(this.#session, (imei) => this.#ctx.noteRouterModel(null, null, imei ?? undefined, true));
  }

  async readModel() {
    const { reported, imei } = await this.#readIdentity();
    if (!reported) this.#ctx.noteRouterModel(null, null, imei ?? "", true);
    return reported ? { ...reported, variant: null, ...(imei && { identifier: imei }) } : null;
  }

  identify(origin: ProbeOrigin): Promise<DeviceProbeResult> {
    return probeDevice(this.#session, { nowIso: new Date().toISOString(), origin, nicknameRows });
  }

  async testIdentity(): Promise<{ identified: TestedIdentity; probe: DeviceProbeResult }> {
    const xml = await this.#session.get("/api/device/information");
    const identified: TestedIdentity = {
      model: getXmlTag(xml, "DeviceName") ?? null,
      firmware: getXmlTag(xml, "SoftwareVersion") ?? null,
      loginScheme: this.#session.loginScheme ?? "unknown",
      tokenFlow: this.#session.tokenFlow ?? "unknown",
      ecc: this.#session.eccVerified,
    };
    return { identified, probe: await this.identify("connection-test") };
  }

  readTelemetry(opts: { smsCounters: boolean }): Promise<GlobalTelemetrySnapshot> {
    return fetchGlobalTelemetry(this.#session, {
      includeSmsCounters: opts.smsCounters,
      tolerant: this.#ctx.device.unverifiedModel,
      // A poll that fails on a router replaced by another model still tells it apart
      onFailedPollModel: (model, softwareVersion, identifier) => this.#ctx.noteRouterModel(model, softwareVersion, identifier, true),
    });
  }

  /** `GET /api/device/nbrcellinfo`. */
  readNeighbors(): Promise<NeighborScanSnapshot> {
    return scanNeighborCells(this.#session);
  }

  /** `HostInfo` + `topology`. */
  async readTopology(): Promise<TerminalTopologySnapshot> {
    const topology = await fetchTerminalTopology(this.#session, {
      tolerant: this.#ctx.device.unverifiedModel,
      onHostInfo: (hosts, body) => {
        // Identified while this list was empty: a record to name settles what was left open
        if (this.#ctx.device.writeAccess("deviceNickname") === "unknown" && nicknameRows(body) === "some") this.#ctx.noteNicknameRow?.();
        if (!gateRefuses(this.#ctx.device.writeAccess("deviceNickname"))) offerNicknames(this.#session, this.#ruleScope, hosts, body);
      },
    });
    return { ...topology, routerRevision: this.#accessRevision };
  }

  async readSettings(): Promise<RouterSettingsSnapshot> {
    const settings = await fetchRouterSettings(this.#session, antennaCodes(this.#ctx.device.current?.model));
    return { ...settings, routerRevision: this.#accessRevision };
  }

  /** A draft belongs to this observation of the router. Only the authenticated revision
   * leaves the driver, never this context or any router identifier. */
  get #ruleScope(): string {
    return JSON.stringify([this.#ctx.device.observation, this.#ctx.device.current?.model, this.#ctx.observedModem?.() ?? this.#ctx.latestTelemetry()?.device.imei, this.#ctx.accessObservation?.()]);
  }

  readLanSettings(section: LanSection): Promise<LanSettings | null> {
    if (!huaweiDriver.reads(section, this.#ctx.device)) return Promise.resolve(null);
    return fetchLanSettings(this.#session, section, this.#ruleScope);
  }

  async setSecurityRules(change: SecurityChange, ctx: AccessRequestContext, write: WriteContext): Promise<LanResult> {
    const wan = await this.#checkAccessRouter(ctx, write);
    return applySecurityRules(this.#session, write.check, change, ctx, this.#ruleScope, wan);
  }

  async setDeviceNickname(change: NicknameChange, write: WriteContext): Promise<NicknameUpdate> {
    await this.#checkAccessRouter({ requesterIp: null }, write);
    return renameHost(this.#session, this.#ruleScope, change, write.check);
  }

  async setDhcpReservation(change: ReservationChange, ctx: AccessRequestContext, write: WriteContext): Promise<LanResult> {
    await this.#checkAccessRouter(ctx, write);
    return applyReservation(this.#session, write.check, change, ctx, this.#ruleScope);
  }

  // Only the router identity is bound here. Edits to one list leave the other confirmation valid.
  get #accessRevision(): string {
    return versionedLan(this.#session, this.#ruleScope, { section: "accessControl" }).revision;
  }

  /** Report incomplete observations as well. A rejected action must
   * not leave the previous router authorized for local name cleanup. */
  #observeIdentity({ reported, imei }: Awaited<ReturnType<typeof readRouterIdentity>>): void {
    this.#ctx.noteRouterModel(reported?.model ?? null, reported?.softwareVersion ?? null, imei ?? undefined, !reported);
  }

  async #checkAccessRouter(ctx: AccessRequestContext, write: WriteContext): Promise<string | undefined> {
    // A generic write checks the identity again in its own session. An
    // unversioned request can proceed once the same identifier returns.
    // Previously confirmed drafts stay invalid across the gap.
    if (this.#ctx.accessObservation?.() === null && (!write.generic || ctx.expectedRouter !== undefined)) {
      throw new RouterIdentityUnavailableError();
    }
    if (ctx.expectedRouter !== undefined && ctx.expectedRouter !== this.#accessRevision) {
      throw new CpeControlValidationError("The router changed. Refresh the settings before editing.");
    }
    if (!write.generic) return;
    // The address and even the entire table can match on another router.
    // Check this session before using an experimental write or a saved draft.
    const expected = this.#ctx.device.current?.model;
    const modem = this.#ctx.observedModem?.() ?? this.#ctx.latestTelemetry()?.device.imei;
    const identity = await this.#readIdentity();
    this.#observeIdentity(identity);
    const { reported, imei, wan } = identity;
    if (!reported || (modem && !imei) || this.#ctx.accessObservation?.() === null) throw new RouterIdentityUnavailableError();
    if (reported.model !== expected || (imei && imei !== modem)) {
      throw new CpeControlValidationError("The router changed. Refresh the settings before editing.");
    }
    return wan;
  }

  async readAccessControl(): Promise<AccessControlSnapshot> {
    const device = this.#ctx.device;
    const access = device.writeAccess("firewallMacFilter");
    // Disabling writes does not remove a filter already enforced by the router.
    // Read it for badges and schedule conflicts only on models that support it.
    const snapshot = await fetchAccessControl(this.#session, device.confirmed && (access === "allowed" || access === "experimental" || access === "disabled"));
    return { ...snapshot, routerRevision: this.#accessRevision };
  }

  /**
   * Plain `sms-list`, or the encrypted per-contact listing where the router refuses it; a model
   * nobody verified that has neither reads as having no SMS.
   */
  async listSms(request: SmsListRequest): Promise<SmsListing> {
    const fetched = request.mode === "full" ? await fetchAllMessages(this.#session) : await fetchRecentMessages(this.#session, { count: request.recentCount, expandThread: request.expandThread });
    return { ...fetched, complete: request.mode === "full", readState: "router", abilities: { send: true, delete: "message", markRead: "router" } };
  }

  /** Read on a model nobody verified only (`huaweiDriver.reads("cellular")`): the H168-383 is asked nothing. */
  async readCellular(): Promise<CellularSettingsSnapshot> {
    const read = await genericCellularRead(this.#session, this.#usesH165Controls ? h165ReadMode : this.#ctx.device.unverifiedModel ? unverifiedModeSettings : undefined);
    if (this.#usesH165Controls) read.dataLimit = await h165ReadLimit(this.#session);
    const nowMs = Date.now();
    return { capturedAtIso: new Date(nowMs).toISOString(), capturedAtMs: nowMs, ...read };
  }

  async sendSms(prepared: PreparedSmsSubmission, options: SubmitSmsOptions, write: WriteContext): Promise<SmsSendOutcome> {
    const back = new Map<string, SmsWireMessage[]>();
    // A model nobody verified: plaintext send-sms and send-status; the encrypted thread read-back is the H168-383's
    if (write.generic) return { result: await genericSendSms(this.#session, write.check, prepared, options), readBack: back, routerKeepsSent: true };
    const result = await submitSms(this.#session, prepared, options);
    if (result.ok) {
      for (const phone of prepared.phones) back.set(phone, await fetchPhoneThread(this.#session, phone, 10).catch(() => []));
    }
    return { result, readBack: back, routerKeepsSent: true };
  }

  markSmsRead(indices: ReadonlyArray<number>, write: WriteContext): Promise<number> {
    return write.generic ? genericMarkSmsRead(this.#session, write.check, indices) : markSmsRead(this.#session, indices);
  }

  deleteSms(indices: ReadonlyArray<number>, write: WriteContext): Promise<number> {
    return write.generic ? genericDeleteSms(this.#session, write.check, indices) : deleteSmsByIndex(this.#session, indices);
  }

  async lockBands(command: BandLockCommand, ctx: LockContext, write: WriteContext): Promise<BandLockOutcome> {
    // Read inside the queued session: a lock queued before this one may have just changed it
    const previous = ctx.previousLock();
    const telemetry = ctx.cachedTelemetry();
    const routerLteBands = telemetry?.bandConfig.lteBandHex ? telemetry.bandConfig.activeLteBands : null;
    const keep = netModeKeepOf(telemetry?.bandConfig);
    // A model nobody verified: LTE through net-mode as the notes give it, 5G through the H168-383's lock-freq where the router has it
    const targets = write.generic ? validateGenericBandLock(command, write.lteBands, this.#lockRats.includes("NR")) : null;
    // 4G only: a 5G band lock would do nothing (the router's own page leaves the 5G part out then)
    if (keep.networkMode === "03" && Array.isArray(targets ? targets.nr : command.nrBands)) {
      throw new CpeControlValidationError("The router is set to a 4G-only network mode: a 5G band lock would do nothing. Switch the network mode back first; nothing was written");
    }
    if (targets && this.#lteLockFreq) return await this.#lockFreqOnlyBandLock(targets, previous, write, ctx);
    // The mode now for a 5G band lock, not the latest poll's: before the first poll there is none
    if (targets && Array.isArray(targets.nr) && (await this.#networkModeNow()) === "03") {
      throw new CpeControlValidationError("The router is set to a 4G-only network mode: a 5G band lock would do nothing. Switch the network mode back first; nothing was written");
    }
    if (targets) return await this.#genericBandLock(targets, previous, telemetry?.bandConfig.lteBandHex ?? null, routerLteBands, write, ctx);
    return { state: mergeBandLockState(previous, command, await applyBandLock(this.#session, command, keep), routerLteBands), experimental: false, saved: null };
  }

  /** The model whose own page locks 4G bands on `lock-freq` and names `all_bands` in decimal (`lteOnLockFreq`). */
  get #lteOnLockFreq(): boolean {
    return lteOnLockFreq(this.#ctx.device.current?.model);
  }

  /**
   * The band checks of a lock on another model, and the written forms of `all_bands` its lock goes
   * through (`lockFreqForms`): the one a report confirmed on this model alone, else the form that took
   * on this model before first, else the one on record for it. The form that takes is remembered for
   * the model. In a rollback the lock from before is the one that cut the connection, so it is never
   * written back (`keepAsLeft`).
   */
  #hilinkBands(write: WriteContext): LockBandCheck {
    const model = this.#ctx.device.current?.model;
    const forms = lockFreqForms(listAllBands(model), write.forms?.known(LOCK_FREQ_WRITE) ?? null, confirmedAllBands(model));
    return hilinkLockBands(write.lteBands, forms[0] === "decimal" ? "decimal" : undefined, {
      forms,
      onForm: (form) => write.forms?.took(LOCK_FREQ_WRITE, form),
      ...(write.recheck ? { recheck: write.recheck } : {}),
      ...(this.#rollingBack ? { keepAsLeft: true as const } : {}),
    });
  }

  /** 4G bands on `lock-freq`: a model whose own page writes them there, whose lock-freq reported a 4G side. */
  get #lteLockFreq(): boolean {
    return this.#lteOnLockFreq && this.#lockRats.includes("LTE");
  }

  /** The side of `lock-freq` the router's own page leaves out in this network mode (none in the others). */
  #lockFreqOmit(networkMode: string | undefined): { omit?: "lte" | "nr" } {
    return networkMode === "03" ? { omit: "nr" } : networkMode === "08" ? { omit: "lte" } : {};
  }

  /** The network mode, read in this session (the latest poll's where the read fails; unknown before any). */
  async #networkModeNow(): Promise<string | undefined> {
    const read = await this.#session.get("/api/net/net-mode").then((xml) => getXmlTag(xml, "NetworkMode")?.trim(), () => undefined);
    return read || this.#ctx.latestTelemetry()?.bandConfig.networkMode;
  }

  /**
   * An experimental band lock on a model whose own page locks 4G bands on `lock-freq` (`lteOnLockFreq`;
   * its net-mode answers -1 to a band): both sides in one request (`checkedLockFreqBands`), read back, and
   * the band setting from before for the 3-minute rollback (`savedLockFreqBands`).
   */
  async #lockFreqOnlyBandLock(targets: GenericBandTargets, previous: PersistedLockState, write: WriteContext, ctx: LockContext): Promise<BandLockOutcome> {
    let guarded = ctx.guardedCells?.(previous.updatedAtIso);
    // The mode now, not the latest poll's: before the first poll there is none
    const networkMode = await this.#networkModeNow();
    if (networkMode === "03" && Array.isArray(targets.nr)) {
      throw new CpeControlValidationError("The router is set to a 4G-only network mode: a 5G band lock would do nothing. Switch the network mode back first; nothing was written");
    }
    if (networkMode === "08" && Array.isArray(targets.lte)) {
      throw new CpeControlValidationError("The router is set to a 5G-only network mode: a 4G band lock would do nothing. Switch the network mode back first; nothing was written");
    }
    let changed = false;
    const before = await checkedLockFreqBands(this.#session, write.check, targets, this.#hilinkBands(write), {
      ...this.#lockFreqOmit(networkMode),
      guard: current => {
        const confirmed = confirmedReleases(previous, guarded, current, ctx.observedRelease);
        if (confirmed) {
          previous = confirmed.left;
          guarded = confirmed.cells;
          ctx.observedRelease?.(previous, guarded);
        }
        changed = checkEarlierLock(current, previous, guarded, true, state => recordFrequencyEdit(state, previous, true, ctx.observedRelease));
      },
    });
    if (!changed && ignoredFrequency(write.check)) return { state: previous, unchanged: true, experimental: true, saved: null };
    const applied = confirmedFrequencyTargets(write.check, targets);
    const saved = savedLockFreqBands(before, applied);
    const state = lockFreqStateAfter(before, applied);
    // When both cells are still possible, keep the one under observation
    // as the primary target instead of accidentally settling the watch.
    if (!changed && previous.cellLock && (previous.cellLock.rat === "LTE" ? applied.lte : applied.nr) === undefined) {
      state.cellLock = previous.cellLock;
    }
    return {
      state: { ...state, ...pendingReleases(write.check, targets), lteBandPath: "lock-freq" },
      ...(state.cellLock && (previous.mode === "unlocked" || changed) ? { retainedCell: state.cellLock } : {}),
      experimental: true, saved, ...trackedBands(changed ? undefined : ctx.guardedBands?.(previous.updatedAtIso), applied, saved, state),
      clearedCells: this.#lockRats.filter(rat => (rat === "LTE" ? applied.lte : applied.nr) !== undefined),
      ...(changed ? { previousChanged: true } : {}),
    };
  }

  /** A cell rollback keeps any band locks. Only a single identified radio
   * can be unlocked on a failed preparatory read. Never expand or repeat a POST. */
  async #releaseFrequency(write: WriteContext, part: WriteCheck, lockFreq: boolean, lte: boolean, rats: readonly RatName[], guard?: LockFreqGuard, keep?: RatName): Promise<PersistedLockState> {
    const off = lte ? ("all" as const) : ("cells" as const);
    const targets = {
      ...(keep !== "LTE" && rats.includes("LTE") ? { lte: off } : {}),
      ...(keep !== "NR" && lockFreq && rats.includes("NR") ? { nr: off } : {}),
    };
    try {
      const before = await checkedLockFreqBands(this.#session, part, targets, this.#hilinkBands(write), { guard });
      return lockFreqStateAfter(before, confirmedFrequencyTargets(part, targets));
    } catch (err) {
      if (keep || lte || part.endpoints.length || rats.length !== 1 || !(err instanceof CpeApiError)) throw err;
      await checkedLockFreqUnlock(this.#session, part, rats, state => {
        guard?.(state);
        if (state && [state.lte, state.nr].some(side => side && (side.mode === 3 || side.mode === null))) throw err;
      });
      return genericLockState("all");
    }
  }

  /** Write a saved band setting back on a model whose 4G bands are on `lock-freq` too: one write of both sides. */
  async #lockFreqOnlyRestore(restore: SavedBandSetting, write: WriteContext, guard: LockFreqGuard): Promise<PersistedLockState> {
    const lte = restore.lteMask === null ? undefined : lockFreqTargetOf(restore.lteMask);
    const nr = restore.nrMask === undefined ? undefined : lockFreqTargetOf(restore.nrMask);
    const part = newWriteCheck();
    const targets = { ...(lte === undefined ? {} : { lte }), ...(nr === undefined ? {} : { nr }) };
    try {
      const before = await checkedLockFreqBands(this.#session, part, targets, this.#hilinkBands(write), { guard });
      return lockFreqStateAfter(before, confirmedFrequencyTargets(part, targets));
    } finally {
      mergeWriteChecks(write.check, [part]);
    }
  }

  /** The sides of `net/lock-freq` a model nobody verified reported (none on the verified model, which is written its own way). */
  get #lockRats(): ReadonlyArray<"LTE" | "NR"> {
    return this.#ctx.device.experimentalLockRats ?? [];
  }

  /**
   * An experimental band lock: the LTE bands (net-mode) and the 5G bands (lock-freq), each read back,
   * and the band setting from before for the 3-minute rollback: the LTE mask (read by the write, or read
   * in this session when only 5G bands change, the latest poll's only if that read fails) and, where 5G
   * bands change, the 5G setting (every band when no band lock writes it back, after a 5G channel or cell
   * lock; a 4G one is taken off by the 5G request itself). A lock of both is read before either is written (a router
   * whose lock-freq cannot be read writes nothing), and when the router refuses the 5G part after the
   * LTE bands were written, the LTE mask from before is written back at once: a failed lock leaves the
   * router as it was, not half locked with no rollback watching it.
   */
  /** A pending LTE mask release must be observed before any new command.
   * Consulting lock-freq cannot settle a separate net-mode operation. */
  async #observedMask(previous: PersistedLockState, write: WriteContext, cells: GuardedCells | undefined,
    observe: LockContext["observedRelease"], recovery = false): Promise<PersistedLockState> {
    if (!previous.pendingLteMaskRelease) return previous;
    const mask = await readLteMask(this.#session);
    const held = mask === null ? null : hexToBands(mask);
    if (!held?.length) throw new CpeControlValidationError("Cannot confirm the earlier LTE mask release.");
    const left = confirmLteMaskRelease(previous, held, write.lteBands ?? []);
    const edit = recordMaskEdit(mask!, left, write, cells, observe);
    if (edit && recovery) throw new RollbackExpired("lock_changed");
    return edit ?? left;
  }

  async #genericBandLock(
    targets: GenericBandTargets,
    previous: PersistedLockState,
    polledLteMask: string | null,
    routerLteBands: ReadonlyArray<number> | null,
    write: WriteContext,
    ctx: LockContext
  ): Promise<BandLockOutcome> {
    const parts: WriteCheck[] = [];
    let saved: SavedBandSetting | null = null;
    let lteBands: number[] | "all" = "all";
    // The LTE bands net-mode holds, read in this session, by the bands the router advertises
    let lteHeld: number[] | "all" | null = null;
    let guarded = ctx.guardedCells?.(previous.updatedAtIso);
    const pending = previous.pendingLteRelease || previous.pendingNrRelease ? await lockFreqOrNull(this.#session) : undefined;
    if (previous.pendingLteMaskRelease) {
      previous = await this.#observedMask(previous, write, guarded, ctx.observedRelease);
      ctx.observedRelease?.(previous, guarded ?? {});
    }
    const confirmed = confirmedReleases(previous, guarded, pending, ctx.observedRelease);
    if (confirmed) {
      previous = confirmed.left;
      guarded = confirmed.cells;
      ctx.observedRelease?.(previous, guarded);
    }
    let changed = false;
    let retained = previous;
    // The mask and lock-freq reads can arrive in either order. Compare
    // both to the original watch but accumulate their actual selections.
    let observed = previous, observedCells = guarded;
    const inspectMask = (mask: string) => {
      const current = recordMaskEdit(mask, observed, write, observedCells, ctx.observedRelease, previous);
      if (current) {
        changed = true;
        observed = current;
      }
    };
    const inspectFrequency = (before: NonNullable<Parameters<LockFreqGuard>[0]>) => {
      const current = recordFrequencyEdit(before, observed, false, ctx.observedRelease);
      observed = current.state;
      observedCells = current.cells;
    };
    let retainedPeer: PersistedLockState["cellLock"] = null;
    let remaining: PersistedLockState | null = null;
    let clearedCells: RatName[] | undefined = confirmed?.released;
    let pendingMask = false;
    let ignoredLte = false, ignoredForm = false;
    const effective = { ...targets };
    // A refused or ignored NR form can leave *both* existing cells in
    // place. Derive ownership from the restrictions actually left in force.
    const existingCells = (state: PersistedLockState) => {
      const cell = state.cellLock;
      if (!cell || !(previous.mode === "unlocked" || changed ||
          (effective.nr !== undefined && cell.rat === "LTE" && !guarded?.LTE))) return {};
      return { retainedCell: cell, ...(retainedPeer && cell.rat !== retainedPeer.rat ? { retainedPeer } : {}) };
    };
    try {
      if (targets.lte === undefined) {
        // A later form read can fail. The first reading that resolved a
        // pending release also shows any edits to the other radio.
        if (pending && previous.mode !== "unlocked" && compareLockFreq(pending, previous, false, true, guarded).edited) {
          changed = true;
          inspectFrequency(pending);
        }
        const read = await readLteMask(this.#session).catch(() => null);
        const mask = read ?? polledLteMask;
        saved = mask !== null && hexToMask(mask) !== null ? { lteMask: mask } : null;
        lteHeld = read === null ? null : bandsOfMask(read, write.lteBands ?? []);
        if (read) inspectMask(read);
      } else if (targets.nr !== undefined || previous.cellLock || previous.nrBands.length > 0 ||
          (this.#lockRats.length > 0 && previous.mode === "unlocked" && targets.lte !== "all")) {
        // Capture existing restrictions even on a first LTE-only write.
        // Otherwise an unchanged NR lock looks like an intervening edit.
        // net-mode leaves lock-freq intact. Only inherit the earlier watch
        // if the restrictions we would undo still match the router.
        const inspect = (state: Parameters<LockFreqGuard>[0]) => {
          if (state && previous.mode !== "unlocked") {
            const result = compareLockFreq(state, previous, false, true, guarded);
            if (result.edited) {
              changed = true;
              inspectFrequency(state);
            }
            if (result.incomplete) throw new CpeControlValidationError(result.incomplete);
          }
        };
        const before = pending ?? (targets.nr !== undefined ? await lockFreqBefore(this.#session, "NR", inspect) : await lockFreqOrNull(this.#session));
        if (pending || targets.nr === undefined) inspect(before);
        const needed = (rat: RatName) => this.#lockRats.includes(rat) || previous.cellLock?.rat === rat || guarded?.[rat] ||
          guarded?.retained?.rat === rat || guarded?.retainedPeer?.rat === rat;
        const needLte = needed("LTE");
        const needNr = previous.nrBands.length > 0 || needed("NR");
        const unreadable = (side: NonNullable<typeof before>["lte"] | undefined) => side?.mode == null ||
          (side.mode === 3 && (!side.entries.length || side.entries.some(e => e.band == null)));
        if (targets.nr === undefined && targets.lte !== "all" &&
            ((needLte && unreadable(before?.lte)) || (needNr && unreadable(before?.nr)))) {
          throw new CpeControlValidationError("Cannot check the earlier lock-freq setting before adding an LTE lock. Nothing was written.");
        }
        if (before && (previous.mode === "unlocked" || changed)) {
          retained = lockFreqStateAfter(before, {});
          if (retained.cellLock?.rat === "LTE") {
            retainedPeer = lockFreqStateAfter(before, { lte: "all" }).cellLock;
          }
        }
      }
      // The LTE mask the LTE write replaced, while the 5G part is still to come
      let lteBefore: string | null = null;
      if (targets.lte !== undefined) {
        const part = newWriteCheck();
        parts.push(part);
        const requireMask = targets.nr !== undefined || (targets.lte !== "all" && retained.mode !== "unlocked" &&
          (retained.cellLock !== null || retained.nrBands.length > 0 || retained.lteBands !== "all"));
        const locked = await genericBandLock(this.#session, part, targets.lte, write.lteBands ?? [], requireMask ? "require-mask" : undefined, inspectMask);
        saved = locked.before === null ? null : { lteMask: locked.before };
        if (locked.remainingMask) {
          inspectMask(locked.remainingMask);
          if (targets.nr === undefined && changed) {
            return { state: observed, previousChanged: true, unchanged: true, experimental: true, saved: null };
          }
        }
        lteBands = targets.lte === "all" && part.readback !== "match" && !locked.remainingMask
          ? locked.before ? bandsOfMask(locked.before, write.lteBands ?? []) : previous.lteBands
          : locked.bands;
        ignoredLte = !!locked.ignored || !!locked.remainingMask;
        pendingMask = targets.lte === "all" && part.readback === "unknown" && lteBands !== "all";
        lteBefore = locked.before;
      }
      if (targets.nr !== undefined) {
        const part = newWriteCheck();
        parts.push(part);
        let before: Awaited<ReturnType<typeof checkedNrBandLock>>;
        try {
          before = await checkedNrBandLock(this.#session, part, targets.nr, this.#hilinkBands(write), current => {
            if (checkEarlierLock(current, previous, guarded, false, inspectFrequency)) changed = true;
          });
        } catch (err) {
          if (lteBefore !== null) {
            const expected = lteBands === "all" ? ALL_BANDS_64 : maskOfBands(lteBands);
            if (expected !== null && hexToMask(lteBefore) !== expected &&
                await this.#putLteBack(lteBefore, expected, write, parts)) {
              const state = mergeBandLockState(retained, { lteBands }, genericLockState(lteBands), routerLteBands);
              const prior = changed ? undefined : ctx.guardedBands?.(previous.updatedAtIso);
              const beforeLte = { lteMask: lteBefore };
              ctx.partlyApplied?.({ state: this.#netModeLock(state), saved: beforeLte, experimental: true,
                ...trackedBands(prior, { lte: lteBands }, beforeLte, state), ...existingCells(state),
                ...(clearedCells ? { clearedCells } : {}), ...(changed ? { previousChanged: true } : {}) });
            }
          }
          throw err;
        }
        // Every NR form also asks to release the LTE cell. A router may
        // honor either half independently. Never adopt the ignored half.
        ignoredForm = ignoredFrequency(part);
        const accepted = confirmedFrequencyTargets(part, { lte: "all", nr: targets.nr });
        remaining = { ...lockFreqStateAfter(before, accepted), ...pendingReleases(part, { lte: "all", nr: targets.nr }) };
        clearedCells = this.#lockRats.filter(rat => (rat === "LTE" ? accepted.lte : accepted.nr) !== undefined);
        retainedPeer = remaining.cellLock?.rat === "LTE" && accepted.nr === undefined
          ? lockFreqStateAfter(before, { lte: "all" }).cellLock : null;
        if (accepted.nr === undefined) delete effective.nr;
        else if (saved !== null) saved = { ...saved, nrMask: savedNrMask(before) };
      }
    } finally {
      // Recorded either way: a write that failed half-way says which requests it sent
      mergeWriteChecks(write.check, parts);
    }
    if (!changed && (ignoredLte || ignoredForm) && (ignoredLte || targets.lte === undefined) && (ignoredForm || targets.nr === undefined)) {
      return { state: previous, unchanged: true, experimental: true, saved: null };
    }
    const applied = genericLockState(lteBands, effective.nr === undefined || effective.nr === "all" ? [] : effective.nr);
    const merged = mergeBandLockState(retained, { lteBands: targets.lte, nrBands: targets.nr }, applied, routerLteBands);
    // An NR-only write leaves net-mode intact, including restrictions set before the first poll.
    const state = lteHeld !== null ? { ...merged, lteBands: lteHeld, mode: lteHeld === "all" && merged.nrBands.length === 0 ? ("unlocked" as const) : ("band_lock" as const) } : merged;
    const left = remaining && remaining.mode !== "unlocked" ? withLteMask(remaining, state.lteBands) : state;
    if (pendingMask) left.pendingLteMaskRelease = true;
    if (ignoredLte) delete effective.lte;
    return { state: this.#netModeLock(left), experimental: true, saved,
      ...trackedBands(changed ? undefined : ctx.guardedBands?.(previous.updatedAtIso), effective, saved, left),
      ...existingCells(left), ...(clearedCells ? { clearedCells } : {}), ...(changed ? { previousChanged: true } : {}) };
  }

  // Older firmware of the same model can have net-mode alone. A later
  // identification (including a failed probe) must not redirect a rollback.
  #netModeLock(state: PersistedLockState): PersistedLockState {
    return this.#lteOnLockFreq ? { ...state, lteBandPath: "net-mode" } : state;
  }

  /**
   * Write the LTE mask from before a band lock back, read back, after the router refused the lock's 5G
   * part. Sent once; a failure here is recorded with the lock and leaves the 5G refusal as the error.
   */
  async #putLteBack(mask: string, expected: bigint, write: WriteContext, parts: WriteCheck[]): Promise<boolean> {
    const part = newWriteCheck();
    parts.push(part);
    await genericBandLock(this.#session, part, { savedMask: mask }, write.lteBands ?? [], current => {
      if (hexToMask(current) !== expected) throw new RollbackExpired("lock_changed");
    }).catch(() => undefined);
    // Keep the 5G error. Watch only an LTE restriction confirmed to remain
    // after our single compensation attempt, never an intervening edit.
    if (part.readback === "match") return false;
    const remaining = await readLteMask(this.#session).catch(() => null);
    return remaining !== null && hexToMask(remaining) === expected;
  }

  /** The H168-383's lock-freq payload; on another model with the bands it may name there, read back, and watched as an experimental lock. */
  async lockCell(command: CellLockCommand, write: WriteContext, previous: PersistedLockState, guarded?: GuardedCells, observedRelease?: LockContext["observedRelease"]): Promise<LockOutcome> {
    assertOneCell(command);
    if (!write.generic) return { state: mergeCellLockState(previous, await applyCellLock(this.#session, command)), experimental: false };
    if (previous.pendingLteMaskRelease) {
      previous = await this.#observedMask(previous, write, guarded, observedRelease);
      observedRelease?.(previous, guarded ?? {});
    }
    let changed = false;
    const other = command.rat === "LTE" ? "NR" : "LTE";
    let replacedPeer = false;
    const keepPeer = () => (changed && !replacedPeer) || previous.mode === "unlocked" ||
      [guarded?.retained, guarded?.retainedPeer].some(cell => cell?.rat === other);
    const existing = (before: Parameters<LockFreqGuard>[0]) => before
      ? lockFreqStateAfter(before, command.rat === "LTE" ? { lte: "all" } : { nr: "all" }).cellLock : null;
    // The old watch may already be obsolete when the router ignores the
    // new request. Record the observed setting without arming either one.
    let secondCell: PersistedLockState["cellLock"] = null;
    const ignored = (mask?: PersistedLockState["lteBands"] | null): LockOutcome | undefined => {
      if (!ignoredFrequency(write.check)) return;
      if (!changed) return { state: previous, experimental: true, unchanged: true };
      const held = remainingFrequency(write.check)!;
      const state = { ...(mask ? withLteMask(held, mask) : held), updatedAtIso: previous.updatedAtIso };
      if (this.#lteLockFreq) state.lteBandPath = "lock-freq";
      else if (this.#lteOnLockFreq) state.lteBandPath = "net-mode";
      observedRelease?.(state, held.cellLock?.rat === "LTE" && secondCell ? { retained: secondCell } : {}, true);
      return { state, experimental: true, unchanged: true, previousChanged: true };
    };
    let clearedCells: RatName[] | undefined;
    const inspect = (before: Parameters<LockFreqGuard>[0]) => {
      const confirmed = confirmedReleases(previous, guarded, before, observedRelease);
      if (confirmed) {
        previous = confirmed.left;
        guarded = confirmed.cells;
        observedRelease?.(previous, guarded);
        clearedCells = confirmed.released;
      }
      changed = checkEarlierLock(before, previous, guarded, this.#lteLockFreq,
        state => recordFrequencyEdit(state, previous, this.#lteLockFreq, observedRelease));
      const prior = guarded?.[other];
      replacedPeer = !!prior && !matchesPeerCell(other === "LTE" ? before?.lte : before?.nr, prior);
      if (before) {
        secondCell = lockFreqStateAfter(before, { lte: "all" }).cellLock;
      }
    };
    if (this.#lteLockFreq) {
      // A band lock on the other side stays: written back as read, and in the state
      const omit = this.#lockFreqOmit(await this.#networkModeNow());
      const { before, band } = await checkedLockFreqCell(this.#session, write.check, command, this.#hilinkBands(write), { ...omit, guard: inspect });
      const state = lockFreqStateAfter(before, {}, { rat: command.rat, band, arfcn: command.arfcn, pci: command.pci ?? null });
      const unchanged = ignored();
      if (unchanged) return unchanged;
      const peer = keepPeer() ? existing(before) : null;
      return { state: { ...state, lteBandPath: "lock-freq" }, experimental: true, ...(clearedCells ? { clearedCells } : {}),
        ...(peer ? { retainedCell: peer } : {}), ...(changed ? { previousChanged: true } : {}) };
    }
    // A previous band lock can still be under observation. A mixed rollback
    // also clears net-mode, whose LTE mask is independent of the cell's band.
    let peer: PersistedLockState["cellLock"] = null;
    const locked = await checkedCellLock(this.#session, write.check, command, this.#hilinkBands(write), before => {
      inspect(before);
      peer = existing(before);
    });
    const read = await readLteMask(this.#session).catch(() => null);
    if (read !== null && previous.mode !== "unlocked" && lteMaskReplaced(previous, hexToBands(read) ?? [], write.lteBands ?? [])) changed = true;
    // A cell command leaves net-mode intact. Its missing reply must not
    // remove the earlier LTE guard or turn the cell's band into an LTE mask.
    const known = previous.explicitLteMask || previous.mode === "band_lock";
    const reported = read === null ? null : bandsOfMask(read, write.lteBands ?? []);
    const mask = reported === "all" || reported?.length ? reported : known ? previous.lteBands : null;
    const unchanged = ignored(mask);
    if (unchanged) return unchanged;
    const state = {
      ...(mask ? withLteMask(locked, mask) : locked),
      ...(command.rat === "NR" ? pendingReleases(write.check, { lte: "all" }) : {}),
    };
    const widened = command.rat === "NR" && ignoredRadio(write.check, "NR");
    const released = command.rat === "NR" && releasedRadios(write.check).includes("LTE");
    if (released) clearedCells = [...new Set<RatName>([...(clearedCells ?? []), "LTE"])];
    return { state: this.#netModeLock(state), experimental: true, ...(clearedCells ? { clearedCells } : {}),
      ...(widened ? { widensOnly: true } : {}),
      ...(!released && keepPeer() && peer ? { retainedCell: peer } : {}),
      ...(changed ? { previousChanged: true } : {}) };
  }

  async unlockAll(write: WriteContext, ctx?: UnlockContext): Promise<PersistedLockState> {
    if (!write.generic) return await unlockAllRfLocks(this.#session, this.#modeKeep());
    if (ctx) {
      // A new manual unlock cannot invalidate a release that already took
      // effect. Take the evidence before either independent POST can fail.
      let { previous, guarded } = ctx;
      if (previous.pendingLteMaskRelease) {
        const mask = await readLteMask(this.#session).catch(() => null);
        if (mask) {
          previous = confirmLteMaskRelease(previous, hexToBands(mask) ?? [], write.lteBands ?? []);
          previous = recordMaskEdit(mask, previous, write, guarded, ctx.observedRelease) ?? previous;
        }
      }
      if (previous.pendingLteRelease || previous.pendingNrRelease) {
        const pending = await lockFreqOrNull(this.#session);
        const confirmed = confirmedReleases(previous, guarded, pending, undefined, true);
        if (confirmed) {
          previous = confirmed.left;
          guarded = confirmed.cells;
          const direct = previous.lteBandPath === "lock-freq";
          if (pending && compareLockFreq(pending, previous, direct, true, guarded).edited) {
            const observed = recordFrequencyEdit(pending, previous, direct, ctx.observedRelease);
            previous = observed.state;
            guarded = observed.cells;
          }
        }
      }
      if (previous !== ctx.previous) {
        ctx.observedRelease?.(previous, guarded ?? {});
        ctx = { ...ctx, previous, guarded };
      }
    }
    const previous = ctx?.previous;
    const left = await this.#genericUnlock(write, this.#lockRats.length > 0, true, null, undefined, this.#lockRats, ctx);
    if (write.check.readback !== "match" && previous && previous.mode !== "unlocked") {
      // Continue the existing recovery window, including across restart.
      return left.mode === "unlocked" ? left : { ...left, updatedAtIso: previous.updatedAtIso };
    }
    return left;
  }

  #guardMask(request: RollbackRequest | null, write: WriteContext): ((mask: string) => void) | undefined {
    if (!request) return undefined;
    return mask => {
      const current = hexToBands(mask) ?? [];
      if (request.guardedCells?.frequencyChecked && !current.length) throw new CpeControlValidationError("Cannot confirm the remaining LTE mask.");
      const lock = request.currentLock();
      if (lock.mode === "cell_lock" && !lock.explicitLteMask && request.kind === "band") {
        throw new CpeControlValidationError("Cannot confirm the LTE mask before restoring a mixed lock.");
      }
      if (lteMaskReplaced(lock, current, write.lteBands ?? [])) throw new RollbackExpired("lock_changed");
    };
  }

  /**
   * Take the generic locks off: those on lock-freq (`lockFreq`) and the LTE bands (`lte`), each read
   * back. LTE bands left alone stay in the lock state as the router reports them after the unlock.
   */
  async #genericUnlock(write: WriteContext, lockFreq: boolean, lte: boolean, rollback: RollbackRequest | null = null, guard?: LockFreqGuard, rats = this.#lockRats, ctx?: UnlockContext): Promise<PersistedLockState> {
    // A separate mask may have left two settled cells. Only a scoped
    // mask restore can proceed in that case, never a global release.
    if (rollback?.guardedCells?.retainedPeer) throw new RollbackExpired("lock_changed");
    const retained = rollback?.guardedCells?.retained;
    let previous = rollback?.currentLock() ?? ctx?.previous;
    // The first observation may itself be partial. Also consume a complete
    // preparation read, before a refused or inconclusive manual unlock.
    const direct = this.#lteOnLockFreq && rats.includes("LTE") && rollback?.currentLock().lteBandPath !== "net-mode";
    if (ctx) {
      guard = before => {
        const confirmed = confirmedReleases(ctx.previous, ctx.guarded, before, undefined, true);
        if (confirmed) {
          previous = ctx.previous = confirmed.left;
          ctx.guarded = confirmed.cells;
          ctx.observedRelease?.(previous, confirmed.cells);
        }
        if (!before || ctx.previous.mode === "unlocked") return;
        // A missing field cannot veto the owner's explicit unlock.
        if (!compareLockFreq(before, ctx.previous, direct, true, ctx.guarded).edited) return;
        const observed = recordFrequencyEdit(before, ctx.previous, direct, ctx.observedRelease);
        previous = ctx.previous = observed.state;
        ctx.guarded = observed.cells;
      };
    }
    const maskGuard = ctx && previous?.pendingLteMaskRelease ? (mask: string) => {
      const left = confirmLteMaskRelease(ctx.previous, hexToBands(mask) ?? [], write.lteBands ?? []);
      previous = ctx.previous = recordMaskEdit(mask, left, write, ctx.guarded, ctx.observedRelease) ?? left;
      ctx.observedRelease?.(previous, ctx.guarded ?? {});
    } : this.#guardMask(rollback, write);
    const observeMask = ctx ? (mask: string) => {
      if (ctx.previous.pendingLteMaskRelease) return;
      const edited = recordMaskEdit(mask, ctx.previous, write, ctx.guarded, ctx.observedRelease);
      if (edited) previous = ctx.previous = edited;
    } : undefined;
    const recordRelease = (part: WriteCheck, mask?: number[] | "all"): PersistedLockState | undefined => {
      if (!previous || previous.mode === "unlocked") return;
      const released = releasedRadios(part);
      const target = lte ? "all" as const : "cells" as const;
      const uncertain = pendingReleases(part, {
        ...(retained?.rat !== "LTE" ? { lte: target } : {}),
        ...(retained?.rat !== "NR" ? { nr: target } : {}),
      });
      const after = frequencyAfter(part);
      const cells = remainingCells(rollback?.guardedCells ?? ctx?.guarded, released);
      const left = { ...previous, ...uncertain };
      if (released.includes("LTE")) delete left.pendingLteRelease;
      if (released.includes("NR")) delete left.pendingNrRelease;
      if (left.cellLock && released.includes(left.cellLock.rat)) left.cellLock = cells.LTE ?? cells.NR ?? cells.retained ?? null;
      if (released.includes("NR")) left.nrBands = [];
      if (mask !== undefined) { left.lteBands = mask; left.explicitLteMask = true; delete left.pendingLteMaskRelease; }
      // An LTE cell release says nothing about a separate net-mode mask.
      else if (released.includes("LTE") && !left.explicitLteMask &&
          ((this.#lteOnLockFreq && left.lteBandPath !== "net-mode") || previous.cellLock?.rat === "LTE")) left.lteBands = "all";
      left.mode = left.cellLock ? "cell_lock" : left.lteBands !== "all" || left.nrBands.length ? "band_lock" : "unlocked";
      // First subtract the releases we requested. A different surviving
      // restriction is an owner edit even if the preparation GET was busy.
      if (after && compareLockFreq(after, left, direct, true, cells).edited) {
        const observed = recordFrequencyEdit(after, left, direct, ctx?.observedRelease ?? rollback?.observedRelease);
        if (ctx) ctx.partlyApplied(observed.state, observed.cells);
        return observed.state;
      }
      if (!released.length && !uncertain.pendingLteRelease && !uncertain.pendingNrRelease) {
        return after && ctx ? left : undefined;
      }
      // No target remains. A missing reply for an unrelated radio must
      // not rearm the old lock when the owner selects that cell again.
      if (left.mode === "unlocked") {
        const free = genericLockState("all");
        rollback?.partlyUndone?.(free, cells);
        return free;
      }
      if (rollback) rollback.partlyUndone?.(left, cells);
      else ctx?.partlyApplied(left, cells);
      return left;
    };
    if (direct) {
      const state = await this.#releaseFrequency(write, write.check, lockFreq, lte, rats, guard, retained?.rat);
      if (write.check.readback !== "match") return recordRelease(write.check) ?? previous ?? state;
      return state;
    }
    const remaining = (lteBands: number[] | "all", nr: number[]): PersistedLockState => {
      if (!retained) return genericLockState(lteBands, nr);
      return { ...genericLockState(lteBands, retained.rat === "NR" ? [retained.band] : nr),
        mode: "cell_lock", cellLock: retained, explicitLteMask: true };
    };
    const parts: WriteCheck[] = [];
    let bands: number[] | "all" = "all";
    let nrBands: number[] = [];
    let netModeError: unknown = null;
    let lockFreqPart: WriteCheck | null = null;
    let netModePart: WriteCheck | null = null;
    let pending: PersistedLockState | undefined;
    let pendingMask = false;
    try {
      // The LTE bands first, as the H165-383 was checked with them (#71: net-mode for 4G bands, lock-freq for 5G ones).
      // Not where the band lock is closed (no net-mode to write, or its owner turned it off); and when that
      // write fails, lock-freq is still unlocked: a manual unlock records it as a mismatch and the state gives
      // the LTE bands read after it (the error is reported only when they cannot be read); a rollback fails
      // with the router's own error unless every band reads back
      const netMode = lte && !gateRefuses(this.#ctx.device.writeAccess("bandLock"));
      // A late opt-out can remove the last planned command. Without a POST
      // the first-command check would never run, so do not claim a recovery.
      if (rollback && !netMode && (lte || !lockFreq)) throw new RollbackExpired();
      if (netMode) {
        netModePart = newWriteCheck();
        parts.push(netModePart);
        try {
          const result = await genericBandLock(this.#session, netModePart, "all", write.lteBands ?? [], maskGuard, observeMask);
          if (result.remainingMask) observeMask?.(result.remainingMask);
          bands = netModePart.readback === "match" || result.remainingMask ? result.bands :
            result.before ? bandsOfMask(result.before, write.lteBands ?? []) : previous?.lteBands ?? "all";
          pendingMask = netModePart.readback === "unknown" && bands !== "all";
        } catch (err) {
          if (!lockFreq || err instanceof RollbackExpired) throw err;
          netModeError = err;
        }
        if (rollback && netModeError === null) verifyRollbackReadback(netModePart);
      }
      if (lockFreq) {
        const part = newWriteCheck();
        parts.push(part);
        lockFreqPart = part;
        if (lte) {
          try {
            if (retained) await this.#releaseFrequency(write, part, true, retained.rat === "LTE" && !!previous?.nrBands.length, rats, guard, retained.rat);
            else await checkedLockFreqUnlock(this.#session, part, rats, guard);
            if (rollback && netModeError === null) verifyRollbackReadback(part);
          } catch (error) {
            if (netModePart?.readback === "match") {
              if (rollback) rollback.partlyUndone?.(withLteMask(rollback.currentLock(), bands));
              else if (ctx && ctx.previous.mode !== "unlocked") ctx.partlyApplied(withLteMask(ctx.previous, bands));
            }
            if (netModePart?.endpoints.length && error instanceof RollbackExpired && error.reason === "lock_changed") throw new PartialRollbackConflict();
            throw error;
          }
        } else {
          nrBands = (await this.#releaseFrequency(write, part, true, false, rats, guard, retained?.rat)).nrBands;
        }
      }
      if (!netMode || netModeError !== null) {
        // A band lock from before a cell lock (or one the failed write left) is still on the router: the state says so, not "unlocked"
        const mask = await readLteMask(this.#session).catch(() => null);
        const held = mask === null ? null : bandsOfMask(mask, write.lteBands ?? []);
        if (mask && held !== "all" && netModeError !== null) observeMask?.(mask);
        const left = Array.isArray(held) && held.length === 0 ? "all" : held;
        // A rollback with an LTE band lock left reports it as failed (that lock may be what cuts the WAN): self-heal
        // tries again. Where lock-freq read back unlocked, what is left goes in the state beside the router's error
        if (netModeError !== null && rollback !== null && left !== "all") {
          if (lockFreqPart?.readback === "match") {
            // The mask may be unavailable or have changed while releasing
            // the cell. Never adopt a new setting as our retry target.
            const lock = rollback.currentLock();
            const known = lock.mode !== "cell_lock" || lock.explicitLteMask;
            if (!known || (left && lteMaskReplaced(lock, left, write.lteBands ?? []))) throw new PartialRollbackConflict();
            rollback.partlyUndone?.(this.#netModeLock(remaining(lock.lteBands, nrBands)),
              { frequencyChecked: [...rats], ...(retained ? { retained } : {}) });
          }
          throw netModeError;
        }
        if (netModeError !== null && held === null) throw netModeError;
        bands = held === null || (Array.isArray(held) && held.length === 0) ? "all" : held;
        // Every band read back is what the unlock asked for, whatever the refusal said
        if (netModePart !== null) settleCheck(netModePart, bands === "all");
      }
    } finally {
      mergeWriteChecks(write.check, parts);
      if (lockFreqPart && write.check.readback !== "match" && (!rollback || lockFreqPart.readback !== "match")) {
        pending = recordRelease(lockFreqPart, netModePart?.readback === "match" ? bands : undefined);
      }
      // A separate release may have reached net-mode even if lock-freq
      // rejects its part or leaves no usable reading. Keep the same watch.
      if (pendingMask && previous && previous.mode !== "unlocked") {
        pending = { ...(pending ?? previous), lteBands: bands, explicitLteMask: true, pendingLteMaskRelease: true };
        if (rollback) rollback.partlyUndone?.(pending);
        else ctx?.partlyApplied(pending);
      }
    }
    if (pending) return pending;
    const left = !rollback && lockFreqPart && remainingFrequency(lockFreqPart);
    if (left && left.mode !== "unlocked") return withLteMask(left, bands);
    const result = remaining(bands, nrBands);
    // No positive confirmation from either radio. Keep a pending target.
    if (!rollback && previous && write.check.readback !== "match" && result.mode === "unlocked") return previous;
    return result;
  }

  /** Whether the locks written now are a rollback's (`#hilinkBands`). */
  #rollingBack = false;

  async rollBackLocks(request: RollbackRequest, write: WriteContext): Promise<{ outcome: WanRepairOutcome; restored: boolean }> {
    markRollback(write.check);
    this.#rollingBack = true;
    try {
      return await this.#rollBackLocks(request, write);
    } finally {
      this.#rollingBack = false;
    }
  }

  async #rollBackLocks(request: RollbackRequest, write: WriteContext): Promise<{ outcome: WanRepairOutcome; restored: boolean }> {
    // A lock queued before this rollback may have just replaced the one it was meant for
    if (request.currentLock().updatedAtIso !== request.lockUpdatedAtIso) return { outcome: { applied: false, skipped: "lock_changed" }, restored: false };
    const { restore } = request;
    const evidence = { hostChecked: request.hostChecked === true && request.checkCurrent !== undefined };
    const skipped = write.generic
      ? await readWanRepairBlockerTolerant(this.#session, evidence)
      : await readWanRepairBlocker(this.#session, evidence);
    if (skipped) return { outcome: { applied: false, skipped }, restored: false };
    return await checkedRollback(request, write.check, (verify) => this.#session.withFirstPostCheck(verify, async () => {
      if (write.generic && request.checkIdentity) {
        const identity = await this.#readIdentity();
        // Decide against the original watch before notifying other consumers.
        const reason = request.checkIdentity(identity.reported?.model ?? null, identity.imei);
        this.#observeIdentity(identity);
        if (reason) throw new RollbackExpired(reason);
      }
      const lockState = write.generic ? await this.#genericRollback(request, write) : await unlockAllRfLocks(this.#session, this.#modeKeep());
      if (write.generic) verifyRollbackReadback(write.check, true);
      const path = request.currentLock().lteBandPath;
      if (write.generic && path && lockState.mode !== "unlocked") lockState.lteBandPath = path;
      return { outcome: { applied: true, lockState }, restored: write.generic && restore !== undefined };
    }));
  }

  /**
   * The rollback of an experimental lock: the band setting saved before it written back (the LTE mask,
   * and the 5G bands where the lock changed them), or without one every lock it may have set taken off:
   * lock-freq where it locked 5G bands or a cell, the LTE bands where it locked those.
   */
  async #genericRollback(request: RollbackRequest, write: WriteContext): Promise<PersistedLockState> {
    let { restore } = request;
    let lock = request.currentLock();
    const targets = request.guardedBands?.();
    if (lock.pendingLteMaskRelease) {
      const observed = await this.#observedMask(lock, write, request.guardedCells, request.observedRelease, true);
      request = { ...request, currentLock: () => observed };
      request.partlyUndone?.(observed, request.guardedCells);
      request.observedRelease?.(observed, request.guardedCells ?? {});
      if (releaseComplete(observed, request.guardedCells, request.kind, remainingBandTargets(targets, observed))) throw new RollbackExpired("lock_changed");
      lock = observed;
    }
    const pending = lock.pendingLteRelease || lock.pendingNrRelease ? await lockFreqOrNull(this.#session) : undefined;
    const confirmed = confirmedReleases(lock, request.guardedCells, pending, request.observedRelease);
    if (confirmed) {
      const { left, cells } = confirmed;
      request = { ...request, guardedCells: cells, currentLock: () => left };
      lock = left;
      const direct = left.lteBandPath === "lock-freq";
      if (pending && compareLockFreq(pending, left, direct, true, cells).edited) {
        recordFrequencyEdit(pending, left, direct, request.observedRelease);
        throw new RollbackExpired("lock_changed");
      }
      request.observedRelease?.(left, cells);
      if (releaseComplete(left, cells, request.kind, remainingBandTargets(targets, left))) throw new RollbackExpired("lock_changed");
    }
    // A mask read alongside the target is context, not permission to
    // re-apply it after the owner has deliberately released that radio.
    const active = remainingBandTargets(targets, lock);
    if (onlyCellTargets(active, request.guardedCells)) {
      request = { ...request, kind: "cell" };
      restore = undefined;
    } else if (active && restore && !active.networkMode) {
      if (!active.nr && active.lte) restore = { lteMask: restore.lteMask };
      if (!active.lte && active.nr && restore.nrMask !== undefined) {
        restore = { lteMask: null, nrMask: restore.nrMask };
      }
    }
    // A restart or a new connection test may have missed lock-freq. A missing
    // radio in that probe must never turn a watched cell or 5G lock into an
    // LTE-only rollback (or a successful no-op). Recover evidence in this
    // session only, without expanding the device's ordinary write gates.
    const restoringBands = restore !== undefined || request.kind === "band";
    const frequencyBands = this.#lteOnLockFreq && lock.lteBandPath !== "net-mode";
    const checked = request.guardedCells?.frequencyChecked;
    // A partially applied NR form can leave an older LTE cell on lock-freq.
    // The usual NR restore releases LTE as well, so copy that cell instead.
    const keepLteCell = !frequencyBands && restore?.nrMask !== undefined &&
      lock.cellLock?.rat === "LTE" && !request.guardedCells?.LTE;
    const required = (["LTE", "NR"] as const).filter(rat => {
      if (checked?.includes(rat)) return true;
      if (rat === "LTE" && keepLteCell) return true;
      if (rat === "LTE" && frequencyBands) return restore?.lteMask !== null;
      if (restore) return rat === "NR" && restore.nrMask !== undefined;
      return lock.cellLock?.rat === rat || !!request.guardedCells?.[rat] || (rat === "NR" && lock.nrBands.length > 0);
    });
    const identified = this.#lockRats;
    const rats = [...new Set([...identified, ...required])];
    const guard = (state: Parameters<LockFreqGuard>[0], initial = false) => {
      // The first GET can be busy. A later GET used to prepare an
      // automatic release must still confirm the current target.
      if (!initial && !state && required.length) throw new CpeControlValidationError("Cannot confirm the current lock before recovery.");
      if (checked && !state) throw new CpeControlValidationError("Cannot recheck the radios before restoring the remaining LTE mask.");
      const only = frequencyBands && restore ? (restore.lteMask === null ? "NR" : restore.nrMask === undefined ? "LTE" : undefined) : undefined;
      const comparison = compareLockFreq(state, lock, frequencyBands, restoringBands, request.guardedCells, only);
      if (comparison.edited) throw new RollbackExpired("lock_changed");
      if (comparison.incomplete) throw new CpeControlValidationError(comparison.incomplete);
      for (const held of [request.guardedCells?.retained, request.guardedCells?.retainedPeer]) {
        if (held && (held.rat === "LTE" ? state?.lte : state?.nr)?.mode == null) {
          throw new CpeControlValidationError("Cannot confirm the earlier cell on lock-freq. Check the router's lock before trying again.");
        }
      }
      for (const rat of required) {
        const side = rat === "LTE" ? state?.lte : state?.nr;
        if (side?.mode == null && (state || !identified.includes(rat))) {
          throw new CpeControlValidationError("Cannot confirm the watched radio on lock-freq. Check the router's lock before trying again.");
        }
      }
    };
    if (required.length || pending) guard(pending ?? await lockFreqOrNull(this.#session), true);
    if (confirmed) request.partlyUndone?.(lock, request.guardedCells);
    if (restore === undefined) {
      // A cell lock's rollback takes off channel and cell locks only; a band lock with nothing to write back
      // takes off every lock it may have set. The watch says which (the state's mode cannot: a band lock beside
      // a kept cell lock reads as a cell lock)
      const cell = request.kind === undefined ? lock.mode === "cell_lock" : request.kind === "cell";
      const onLockFreq = !checked && (required.includes("NR") || lock.cellLock !== null || !!request.guardedCells?.LTE);
      return await this.#genericUnlock(write, onLockFreq, !cell, request, guard, rats);
    }
    if (frequencyBands) return await this.#lockFreqOnlyRestore(restore, write, guard);
    if (restore.lteMask === null && (!active?.nr || restore.nrMask === undefined)) {
      throw new CpeControlValidationError("Cannot write an NR-only setting through net-mode.");
    }
    const parts: WriteCheck[] = [];
    let lteBands: number[] | "all" = "all";
    // The 5G bands a lock of the LTE bands alone left as they were stay in the state, and so does a cell
    // lock on lock-freq that it left in place (only net-mode is written back then)
    let nrBands: number[] = restore.nrMask === undefined && lock.mode === "band_lock" ? [...lock.nrBands] : [];
    const keptCell = (restore.nrMask === undefined || keepLteCell) && lock.mode === "cell_lock" ? lock : null;
    try {
      const ltePart = newWriteCheck();
      if (restore.lteMask === null) {
        const mask = await readLteMask(this.#session);
        if (!mask) throw new CpeControlValidationError("Cannot confirm the LTE mask before NR recovery.");
        this.#guardMask(request, write)?.(mask);
        lteBands = bandsOfMask(mask, write.lteBands ?? []);
      } else {
        parts.push(ltePart);
        lteBands = (await genericBandLock(this.#session, ltePart, { savedMask: restore.lteMask, keepMatching: restore.nrMask !== undefined }, write.lteBands ?? [], this.#guardMask(request, write))).bands;
        verifyRollbackReadback(ltePart);
      }
      if (restore.nrMask !== undefined) {
        const nrPart = newWriteCheck();
        parts.push(nrPart);
        nrBands = restore.nrMask === "all" ? [] : (hexToBands(restore.nrMask) ?? []);
        try {
          const nr = nrBands.length > 0 ? nrBands : "all";
          if (keepLteCell) await checkedLockFreqBands(this.#session, nrPart, { nr }, this.#hilinkBands(write), { guard });
          else await checkedNrBandLock(this.#session, nrPart, nr, this.#hilinkBands(write), guard);
          verifyRollbackReadback(nrPart);
        } catch (error) {
          if (ltePart.readback === "match") request.partlyUndone?.(this.#netModeLock(withLteMask(lock, lteBands)));
          if (ltePart.endpoints.length && error instanceof RollbackExpired && error.reason === "lock_changed") throw new PartialRollbackConflict();
          throw error;
        }
      }
    } finally {
      mergeWriteChecks(write.check, parts);
    }
    return keptCell ? { ...keptCell, ...(keepLteCell ? { nrBands } : {}), lteBands, explicitLteMask: true, updatedAtIso: new Date().toISOString() } : genericLockState(lteBands, nrBands);
  }

  /** The network mode the latest poll saw, for the H168-383's band lock to write along. */
  #modeKeep(): NetModeKeep {
    return netModeKeepOf(this.#ctx.latestTelemetry()?.bandConfig);
  }

  async reboot(params: { confirm: boolean }, write: WriteContext): Promise<{ rebooting: true; requestedAtIso: string }> {
    if (!write.generic) return await rebootCpe(this.#session, params);
    await genericReboot(this.#session, write.check);
    return { rebooting: true as const, requestedAtIso: new Date().toISOString() };
  }

  async reconnect(write: WriteContext): Promise<{ reconnecting: true; requestedAtIso: string }> {
    if (!write.generic) return await triggerCellularReconnect(this.#session);
    await this.#genericRedial(write);
    return { reconnecting: true as const, requestedAtIso: new Date().toISOString() };
  }

  #genericRedial(write: WriteContext): Promise<void> {
    return this.#usesH165Controls ? h165Reconnect(this.#session, write.check) : genericReconnect(this.#session, write.check);
  }

  /** `monitoring/status` and the mobile data switch decide; a model nobody verified may lack the switch. */
  async autoReconnect(write: WriteContext): Promise<WanRepairOutcome> {
    const skipped = write.generic ? await readWanRepairBlockerTolerant(this.#session) : await readWanRepairBlocker(this.#session);
    if (skipped) return { applied: false, skipped };
    if (write.generic) await this.#genericRedial(write);
    else await triggerCellularReconnect(this.#session);
    return { applied: true };
  }

  async setMobileData(enabled: boolean, write: WriteContext): Promise<{ mobileDataEnabled: boolean }> {
    return write.generic ? { mobileDataEnabled: await genericMobileData(this.#session, write.check, enabled) } : await updateMobileDataSwitch(this.#session, enabled);
  }

  // The switches and the access control: the H168-383's requests, on another model read back (`shared-writes.ts`)

  async setSecuritySwitches(command: SecurityUpdateCommand, write: WriteContext, ctx: AccessRequestContext): Promise<void> {
    await this.#checkAccessRouter(ctx, write);
    const review: ListReview = async (section, before, activating) => {
      // A list that stays dormant is only compared with the one the caller reviewed: that takes no write of it
      if (activating) {
        const access = this.#ctx.device.writeAccess(section);
        if (access === "disabled") throw new CpeControlValidationError("Check disabled security rules in FengSui settings → Device before activating a list.");
        if ((access !== "experimental" && access !== "allowed") ||
            (section !== "firewallMacFilter" && !this.#ctx.device.lanSections.includes(section))) {
          throw new CpeControlValidationError("Cannot check a dormant firewall list. Leave that filter off when enabling the firewall.");
        }
        write.requireFeature?.(section);
      }
      if (section === "firewallMacFilter") await checkFirewallActivation(this.#session, ctx, before, activating);
      else await checkSecurityActivation(this.#session, section, ctx);
    };
    const reviewedMac = ctx.expectedRevision !== undefined;
    if (!write.generic) {
      // The verified requests as they are. Asked from a list the caller reviewed (its revision comes along),
      // what the switch would put in force is checked first: reads only, before the same writes, and the
      // gate once more right before the first of them (a list write may have been turned off meanwhile)
      // (a change with no firewall switch in it puts no list in force, so nothing is read for it)
      if (!reviewedMac || command.firewall === undefined) return await updateSecuritySettings(this.#session, command);
      await reviewListActivation(this.#session, command, review, reviewedMac);
      return await this.#session.withFirstPostCheck(write.verify, () => updateSecuritySettings(this.#session, command));
    }
    await checkedSecuritySwitches(this.#session, write.check, command, review, write.recheck, reviewedMac);
  }

  setWifi7(input: { mloEnable?: boolean; dbhoEnable?: boolean }, write: WriteContext): Promise<Wifi7Outcome> {
    return updateWifi7Mlo(this.#session, write, input);
  }

  setAntennaMode(mode: AntennaModeName, write: WriteContext): Promise<{ mode: AntennaModeName; rawCode: number }> {
    return write.generic ? checkedAntennaMode(this.#session, write.check, mode, antennaCodes(this.#ctx.device.current?.model)) : updateAntennaMode(this.#session, mode);
  }

  async setFirewallMacFilter(change: FirewallChange, ctx: AccessRequestContext, write: WriteContext): Promise<FirewallResult> {
    await this.#checkAccessRouter(ctx, write);
    return applyFirewallChange(this.#session, change, ctx, write.check);
  }

  async setWifiAccess(change: WifiAccessChange, ctx: AccessRequestContext, write: WriteContext): Promise<WifiWriteResult> {
    await this.#checkAccessRouter(ctx, write);
    return applyWifiAccessChange(this.#session, change, ctx, write.generic ? write.check : undefined);
  }

  async manageTimeRule(change: TimeRuleChange, ctx: AccessRequestContext, write: WriteContext): Promise<TimeRuleResult> {
    await this.#checkAccessRouter(ctx, write);
    return applyTimeRuleChange(this.#session, change, ctx, write.generic ? write.check : undefined);
  }

  // The cellular settings: on a model nobody verified, and on the H168-383 where VERIFIED_FEATURES opened them (the gate decides)

  async setNetworkMode(mode: NetworkMode, write: WriteContext, fiveGMode?: FiveGMode): Promise<NetworkModeOutcome> {
    if (fiveGMode !== undefined) checkFiveGMode(this.#usesH165Controls, mode, fiveGMode);
    if (this.#usesH165Controls) return await h165NetworkMode(this.#session, write.check, mode, fiveGMode === undefined ? undefined : FIVE_G_OPTION[fiveGMode]);
    const previous = await this.#writeMode(mode, write);
    return previous === mode ? { previous: null, unchanged: true } : { previous };
  }

  /** Several written forms are on record for routers nobody verified; the H168-383 and the H165-383 never get them. */
  #writeMode(mode: NetworkMode, write: WriteContext): Promise<NetworkMode | null> {
    const model = this.#ctx.device.current?.model;
    if (!write.generic || model === "H168-383" || model === "H165-383") return genericNetworkMode(this.#session, write.check, mode);
    return unverifiedNetworkMode(this.#session, write.check, mode, model);
  }

  scanOperators(write: WriteContext): Promise<OperatorChoice[]> {
    return genericScanOperators(this.#session, write.check);
  }

  async selectOperator(selection: OperatorSelection, write: WriteContext): Promise<LinkChangeOutcome<OperatorSelection>> {
    return { previous: await genericSelectOperator(this.#session, write.check, selection) };
  }

  /** The way back from a mode or operator change the WAN did not survive (the only two HiLink has of the four). */
  async revertLinkChange(change: LinkChange, write: WriteContext): Promise<WanRepairOutcome> {
    // What is on the router now is the change that cut the connection: no form's write-back may put it back
    markRollback(write.check);
    if (change.kind === "sim_slot" || change.kind === "apn") throw unbuilt(change.kind === "sim_slot" ? "auto_restore_sim_slot" : "auto_restore_apn");
    const skipped = write.generic ? await readWanRepairBlockerTolerant(this.#session) : await readWanRepairBlocker(this.#session);
    if (skipped) return { applied: false, skipped };
    if (change.kind === "network_mode") {
      if (this.#usesH165Controls) await h165NetworkMode(this.#session, write.check, change.previous, change.previous5gOption);
      else await this.#writeMode(change.previous, write);
    } else await genericSelectOperator(this.#session, write.check, change.previous);
    return { applied: true };
  }

  async setRoaming(enabled: boolean, write: WriteContext): Promise<{ dataRoaming: boolean | null }> {
    return { dataRoaming: await genericRoaming(this.#session, write.check, enabled) };
  }

  async resetTraffic(write: WriteContext): Promise<void> {
    await genericTrafficReset(this.#session, write.check);
  }

  sendUssd(request: UssdRequest, write: WriteContext): Promise<UssdAnswer> {
    genericOnly(write, "send_ussd");
    return genericUssd(this.#session, write.check, request, (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  // The gate refuses these before any session (no HiLink implementation): should one get here, nothing is sent

  scanNeighbors(): Promise<NeighborScanSnapshot> {
    return Promise.reject(unbuilt("scan_neighbors"));
  }

  setSimSlot(): Promise<LinkChangeOutcome<SimSlotRef>> {
    return Promise.reject(unbuilt("set_sim_slot"));
  }

  setApn(): Promise<LinkChangeOutcome<ApnRestore>> {
    return Promise.reject(unbuilt("set_apn"));
  }

  enterSimPin(): Promise<SimPinOutcome> {
    return Promise.reject(unbuilt("enter_sim_pin"));
  }

  setSimPinLock(): Promise<SimPinOutcome> {
    return Promise.reject(unbuilt("set_sim_pin_lock"));
  }

  setAirplaneMode(): Promise<{ airplaneMode: boolean }> {
    return Promise.reject(unbuilt("set_airplane_mode"));
  }

  setDataLimit(): Promise<DataLimitSetting> {
    return Promise.reject(unbuilt("set_data_limit"));
  }
}

/** The HiLink session inside a session of a HiLink connection (tests and the HiLink tools reach its requests this way). */
export function hilinkSessionOf(session: RouterSession): EphemeralCpeSession {
  if (!(session instanceof HilinkRouterSession)) throw new TypeError(`a ${session.family} session is not a HiLink session`);
  return session.hilink;
}

/** The HiLink writes FengSui has no request for on any Huawei model (the gate keeps them `not_implemented`). */
const HILINK_UNBUILT: ReadonlySet<WriteFeature> = new Set<WriteFeature>(["simSlot", "apn", "simPin", "airplaneSwitch", "dataLimit"]);

/**
 * A 5G mode with a network mode: only the H165-383 has one, and its page offers it with the automatic mode
 * only (4G only hides it; 5G only is SA). Checked before queueing and again in the session.
 */
function checkFiveGMode(h165: boolean, mode: NetworkMode, fiveGMode: FiveGMode): void {
  if (!h165) throw new CpeControlValidationError("This router has no 5G mode FengSui can set apart from its network mode: leave fiveGMode out");
  if (mode === "nr_sa" && fiveGMode !== "sa") {
    throw new CpeControlValidationError("5G only attaches standalone (SA): NSA needs a 4G anchor. Leave fiveGMode out or set it to sa; nothing was written");
  }
  if (mode !== "auto" && mode !== "nr_sa") {
    throw new CpeControlValidationError("The 5G mode is set only with the automatic network mode (in 4G only the router's page hides it); nothing was written");
  }
}

/** The gate has this write open. Closed, or the router not identified yet: the gate says so itself, not a check of what the router supports. */
function mayWrite(device: DeviceAccess, feature: "bandLock" | "cellLock"): boolean {
  const access = device.writeAccess(feature);
  return access === "allowed" || access === "experimental";
}

/** Huawei HiLink, before any session. */
export const huaweiDriver: RouterDriver = {
  family: "huawei",
  hasVerifiedModel: true,
  writes: (feature) => !HILINK_UNBUILT.has(feature),
  reads(section: SessionlessRead, device: DeviceAccess): boolean {
    if (isLanSection(section)) return device.lanSections.includes(section);
    // The cellular settings are read only where one of them is open
    if (section === "cellular") return CELLULAR_WRITE_FEATURES.some((feature) => !gateRefuses(device.writeAccess(feature)));
    return true;
  },
  keepsSmsReadState: false,
  checkBandLock(command, device) {
    // Checked against the router the gate goes by (a write it refuses says so first), and again in the session
    if (!device.generic) prepareBandLockPayloads(command);
    else if (mayWrite(device, "bandLock")) validateGenericBandLock(command, device.experimentalLteBands, (device.experimentalLockRats ?? []).includes("NR"));
  },
  checkCellLock(command, device) {
    assertOneCell(command);
    if (!device.generic) return void prepareCellLockPayload(command);
    if (!mayWrite(device, "cellLock")) return;
    // Another model: a side of lock-freq it reported, and the bands of the 3GPP tables (LTE: those it advertises)
    if (!(device.experimentalLockRats ?? []).includes(command.rat)) {
      throw new CpeControlValidationError(`This router's net/lock-freq reported no ${command.rat === "LTE" ? "4G" : "5G"} part, so it takes no ${command.rat} cell lock from FengSui`);
    }
    prepareCellLockPayload(command, hilinkLockBands(device.experimentalLteBands));
  },
  checkSms(prepared, device) {
    // A model nobody verified sends the plaintext way, which takes no emoji (a send the gate refuses says so first)
    if (device.generic && !gateRefuses(device.writeAccess("smsWrite"))) validateGenericSmsContent(prepared.content);
  },
  lteLockOnNetMode(device, lock) {
    if (device.generic && lock.lteBandPath) return lock.lteBandPath === "net-mode";
    // The H155, H153 and H158 lock 4G bands on lock-freq (where it reported a 4G side); the polls' LTE mask is not the lock
    return !(device.generic && lteOnLockFreq(device.current?.model) && (device.experimentalLockRats ?? []).includes("LTE"));
  },
  checkNetworkMode(mode, fiveGMode, device) {
    // By the model last identified, confirmed or waiting to be (the session confirms it and checks again); none yet: the session decides
    if (gateRefuses(device.writeAccess("networkMode")) || !device.current) return;
    checkFiveGMode(device.current.model === "H165-383", mode, fiveGMode);
  },
  checkAntennaMode(mode) {
    // The H168-383 was verified with three antenna modes; a fourth is never sent to it
    if (mode === "hybrid") throw new CpeControlValidationError('This router\'s antenna has no "hybrid" mode: choose auto, internal or external');
  },
  /** `GET /api/monitoring/check-notifications`, which the router answers without a login. */
  peekSmsUnread(scheduler: LoginFreeProbe): Promise<SmsUnreadPeek> {
    return checkSmsNotifications(scheduler);
  },
};

/** A write with no verified request sequence (USSD): it only goes out as an experimental one, checked and recorded. */
function genericOnly(write: WriteContext, action: string): void {
  if (!write.generic) throw unbuilt(action);
}

function unbuilt(action: string): CpeControlValidationError {
  return new CpeControlValidationError(`${action} has no implementation for this router; nothing was written`);
}

/** A confirmed, unchanged mask must not expand an existing cell-only recovery. */
function trackedBands(previous: GuardedBands | undefined, targets: GenericBandTargets, saved: SavedBandSetting | null, state: PersistedLockState) {
  const guardedBands = { ...previous };
  for (const key of ["lte", "nr"] as const) {
    const target = targets[key];
    if (target === undefined) continue;
    if (target === "all") {
      const pending = key === "nr" ? state.pendingNrRelease : state.pendingLteMaskRelease || state.pendingLteRelease;
      if (!pending) delete guardedBands[key];
    } else if (!unchangedBands({ [key]: target }, saved).widensOnly) guardedBands[key] = true;
  }
  return { guardedBands, ...unchangedBands(targets, saved), ...(!guardedBands.lte && !guardedBands.nr ? { onlyCells: true as const } : {}) };
}

function unchangedBands(targets: GenericBandTargets, before: SavedBandSetting | null): { widensOnly?: true } {
  const same = (bands: GenericBandTargets["lte"], mask: string | null | undefined) =>
    !bands || bands === "all" || (!!mask && mask !== "all" && hexToMask(mask) === maskOfBands(bands));
  return same(targets.lte, before?.lteMask) && same(targets.nr, before?.nrMask) ? { widensOnly: true } : {};
}

/** A confirmed outside edit ends the previous watch immediately, even
 * when the subsequent command fails, is ignored or is never sent. */
function recordFrequencyEdit(
  before: NonNullable<Parameters<LockFreqGuard>[0]>, previous: PersistedLockState, direct: boolean,
  observe: LockContext["observedRelease"]
): { state: PersistedLockState; cells: GuardedCells } {
  const actual = lockFreqStateAfter(before, {});
  const mask = previous.explicitLteMask || previous.mode === "band_lock";
  const state = { ...(!direct && mask ? withLteMask(actual, previous.lteBands) : actual), updatedAtIso: previous.updatedAtIso };
  if (direct) state.lteBandPath = "lock-freq";
  else if (previous.lteBandPath) state.lteBandPath = previous.lteBandPath;
  const peer = state.cellLock?.rat === "LTE" ? lockFreqStateAfter(before, { lte: "all" }).cellLock : null;
  const cells = peer ? { retained: peer } : {};
  observe?.(state, cells, true);
  return { state, cells };
}

function recordMaskEdit(
  mask: string, previous: PersistedLockState, write: WriteContext,
  cells: GuardedCells | undefined, observe: LockContext["observedRelease"], baseline = previous
): PersistedLockState | null {
  if (baseline.mode === "unlocked" || !lteMaskReplaced(baseline, hexToBands(mask) ?? [], write.lteBands ?? [])) return null;
  const next = withLteMask(previous, bandsOfMask(mask, write.lteBands ?? []));
  delete next.pendingLteMaskRelease;
  if (next.lteBands === "all" && !next.cellLock && !next.nrBands.length) next.mode = "unlocked";
  const other = next.cellLock?.rat === "LTE" ? "NR" : "LTE";
  const peer = next.cellLock && (cells?.[other] ?? [cells?.retained, cells?.retainedPeer].find(cell => cell?.rat === other));
  observe?.(next, peer ? { retained: peer } : {}, true);
  return next;
}

/** If a known restriction is missing from this reading, it cannot be
 * carried over safely. Validate before any POST that would replace it. */
function checkEarlierLock(
  current: Parameters<LockFreqGuard>[0], lock: PersistedLockState, guarded: GuardedCells | undefined,
  frequencyBands: boolean, onEdit: (state: NonNullable<Parameters<LockFreqGuard>[0]>) => void
): boolean {
  if (lock.mode === "unlocked") return false;
  const { edited, incomplete } = compareLockFreq(current, lock, frequencyBands, true, guarded);
  if (edited && current) onEdit(current);
  if (incomplete) throw new CpeControlValidationError(incomplete);
  const known = (rat: RatName) => lock.cellLock?.rat === rat || guarded?.[rat] || guarded?.retained?.rat === rat ||
    guarded?.retainedPeer?.rat === rat || (rat === "LTE" ? frequencyBands && lock.lteBands !== "all" : lock.nrBands.length > 0);
  if ((known("LTE") && current?.lte?.mode == null) || (known("NR") && current?.nr?.mode == null)) {
    throw new CpeControlValidationError("Cannot check the earlier lock on both radios. Nothing was written.");
  }
  return edited;
}

/** Reconcile each previously requested release independently. If a
 * restriction remains, the normal guard must still check its identity. */
function confirmedReleases(lock: PersistedLockState, guarded: GuardedCells | undefined, pending: Parameters<LockFreqGuard>[0] | undefined, observe?: LockContext["observedRelease"], partial = false) {
  if (!lock.pendingLteRelease && !lock.pendingNrRelease) return null;
  const released: RatName[] = [];
  if (lock.pendingLteRelease && pending?.lte?.mode === 0) released.push("LTE");
  if (lock.pendingNrRelease && pending?.nr?.mode === 0) released.push("NR");
  const cells = remainingCells(guarded, released);
  const left = { ...lock };
  if (left.cellLock && released.includes(left.cellLock.rat)) left.cellLock = cells.LTE ?? cells.NR ?? cells.retained ?? null;
  if (released.includes("NR")) left.nrBands = [];
  if (released.includes("LTE") && lock.lteBandPath === "lock-freq") left.lteBands = "all";
  if (left.retainedBandInfo) {
    left.retainedBandInfo = { ...left.retainedBandInfo };
    for (const rat of released) delete left.retainedBandInfo[rat];
    if (!Object.keys(left.retainedBandInfo).length) delete left.retainedBandInfo;
  }
  if (pending?.lte?.mode != null) delete left.pendingLteRelease;
  if (pending?.nr?.mode != null) delete left.pendingNrRelease;
  left.mode = left.cellLock ? "cell_lock" : left.nrBands.length || left.lteBands !== "all" ? "band_lock" : "unlocked";
  if (!partial && (left.pendingLteRelease || left.pendingNrRelease)) {
    // A pending release can hide one side, never a proven edit on the other.
    const direct = left.lteBandPath === "lock-freq";
    if (pending && compareLockFreq(pending, left, direct, true, cells).edited) {
      recordFrequencyEdit(pending, left, direct, observe);
    } else if (released.length) observe?.(left, cells);
    throw new CpeControlValidationError("Cannot confirm both radios after a partial lock reply.");
  }
  return { left, cells, released };
}

function withLteMask(lock: PersistedLockState, lteBands: number[] | "all"): PersistedLockState {
  return { ...lock, mode: lock.mode === "unlocked" && lteBands !== "all" ? "band_lock" : lock.mode, lteBands, explicitLteMask: true };
}
