import type { NicknameUpdate } from "../device-nickname.ts";
import { isLanSection, type LanSection, type LanSettings, type LanResult } from "../lan-settings.ts";
import type { AccessControlSnapshot, FirewallResult, TimeRuleResult } from "../access-control.ts";
import type { WifiWriteResult } from "../access-plan.ts";
import {
  type ApnChoice,
  type ApnRestore,
  type CellularSettingsSnapshot,
  type DataLimitSetting,
  type LinkChange,
  FIVE_G_OPTION,
  fiveGModeOf,
  type NetworkMode,
  type OperatorChoice,
  type OperatorSelection,
  PIN_REFUSALS,
  type SimPinOutcome,
  type SimSlotRef,
  type UssdAnswer,
  type UssdRequest,
  pinAttemptAllowed,
  sameSimSlot,
  type FiveGMode,
} from "../cellular.ts";
import { type DriverBandLockRequest, readDriverBandLockTarget, readDriverCellLockTarget, readDriverCellLockTargets } from "../control-input.ts";
import {
  type AntennaModeName,
  type BandLockCommand,
  type CellLockCommand,
  CpeControlValidationError,
  type GlobalTelemetrySnapshot,
  type GuardedBands,
  bandsAfterReleases,
  type NeighborScanSnapshot,
  type PersistedLockState,
  type RouterSettingsSnapshot,
  SectionUnavailableError,
  type TerminalTopologySnapshot,
} from "../cpe-domain.ts";
import { type DeviceAccess, type WriteCheck, gateRefuses, settleSearch } from "../device-access.ts";
import { CELLULAR_WRITE_FEATURES, type WriteFeature } from "../features.ts";
import type { DeviceProbeResult, ProbeOrigin } from "../device-profile.ts";
import type {
  BandLockOutcome,
  LinkChangeOutcome,
  NetworkModeOutcome,
  LockContext,
  UnlockContext,
  LockOutcome,
  RollbackRequest,
  SavedBandSetting,
  SmsListing,
  SmsSendOutcome,
  WanRepairOutcome,
  Wifi7Outcome,
  WriteContext,
} from "../router-contract.ts";
import { type DriverFamily, ROUTER_FAMILY_FACTS, familyCapabilities, familyWritesAnywhere, unnamedModel } from "../router-family.ts";
import type { RouterDriver, RouterSession, RouterSessionContext, SessionlessRead, TestedIdentity } from "../router-session.ts";
import type { LanHttp } from "../protocols/transport.ts";
import { raceSignal } from "../session-client.ts";
import { PartialRollbackConflict } from "../control-error.ts";
import { CpeApiError } from "../session-errors.ts";
import type { PreparedSmsSubmission, SubmitSmsOptions } from "../sms/submission.ts";
import type { SmsCounters, SmsSendResult } from "../sms/types.ts";
import { bandsToHex, groupedBands } from "./bands.ts";
import { hexToBands } from "../band-mask.ts";
import { sessionTransport } from "./client.ts";
import { driverTopologySnapshot } from "./hosts.ts";
import { genericLockState } from "./lock-state.ts";
import { type LockProgress, RollbackExpired, requestedReleases, delayedReleases, resolveCellReleases, confirmFullReset, settleDriverLock, cellLockChanges, completeBandReadback, retainedCellLock, cellReadback, configuredBands, confirmedBandLists, confirmedOpenLists, observedLists, configuredSpacing, recordDriverEdit, confirmedPeer, changedDriverLock, incompleteBandForm, missingLockReadback, checkedRollback, guardCommand, lockProgress, ignoredBands, partialBands, expectCellReleases, completedUnlock, unfinishedUnlock, sameBands, sameSelection, matchesBandTarget, settleRestart, verifyRollbackReadback } from "./readback.ts";
import { bindFormMemory, bindWriteGate, markRollback } from "./write-forms.ts";
import { type CounterRates, driverDeviceProbe, driverNeighbourSnapshot, driverTelemetrySnapshot } from "./snapshot.ts";
import { settleSmsSend, storedIndices } from "./sms.ts";
import type { DriverRestore, DriverBandLockTarget, DriverCellular, DriverCellularState, DriverIdentity, DriverLockState, DriverSession, DriverSmsSendOptions, DriverSmsSendOutcome, DriverWait } from "./types.ts";

/**
 * A router of a driver family (ZTE, Pinsu, Tozed, FiberHome, NRadio, OpenWrt) as a `RouterSession`:
 * what every one of these brands does the same way around its driver's compact session
 * (`DriverSession`, `src/drivers/types.ts`): the snapshots in the shapes the HiLink stack produces,
 * redial by switching data off and on again where the router has no redial of its own, the band a
 * lock leaves out kept as the router reported it, a PIN only with more than one attempt left. SMS,
 * the data connection, the device list, the antenna and the cellular settings go to the optional
 * parts of the session (`sms`, `data`, `hosts`, `setAntennaMode`, `cellular`), where its interface has
 * them; what no driver implements (router settings, access control, the security switches, Wi-Fi 7)
 * the gate refuses before any session.
 */
export class DriverRouterSession implements RouterSession {
  readonly #session: DriverSession;
  readonly #ctx: RouterSessionContext;
  readonly #rates: CounterRates;
  /** The session's transport (`null`: a session no client opened, which nothing cuts short). */
  readonly #transport: LanHttp | null;
  /** How a write waits in its session for the router to follow: no longer than the session lasts. */
  readonly #wait: DriverWait;

  constructor(session: DriverSession, ctx: RouterSessionContext, rates: CounterRates) {
    this.#session = session;
    this.#ctx = ctx;
    this.#rates = rates;
    const transport = sessionTransport(session);
    this.#transport = transport;
    this.#wait = { sleep: (ms) => (transport ? transport.sleep(ms) : timerSleep(ms)) };
  }

  guardWrite<T>(write: WriteContext, verify: () => void, work: () => Promise<T>): Promise<T> {
    // The driver's session is handed the check alone: what its router took before, and the write's gate, travel with it
    bindFormMemory(write.check, write.forms);
    bindWriteGate(write.check, write.recheck);
    return guardCommand(write.check, verify, work);
  }

  get family(): DriverFamily {
    return this.#session.family;
  }

  /** What the router says it is; a brand whose interface names no model goes by the name its facts give it. */
  async #identity(): Promise<DriverIdentity> {
    const identity = await this.#session.identify();
    return identity.model === null ? { ...identity, model: unnamedModel(this.family) } : identity;
  }

  async readModel(): Promise<{ model: string; softwareVersion: string | null; variant: string | null } | null> {
    const identity = await this.#identity();
    return identity.model ? { model: identity.model, softwareVersion: identity.softwareVersion, variant: identity.variant ?? null } : null;
  }

  async identify(origin: ProbeOrigin): Promise<DeviceProbeResult> {
    return driverDeviceProbe(await this.#identity(), { nowIso: new Date().toISOString(), origin, loginScheme: this.#session.loginScheme });
  }

  /** One identification serves both: no HiLink endpoints to probe; the login scheme where the family picks one. */
  async testIdentity(): Promise<{ identified: TestedIdentity; probe: DeviceProbeResult }> {
    const identity = await this.#identity();
    return {
      identified: { model: identity.model, firmware: identity.softwareVersion, loginScheme: this.#session.loginScheme ?? "unknown", tokenFlow: "unknown", ecc: false },
      probe: driverDeviceProbe(identity, { nowIso: new Date().toISOString(), origin: "connection-test", loginScheme: this.#session.loginScheme }),
    };
  }

  /**
   * The driver's reading, rates derived from its byte counters when it reports no rate, in the shapes
   * the HiLink stack produces, so the cache, the history, the alerts and the console need nothing per
   * family. The SMS counts ride on this session (no login of their own) and never cost the poll its readings.
   */
  async readTelemetry(opts: { smsCounters: boolean; pollIntervalMs?: number }): Promise<GlobalTelemetrySnapshot> {
    const raw = await this.#session.telemetry();
    const nowMs = Date.now();
    const sms = opts.smsCounters && !this.#ctx.device.skips("sms") ? await this.#smsCounters() : null;
    return driverTelemetrySnapshot(this.#rates.apply(raw, nowMs, opts.pollIntervalMs), nowMs, sms);
  }

  /** The SMS counts of this session: `null` where the router has no SMS, or this read of them failed. */
  async #smsCounters(): Promise<SmsCounters | null> {
    const sms = this.#session.sms;
    if (!sms) return null;
    try {
      return await this.#ctx.readSection("sms", () => sms.counters());
    } catch {
      return null;
    }
  }

  async readNeighbors(): Promise<NeighborScanSnapshot> {
    return driverNeighbourSnapshot(await this.#session.neighbours(), Date.now());
  }

  async readTopology(): Promise<TerminalTopologySnapshot> {
    if (!this.#session.hosts) throw new SectionUnavailableError("The device list", null);
    return driverTopologySnapshot(await this.#session.hosts(), this.#session.hostSource);
  }

  readSettings(): Promise<RouterSettingsSnapshot> {
    return Promise.reject(new SectionUnavailableError("The router settings", null));
  }

  readLanSettings(_section: LanSection): Promise<LanSettings | null> {
    return Promise.resolve(null);
  }

  setSecurityRules(): Promise<LanResult> {
    throw noWrite("edit security rules");
  }

  setDeviceNickname(): Promise<NicknameUpdate> {
    throw noWrite("set a device nickname");
  }

  setDhcpReservation(): Promise<LanResult> {
    throw noWrite("reserve a DHCP address");
  }

  readAccessControl(): Promise<AccessControlSnapshot> {
    return Promise.reject(new SectionUnavailableError("Access control", null));
  }

  /** The family's own listing: everything the router stores, in one session, with the counts and what it can do besides. */
  async listSms(): Promise<SmsListing> {
    const sms = this.#session.sms;
    if (!sms) throw new SectionUnavailableError("SMS", null);
    const messages = await sms.list();
    const counters = await sms.counters(messages);
    // What the interface has, and of that what this router offers (a send that needs a helper it may lack)
    const send = sms.send !== undefined && (sms.canSend ? await sms.canSend().catch(() => true) : true);
    const readState = ROUTER_FAMILY_FACTS[this.family].smsReadState ?? "router";
    return { counters, messages, via: "driver", complete: true, readState, abilities: { send, delete: sms.delete ? (sms.deleteScope ?? "message") : "none", markRead: readState } };
  }

  /** The modes on offer are the router's own list where it names one, else the family's. */
  async readCellular(): Promise<CellularSettingsSnapshot | null> {
    if (!this.#session.cellular) return null;
    const state = await this.#session.cellular.read();
    const nowMs = Date.now();
    const modes = state.networkModes ?? [...(ROUTER_FAMILY_FACTS[this.family].selectableModes ?? [])];
    return {
      capturedAtIso: new Date(nowMs).toISOString(),
      capturedAtMs: nowMs,
      networkMode: state.networkMode !== undefined || modes.length > 0 ? { current: state.networkMode ?? null, options: modes, ...(state.fiveGMode ? { fiveGMode: state.fiveGMode } : {}) } : null,
      simSlots: state.simSlots ?? null,
      operator: state.operator ?? null,
      apn: state.apn ?? null,
      dataLimit: state.dataLimit ?? null,
      dataRoaming: state.dataRoaming ?? null,
    };
  }

  /**
   * One send per recipient, each once. A recipient the router refuses, or says the message did not
   * reach, is a failed one; once a send was taken, an error ends the session's sends (the recipients
   * not reached yet are failed, not tried again) instead of failing what went out. The recipient
   * whose own message the router took before the error is unconfirmed, never failed: sending it again
   * would send it twice.
   */
  async sendSms(prepared: PreparedSmsSubmission, options: SubmitSmsOptions, write: WriteContext): Promise<SmsSendOutcome> {
    const sms = this.#session.sms;
    if (!sms?.send) throw noWrite("send a message");
    let accepted = false;
    /** The router took the message of the recipient being sent to right now. */
    let acceptedThis = false;
    // The wait for the router's word ends with the session: cut short, the sends still to come find a transport that sends nothing
    const cut = this.#transport?.cut ?? null;
    const sleep = options.sleep ?? timerSleep;
    const sendOptions: DriverSmsSendOptions = {
      statusTimeoutMs: options.statusTimeoutMs ?? 45_000,
      sleep: (ms) => (cut ? raceSignal(sleep(ms), cut) : sleep(ms)),
      onAccepted: () => {
        accepted = true;
        acceptedThis = true;
        options.onAccepted?.();
      },
    };
    const outcomes: DriverSmsSendOutcome[] = [];
    for (const phone of prepared.phones) {
      acceptedThis = false;
      try {
        options.beforeSubmit?.();
        const result = await sms.send(phone, prepared.content, write.check, sendOptions);
        outcomes.push(result);
        if (result.state === "sent") options.onConfirmed?.(1);
      } catch (err) {
        // Nothing went out yet: the caller is told what the router said
        if (!accepted) throw err;
        // Something did: this recipient's own message, if the router took it, is on its way; the ones after it are not reached
        if (acceptedThis) outcomes.push({ state: "unconfirmed", code: null });
        while (outcomes.length < prepared.phones.length) outcomes.push({ state: "failed", code: err instanceof CpeApiError ? err.code : null });
        break;
      }
    }
    settleSmsSend(write.check, outcomes);
    const failedPhones = prepared.phones.filter((_, i) => outcomes[i]?.state === "failed");
    const result: SmsSendResult = {
      submitted: true,
      encoding: prepared.mode.encoding,
      segments: prepared.mode.segments,
      ok: failedPhones.length === 0,
      timedOutWaitingStatus: failedPhones.length === 0 && outcomes.some((o) => o.state === "unconfirmed"),
      sentPhones: prepared.phones.filter((_, i) => outcomes[i]?.state !== "failed"),
      failedPhones,
      failCode: outcomes.find((o) => o.state === "failed")?.code ?? null,
    };
    return { result, readBack: new Map(), routerKeepsSent: sms.keepsSent };
  }

  async markSmsRead(indices: ReadonlyArray<number>, write: WriteContext): Promise<number> {
    const wanted = storedIndices(indices);
    const sms = this.#session.sms;
    if (!sms?.markRead) throw noWrite("mark a message read");
    if (wanted.length > 0) await sms.markRead(wanted, write.check);
    return wanted.length;
  }

  async deleteSms(indices: ReadonlyArray<number>, write: WriteContext): Promise<number> {
    const wanted = storedIndices(indices);
    const sms = this.#session.sms;
    if (!sms?.delete) throw noWrite("delete a message");
    if (wanted.length > 0) await sms.delete(wanted, write.check);
    return wanted.length;
  }

  #cellular(what: string): DriverCellular {
    if (!this.#session.cellular) throw noWrite(what);
    return this.#session.cellular;
  }

  async setNetworkMode(mode: NetworkMode, write: WriteContext, fiveGMode?: FiveGMode): Promise<NetworkModeOutcome> {
    if (fiveGMode !== undefined) checkFiveGMode(this.family, mode);
    const cellular = this.#cellular("switch the network mode");
    if (!cellular.setNetworkMode) throw noWrite("switch the network mode");
    const before = await cellular.read().catch((): DriverCellularState => ({}));
    // The modes this router names, else the family's: a mode outside them is not sent
    const offered = before.networkModes ?? ROUTER_FAMILY_FACTS[this.family].selectableModes ?? [];
    if (!offered.includes(mode)) throw new CpeControlValidationError(`This router offers no "${mode}" network mode (it offers ${offered.join(", ") || "none"})`);
    const previous = before.networkMode ?? null;
    const previousFiveG = before.fiveGMode?.current ?? before.fiveGMode?.kept ?? null;
    if (fiveGMode === undefined) {
      await cellular.setNetworkMode(mode, write.check, this.#wait);
      return previous === mode ? { previous: null, unchanged: true } : { previous };
    }
    // Told before anything goes out: this router's firmware may not have the setting
    if (!cellular.setFiveGMode || !before.fiveGMode?.options.includes(fiveGMode)) throw new CpeControlValidationError("This router's firmware does not show a 5G mode; nothing was sent to it");
    await this.#writeModes(cellular, { mode: previous === mode ? null : mode, fiveGMode }, write);
    if (previous === mode && previousFiveG === fiveGMode) return { previous: null, unchanged: true };
    return { previous, ...(previousFiveG === null ? {} : { previous5gOption: FIVE_G_OPTION[previousFiveG] }) };
  }

  /** The network mode (`null`: it reads as asked already) and how 5G attaches, two writes; the worse read-back of the two stands. */
  async #writeModes(cellular: DriverCellular, wanted: { mode: NetworkMode | null; fiveGMode: FiveGMode }, write: WriteContext): Promise<void> {
    const { check } = write;
    if (wanted.mode !== null) await cellular.setNetworkMode?.(wanted.mode, check, this.#wait);
    const mode = { readback: check.readback, reason: check.reason };
    await cellular.setFiveGMode?.(wanted.fiveGMode, check);
    if (wanted.mode !== null && (mode.readback === "mismatch" || (mode.readback !== "match" && check.readback === "match"))) Object.assign(check, mode);
  }

  async scanOperators(write: WriteContext): Promise<OperatorChoice[]> {
    const cellular = this.#cellular("search for networks");
    if (!cellular.scanOperators) throw noWrite("search for networks");
    const found = await cellular.scanOperators(write.check, this.#wait);
    settleSearch(write.check, found.length);
    return found;
  }

  async selectOperator(selection: OperatorSelection, write: WriteContext): Promise<LinkChangeOutcome<OperatorSelection>> {
    const cellular = this.#cellular("choose the operator");
    if (!cellular.selectOperator) throw noWrite("choose the operator");
    const before = (await cellular.read().catch((): DriverCellularState => ({}))).operator ?? null;
    await cellular.selectOperator(selection, write.check, this.#wait);
    // What it is put back to is how the router chose before: by itself, or the operator it was kept on
    const previous: OperatorSelection | null = before?.selection === "auto" ? { mode: "auto" } : before?.selection === "manual" && before.plmn !== null ? { mode: "manual", plmn: before.plmn, rat: null } : null;
    return { previous };
  }

  async setSimSlot(slot: SimSlotRef, write: WriteContext): Promise<LinkChangeOutcome<SimSlotRef>> {
    const cellular = this.#cellular("switch the SIM slot");
    if (!cellular.setSimSlot) throw noWrite("switch the SIM slot");
    const before = await cellular.read().catch((): DriverCellularState => ({}));
    if (before.simSlots && !before.simSlots.some((offered) => sameSimSlot(offered, slot))) throw new CpeControlValidationError("This router has no such SIM slot");
    this.#rates.reset();
    await cellular.setSimSlot(slot, write.check);
    return { previous: before.simSlot ?? null };
  }

  async setApn(choice: ApnChoice, write: WriteContext): Promise<LinkChangeOutcome<ApnRestore>> {
    const cellular = this.#cellular("change the access point");
    if (!cellular.setApn) throw noWrite("change the access point");
    const before = await cellular.read().catch((): DriverCellularState => ({}));
    await cellular.setApn(choice, write.check, this.#wait);
    // Only an access point the router can be switched back to is worth watching the WAN for
    return { previous: cellular.restoreApn ? (before.apnRestore ?? null) : null };
  }

  /**
   * Put a setting back after a change the WAN did not survive. The session reads first: a WAN that is
   * up, a radio switched off or mobile data switched off on purpose leaves everything as it is.
   */
  async revertLinkChange(change: LinkChange, write: WriteContext): Promise<WanRepairOutcome> {
    // What is on the router now is the change that cut the connection: no form's write-back may put it back
    markRollback(write.check);
    const cellular = this.#cellular("put the setting back");
    const telemetry = await this.#session.telemetry().catch(() => null);
    if (telemetry?.wan.connected === true) return { applied: false, skipped: "wan_up" };
    if (telemetry?.status?.airplaneMode === true) return { applied: false, skipped: "airplane_mode" };
    if ((await this.#session.data?.enabled().catch((): boolean | null => null)) === false) return { applied: false, skipped: "mobile_data_off" };
    if (change.kind === "sim_slot") {
      if (!cellular.setSimSlot) throw noWrite("switch the SIM slot");
      this.#rates.reset();
      await cellular.setSimSlot(change.previous, write.check);
    } else if (change.kind === "network_mode") {
      if (!cellular.setNetworkMode) throw noWrite("switch the network mode");
      if (change.previous5gOption === undefined || !cellular.setFiveGMode) await cellular.setNetworkMode(change.previous, write.check, this.#wait);
      else await this.#writeModes(cellular, { mode: change.previous, fiveGMode: fiveGModeOf(change.previous5gOption) }, write);
    } else if (change.kind === "operator") {
      if (!cellular.selectOperator) throw noWrite("choose the operator");
      await cellular.selectOperator(change.previous, write.check, this.#wait);
    } else {
      if (!cellular.restoreApn) throw noWrite("switch the access point back");
      await cellular.restoreApn(change.previous, write.check, this.#wait);
    }
    return { applied: true };
  }

  /**
   * A PIN write. The attempts the card has left are read in this session, right before: none
   * reported, or one left, and nothing is sent. Whatever the router answers, nothing is sent twice.
   */
  async #pin(what: string, run: (cellular: DriverCellular) => Promise<SimPinOutcome>): Promise<SimPinOutcome> {
    const cellular = this.#cellular(what);
    const before = await cellular.read();
    const attempts = pinAttemptAllowed(before.pinAttemptsLeft);
    if (!attempts.allowed) throw new CpeControlValidationError(PIN_REFUSALS[attempts.reason]);
    return await run(cellular);
  }

  enterSimPin(pin: string, write: WriteContext): Promise<SimPinOutcome> {
    return this.#pin("enter the SIM PIN", async (cellular) => {
      if (!cellular.enterPin) throw noWrite("enter the SIM PIN");
      return await cellular.enterPin(pin, write.check, this.#wait);
    });
  }

  setSimPinLock(enabled: boolean, pin: string, write: WriteContext): Promise<SimPinOutcome> {
    return this.#pin("change the SIM PIN lock", async (cellular) => {
      if (!cellular.setPinLock) throw noWrite("change the SIM PIN lock");
      return await cellular.setPinLock(enabled, pin, write.check, this.#wait);
    });
  }

  async setAirplaneMode(enabled: boolean, write: WriteContext): Promise<{ airplaneMode: boolean }> {
    const cellular = this.#cellular("switch airplane mode");
    if (!cellular.setAirplaneMode) throw noWrite("switch airplane mode");
    await cellular.setAirplaneMode(enabled, write.check);
    return { airplaneMode: enabled };
  }

  async setRoaming(enabled: boolean, write: WriteContext): Promise<{ dataRoaming: boolean | null }> {
    const cellular = this.#cellular("switch data roaming");
    if (!cellular.setRoaming) throw noWrite("switch data roaming");
    await cellular.setRoaming(enabled, write.check);
    const { readback } = write.check;
    return { dataRoaming: readback === "match" ? enabled : readback === "mismatch" ? !enabled : null };
  }

  async setDataLimit(limit: DataLimitSetting, write: WriteContext): Promise<DataLimitSetting> {
    const cellular = this.#cellular("set the data limit");
    if (!cellular.setDataLimit) throw noWrite("set the data limit");
    await cellular.setDataLimit(limit, write.check);
    return limit;
  }

  async resetTraffic(write: WriteContext): Promise<void> {
    const cellular = this.#cellular("clear the traffic counters");
    if (!cellular.resetTraffic) throw noWrite("clear the traffic counters");
    this.#rates.reset();
    await cellular.resetTraffic(write.check);
  }

  async sendUssd(request: UssdRequest, write: WriteContext): Promise<UssdAnswer> {
    const cellular = this.#cellular("send a USSD code");
    if (!cellular.ussd) throw noWrite("send a USSD code");
    return await cellular.ussd(request, write.check, this.#wait);
  }

  /**
   * A RAT the command leaves out keeps the bands the router reports before the write; the band setting
   * read before it (`savedBandSetting`) is what the lock is put back to if the WAN stays down.
   */
  async lockBands(command: BandLockCommand, ctx: LockContext, write: WriteContext): Promise<BandLockOutcome> {
    const target = readDriverBandLockTarget(command, ROUTER_FAMILY_FACTS[this.family]);
    if (target.networkMode !== null) write.requireFeature?.("networkMode");
    const before = await this.#session.lockState().catch((): DriverLockState | null => null);
    let previous = ctx.previousLock();
    if (incompleteBandForm(previous, before)) throw new CpeControlValidationError("The supported bands could not be checked. Nothing was written.");
    const reset = confirmFullReset(previous, before, ctx.observedRelease);
    if (reset === "pending") throw new CpeControlValidationError("Cannot confirm the earlier unlock. Nothing was written.");
    if (reset) previous = reset;
    let watched = ctx.guardedCells?.(previous.updatedAtIso);
    const changed: Pick<BandLockOutcome, "previousChanged" | "clearedCells"> = {};
    const observeCells = (reading: DriverLockState | WriteCheck | null) => {
      const resolved = resolveCellReleases(previous, watched, reading, ctx.observedRelease);
      if (resolved) {
        previous = resolved.state;
        watched = resolved.remaining;
        changed.clearedCells = [...(changed.clearedCells ?? []), ...resolved.cleared];
      }
    };
    observeCells(before);
    let edited = reset ?? recordDriverEdit(previous, watched, before, ctx.observedRelease);
    const earlier = edited ? undefined : ctx.guardedBands?.(previous.updatedAtIso);
    let releasedBands = earlier ? delayedReleases(previous, before) : {};
    let pending = bandsAfterReleases(earlier, releasedBands);
    if (before && pending && !Object.keys(pending).length && Object.keys(releasedBands).length && !watched?.LTE && !watched?.NR) {
      // The next combination is a first form again. Its entire baseline
      // belongs to this new command, including an independently open side.
      edited = settleDriverLock(previous, before, ctx.observedRelease, true);
      previous = edited;
      pending = undefined;
      releasedBands = {};
    }
    if (edited) changed.previousChanged = true;
    // Preserve omitted settings. An empty group is meaningful only on
    // a combined form that explicitly selected bands in another group.
    const lteRead = before?.lteBands ?? null;
    const grouped = this.#session.groupedBandSelection === true;
    if (!(lteRead?.length || (grouped && Array.isArray(lteRead))) && (target.lte === null || target.nr !== null || target.networkMode !== null)) {
      // If the second form fails we must still know which LTE setting the first one replaced.
      throw new CpeControlValidationError("The router's current LTE bands could not be read. A combined lock or an NR-only lock requires that reading. Nothing was written.");
    }
    const lte = target.lte ?? (before?.lteBands === "all" && before.explicitBands && before.bandForm?.lte.length
      ? before.bandForm.lte : before?.lteBands ?? "all");
    const saved = savedBandSetting(target, before, !!previous.cellLock, grouped);
    const nrDisable = target.networkMode && this.#session.nrDisableForMode?.(target.networkMode);
    if (nrDisable != null && before?.modeParts?.nrDisable == null) {
      throw new CpeControlValidationError("Cannot confirm the module's NR preference. Nothing was written.");
    }
    const observedBands = previous.bandReadback?.observedBands;
    const form = { lte, ...(observedBands ? { observedBands } : {}), ...(before?.bandForm ? { bandForm: before.bandForm } : {}), ...(target.lte === null ? { keepLte: true } : {}), nr: target.nr, networkMode: target.networkMode,
      ...(nrDisable == null ? {} : { nrDisable }) };
    const requested = grouped && before ? groupedBands(form, before.supportedNr, before.supportedNrNsa) : form;
    const open = requestedReleases(requested);
    const intent = { ...target, lte: open.lte ? "all" as const : target.lte, nr: open.nr ? "all" as const : target.nr };
    const widening = (target.lte === null || open.lte) && (target.nr === null || open.nr) &&
      (target.networkMode === null || target.networkMode === "auto");
    if (!widening && ((pending && !saved && !previous.cellLock) ||
        (target.networkMode !== null && before?.networkMode == null && before?.supportedNrNsa !== undefined))) {
      throw new CpeControlValidationError("Cannot confirm the current radio settings before changing the lock. Nothing was written.");
    }
    const withCell = (bands: PersistedLockState, guardedBands: GuardedBands, accepted = true): PersistedLockState => {
      // A repeated "all bands" command need not have released the mode.
      if (guardedBands.networkMode) bands.mode = "band_lock";
      const kept = retainedCellLock(write.check, previous, before, watched);
      const state = kept ? { ...kept, separateBandLock: true as const, lteBands: bands.lteBands, nrBands: bands.nrBands } : bands;
      completeBandReadback(write.check, state, previous, before, requested, accepted && !!pending);
      return state;
    };
    const retainedAfterEdit = (state: PersistedLockState) => {
      if (!edited || !state.cellLock) return {};
      const peer = [watched?.LTE, watched?.NR, watched?.retained, watched?.retainedPeer]
        .find(cell => cell && cell.rat !== state.cellLock?.rat && before && confirmedPeer(cell, before));
      return { retainedCell: state.cellLock, ...(peer ? { retainedPeer: peer } : {}) };
    };
    const progress = (observed: LockProgress | null, accepted: boolean): BandLockOutcome | undefined => {
      if (!before || !observed) return;
      const { left, missing } = observed;
      if (!left.lteBands) return;
      const lteChanged = !!missing?.lteBands || !sameSelection(left, left.lteBands, before.lteBands, left.supportedLte);
      const nsaChanged = !!missing?.nrNsaBands || left.nrNsaBands && !sameBands(left.nrNsaBands, before.nrNsaBands ?? null, left.supportedNrNsa);
      const nrChanged = !!missing?.nrBands || (left.nrBands && !sameSelection(left, left.nrBands, before.nrBands, left.supportedNr)) || nsaChanged;
      const stepChanged = !!missing?.modeParts || left.modeParts && before.modeParts &&
        (left.modeParts.preference !== before.modeParts.preference || left.modeParts.nrDisable !== before.modeParts.nrDisable);
      const mode = stepChanged ? target.networkMode : left.networkMode === before.networkMode ? null : left.networkMode;
      if (!lteChanged && !nrChanged && !mode) return;
      const applied = { lte: left.lteBands, nr: nrChanged ? left.nrBands : null, networkMode: mode };
      // SA and NSA share a single pending bit. Never retire it while one
      // subcommand still has the old restriction.
      const nrFree = !missing?.nrBands && !missing?.nrNsaBands && sameBands("all", left.nrBands, left.supportedNr) &&
        (left.nrNsaBands === undefined || sameBands("all", left.nrNsaBands, left.supportedNrNsa));
      const nr = nrChanged && (!open.nr || nrFree) ? intent.nr : null;
      const guardedBands = bandRestrictions(pending, {
        lte: lteChanged && !(missing?.lteBands && open.lte) ? intent.lte : null, nr, networkMode: mode,
      }, true, before);
      if (stepChanged && (left.networkMode !== target.networkMode || left.modeParts?.nrDisable !== requested.nrDisable)) {
        guardedBands.networkMode = true;
      }
      const state = withCell(driverBandLockState(applied, left, write.check), guardedBands, accepted);
      if (pending && left.resetDefaults) {
        if (lteChanged && open.lte && !missing?.lteBands && !guardedBands.lte) {
          releasedBands.lte = true;
          state.lteBands = "all";
        }
        if (nrChanged && open.nr && nrFree && !guardedBands.nr) {
          releasedBands.nr = true;
          state.nrBands = [];
        }
      }
      if (missing && state.bandReadback) state.bandReadback.unconfirmed = { ...state.bandReadback.unconfirmed, ...missing };
      if (Object.keys(guardedBands).length && !state.cellLock) state.mode = "band_lock";
      const relaxed = !Object.keys(guardedBands).length;
      return { state, guardedBands, releasedBands, saved: savedBandSetting(applied, before, true, grouped), experimental: true, ...changed, ...retainedAfterEdit(state),
        ...(relaxed ? { widensOnly: true, ...(pending && state.cellLock ? { onlyCells: true } : {}) } : {}) };
    };
    try {
      await this.#session.setBandLock(form, write.check);
    } catch (error) {
      // A later rejection never undoes a confirmed earlier change.
      const observed = await lockProgress(write.check, before, requested, () => this.#session.lockState());
      const partial = progress(observed, false);
      if (partial) ctx.partlyApplied?.(partial);
      throw error;
    }
    if (!edited) observeCells(write.check);
    edited ??= recordDriverEdit(previous, watched, write.check, ctx.observedRelease, requested);
    if (edited) {
      changed.previousChanged = true;
      pending = undefined;
      releasedBands = {};
    } else if (pending) {
      // The preflight may still have been missing the answer. Only
      // untargeted fields can confirm a previous release at this point.
      const later = delayedReleases(previous, write.check);
      if (target.lte !== null) delete later.lte;
      if (target.nr !== null) delete later.nr;
      if (target.networkMode !== null) delete later.networkMode;
      Object.assign(releasedBands, later);
      pending = bandsAfterReleases(pending, later);
    }
    const matched = write.check.readback === "match";
    if (before && (write.check.readback === "mismatch" || (widening && !matched))) {
      const changes = partialBands(write.check, before, requested);
      const partial = progress(changes, true);
      // A shared reset or numeric form can leave an unrelated selection.
      // Compare against only the changes we confirmed. An unexpected
      // third value belongs to the owner, even during an older watch.
      if (before.resetDefaults && write.check.readback === "mismatch") {
        const comparable = partial ? { ...partial.state, updatedAtIso: previous.updatedAtIso } : previous;
        const observed = recordDriverEdit(comparable, watched, write.check, ctx.observedRelease, undefined, changes?.missing);
        if (observed) return { state: observed, experimental: true, saved: null, unchanged: true, ...changed };
      }
      if (partial) return partial;
      if (ignoredBands(write.check, before, requested)) {
        const observed = edited ?? recordDriverEdit(previous, watched, write.check, ctx.observedRelease);
        return { state: observed ?? previous, experimental: true, saved: null, unchanged: true, ...changed };
      }
    }
    // A failed attempt to release the selected radio is not evidence that
    // it is now free. Keep the last target for an independent recheck at
    // the deadline. A different lock will still cancel the rollback.
    if (widening && !matched && !changed.previousChanged && previous.mode !== "unlocked") {
      const state = { ...previous, updatedAtIso: new Date().toISOString(),
        ...(previous.bandReadback ? { bandReadback: { ...previous.bandReadback } } : {}) };
      completeBandReadback(write.check, state, previous, before, requested, !!pending);
      return { state, guardedBands: pending, releasedBands, experimental: true, saved: null, widensOnly: true };
    }
    // A user may tick every supported band instead of choosing automatic.
    // Only the confirmed complete groups retire a previous restriction.
    const read = matched ? configuredBands(write.check).bandReadback : undefined;
    const actual = read?.bandForm ? requestedReleases({ ...requested, bandForm: read.bandForm }) : open;
    const confirmed: DriverBandLockRequest = {
      ...target,
      lte: actual.lte ? "all" : target.lte,
      nr: actual.nr ? "all" : target.nr,
    };
    const guardedBands = bandRestrictions(pending, confirmed, matched, before, requested);
    const relaxed = !Object.keys(guardedBands).length;
    const state = withCell(driverBandLockState(requested, before, write.check), guardedBands);
    // A watch saved by an earlier release has no per-field record. Require
    // both lists explicitly widened in that case, as before.
    const onlyCells = matched && relaxed &&
      (pending || (state.cellLock && confirmed.lte === "all" && confirmed.nr === "all"));
    // The first complete form is one change. Only a separate, later
    // release can retire part of its pre-lock settings.
    if (matched && pending) {
      if (confirmed.lte === "all") releasedBands.lte = true;
      if (confirmed.nr === "all") releasedBands.nr = true;
      if (target.networkMode === "auto") releasedBands.networkMode = true;
    }
    return { state, guardedBands, releasedBands, experimental: true, saved, ...changed, ...retainedAfterEdit(state), ...(relaxed ? { widensOnly: true } : {}), ...(onlyCells ? { onlyCells: true } : {}) };
  }

  /**
   * Band, channel and PCI, read back in the session; without a PCI, the channel alone where the
   * family's notes define that lock; with `more`, several candidate cells at once where they define that.
   */
  async lockCell(command: CellLockCommand, write: WriteContext, previous: PersistedLockState, guarded?: RollbackRequest["guardedCells"], observedRelease?: LockContext["observedRelease"]): Promise<LockOutcome> {
    if (previous.bandReadback?.unconfirmed?.fullReset || previous.bandReadback?.unconfirmed?.releases || previous.bandReadback?.unconfirmed?.listed) {
      const current = await this.#session.lockState();
      if (incompleteBandForm(previous, current)) throw new CpeControlValidationError("Cannot confirm the earlier band selection. Nothing was written.");
      const reset = confirmFullReset(previous, current, observedRelease);
      if (reset === "pending") throw new CpeControlValidationError("Cannot confirm the earlier unlock. Nothing was written.");
      if (reset) {
        previous = reset;
        guarded = undefined;
      }
    }
    try {
      return await this.#applyCellLock(command, write, previous, guarded, observedRelease);
    } catch (error) {
      if (previous.mode !== "unlocked" && write.check.endpoints.length) {
        const after = await this.#session.lockState().catch(() => null);
        const result = resolveCellReleases(previous, guarded, after, observedRelease);
        recordDriverEdit(result?.state ?? previous, result?.remaining ?? guarded, after, observedRelease);
      }
      throw error;
    }
  }

  async #applyCellLock(command: CellLockCommand, write: WriteContext, previous: PersistedLockState, guarded: RollbackRequest["guardedCells"], observedRelease: LockContext["observedRelease"]): Promise<LockOutcome> {
    const outcome = (state: PersistedLockState): LockOutcome => {
      if (write.check.readback === "mismatch") {
        const result = resolveCellReleases(previous, guarded, write.check, observedRelease);
        const prior = result?.state ?? previous;
        const edited = recordDriverEdit(prior, result?.remaining ?? guarded, write.check, observedRelease);
        return { state: edited ?? prior, experimental: true, unchanged: true, ...(edited ? { previousChanged: true } : {}) };
      }
      const changes = cellLockChanges(write.check, previous, guarded, state.cellLock!.rat, this.#session.singleCellSlot);
      Object.assign(state, cellReadback(write.check, previous));
      if (!changes.previousChanged && this.#session.independentBands && (previous.mode === "band_lock" || previous.separateBandLock)) {
        state.separateBandLock = true;
        state.lteBands = previous.lteBands;
        state.nrBands = previous.nrBands;
      }
      const releasedBands = delayedReleases(previous, write.check);
      return { state, experimental: true, ...changes, ...(Object.keys(releasedBands).length ? { releasedBands } : {}) };
    };
    if (command.more && command.more.length > 0) {
      const targets = readDriverCellLockTargets(command, ROUTER_FAMILY_FACTS[this.family]);
      if (!this.#session.setCellLocks) throw noWrite("lock several cells at once");
      await this.#session.setCellLocks(targets, write.check);
      const [first, ...rest] = targets;
      if (!first) throw noWrite("lock no cell");
      const state: PersistedLockState = {
        mode: "cell_lock",
        ...configuredBands(write.check),
        updatedAtIso: new Date().toISOString(),
        lteBands: first.rat === "LTE" ? [...new Set(targets.map((t) => t.band))] : "all",
        nrBands: first.rat === "NR" ? [...new Set(targets.map((t) => t.band))] : [],
        cellLock: { rat: first.rat, band: first.band, arfcn: first.arfcn, pci: first.pci, more: rest.map(({ band, arfcn, pci }) => ({ band, arfcn, pci })) },
      };
      return outcome(state);
    }
    const target = readDriverCellLockTarget(command, ROUTER_FAMILY_FACTS[this.family]);
    const { pci, ...channel } = target;
    if (pci !== null) await this.#session.setCellLock({ ...channel, pci }, write.check);
    else if (this.#session.setFrequencyLock) await this.#session.setFrequencyLock(channel, write.check);
    else throw noWrite("lock a channel without a PCI");
    const state: PersistedLockState = {
      mode: "cell_lock",
      ...configuredBands(write.check),
      updatedAtIso: new Date().toISOString(),
      lteBands: target.rat === "LTE" ? [target.band] : "all",
      nrBands: target.rat === "NR" ? [target.band] : [],
      cellLock: { rat: target.rat, band: target.band, arfcn: target.arfcn, pci: target.pci, ...configuredSpacing(write.check) },
    };
    return outcome(state);
  }

  /** Keep a disabled mode intact, including when a driver cannot read it.
   * Check both at the first command and at the separate mode write. */
  #unlockMode(write: WriteContext): () => boolean {
    const allowed = () => !gateRefuses(this.#ctx.device.writeAccess("networkMode"));
    if (!allowed()) return () => false;
    write.requireFeature?.("networkMode");
    return allowed;
  }

  async unlockAll(write: WriteContext, ctx?: UnlockContext): Promise<PersistedLockState> {
    if (ctx) expectCellReleases(write.check, ctx.previous, ctx.guarded);
    try {
      await this.#session.unlockAll(write.check, undefined, this.#unlockMode(write), ctx?.previous.bandReadback?.bandForm);
    } catch (error) {
      if (ctx && ctx.previous.mode !== "unlocked") await unfinishedUnlock(write.check, ctx, () => this.#session.lockState());
      throw error;
    }
    if (ctx && write.check.readback !== "match") {
      return await unfinishedUnlock(write.check, ctx);
    }
    return completedUnlock(write.check, ctx?.previous);
  }

  /** The WAN's state is the driver's own reading. */
  async rollBackLocks(request: RollbackRequest, write: WriteContext): Promise<{ outcome: WanRepairOutcome; restored: boolean }> {
    // The lock on the router now is the one that cut the connection: no form's write-back may put it back
    markRollback(write.check);
    const saved = request.restore ? bandLockOfSaved(request.restore, this.#session.groupedBandSelection === true) : null;
    const restoring = saved !== null;
    const requestedLock = request.currentLock();
    if (requestedLock.mode === "unlocked" || requestedLock.updatedAtIso !== request.lockUpdatedAtIso) {
      return { outcome: { applied: false, skipped: "lock_changed" }, restored: restoring };
    }
    const telemetry = await this.#session.telemetry();
    const skipped = request.checkIdentity?.(telemetry.model ?? unnamedModel(this.family), telemetry.ids?.imei ?? null);
    if (skipped) return { outcome: { applied: false, skipped }, restored: restoring };
    const hostChecked = request.hostChecked === true && request.checkCurrent !== undefined;
    if (telemetry.wan.connected === null && !hostChecked) {
      return { outcome: { applied: false, skipped: "check_expired" }, restored: restoring };
    }
    if (telemetry.wan.connected === true && !(hostChecked && telemetry.wan.inferred)) {
      return { outcome: { applied: false, skipped: "wan_up" }, restored: restoring };
    }
    if (telemetry.status?.airplaneMode === true) return { outcome: { applied: false, skipped: "airplane_mode" }, restored: restoring };
    if (await this.#session.data?.enabled() === false) return { outcome: { applied: false, skipped: "mobile_data_off" }, restored: restoring };
    return await checkedRollback(request, write.check, async () => {
      const earlier = request.currentLock();
      // Resolve a delayed release before deciding whether this is still a
      // mixed rollback. No setting may change until recheck validates the reading.
      const current = await this.#session.lockState();
      if (incompleteBandForm(earlier, current)) throw new RollbackExpired();
      const reset = confirmFullReset(earlier, current, request.observedRelease);
      if (reset) throw new RollbackExpired(reset === "pending" ? "check_expired" : "lock_changed");
      const resolved = resolveCellReleases(earlier, request.guardedCells, current,
        (state, cells) => request.partlyUndone?.(state, cells));
      const watched = resolved?.state ?? earlier;
      const guarded = resolved?.remaining ?? request.guardedCells;
      const released = delayedReleases(watched, current);
      const left = bandsAfterReleases(request.guardedBands?.(), released);
      const lastBandReleased = left && !Object.keys(left).length && Object.keys(released).length > 0;
      const cells = !saved && (lastBandReleased || request.kind === "cell" || (request.kind === undefined && watched.cellLock))
        ? (["LTE", "NR"] as const).filter(rat => watched.cellLock?.rat === rat || guarded?.[rat]?.rat === rat)
        : undefined;
      if (lastBandReleased && !guarded?.LTE && !guarded?.NR) {
        settleDriverLock(watched, current, request.observedRelease, true);
        throw new RollbackExpired("lock_changed");
      }
      if (cells?.length === 0) {
        if (resolved) settleDriverLock(watched, current, request.observedRelease);
        throw new RollbackExpired("lock_changed");
      }
      // A mode we cannot reset need not be present to release a lock.
      // Keep that decision even if the switch is enabled after this read.
      const preserveMode = !saved && (!!cells || gateRefuses(this.#ctx.device.writeAccess("networkMode")));
      const prior = guarded?.retained;
      const settled = [prior, guarded?.retainedPeer].filter(cell => cell !== undefined);
      let kept = false;
      const restore: DriverRestore = {
        cells,
        requireBandWrite: () => write.requireFeature?.("bandLock"),
        recheck: (state, scope) => {
          const lock = watched;
          if (request.currentLock().updatedAtIso !== request.lockUpdatedAtIso) throw new RollbackExpired("lock_changed");
          if (incompleteBandForm(lock, state)) throw new RollbackExpired();
          if (changedDriverLock(lock, state, guarded)) {
            // The owner changed a setting on the router while this watch
            // was running. Retire our target and show their actual choice
            // only with a complete pre-write reading of this same lock.
            if ((guarded || request.guardedBands?.()) && !write.check.endpoints.length &&
                !missingLockReadback(lock, state, false, guarded) && request.checkCurrent?.() !== false) {
              settleDriverLock(lock, state, request.observedRelease);
            }
            throw new RollbackExpired("lock_changed");
          }
          if (missingLockReadback(lock, state, preserveMode, guarded)) throw new RollbackExpired();
          // A band-only watch with an unreadable prior mask can use an
          // all-radio reset only if that preserves the owner's other settings.
          // Mixed watches already own both kinds of restriction.
          const owned = request.guardedBands?.();
          if (!saved && !cells && owned && !guarded?.LTE && !guarded?.NR) {
            const restricted = (bands?: number[] | "all" | null, supported?: number[] | null) => {
              if (state.expandedReset && Array.isArray(bands) && !supported?.length) throw new RollbackExpired();
              return !!bands?.length && sameBands("all", bands, supported) === false;
            };
            if ((!owned.lte && restricted(state.lteBands, state.supportedLte)) ||
                (!owned.nr && (restricted(state.nrBands, state.supportedNr) || restricted(state.nrNsaBands, state.supportedNrNsa ?? state.readOnlyNsaDefaults))) ||
                (!owned.networkMode && !preserveMode && state.networkMode && state.networkMode !== "auto")) {
              throw new PartialRollbackConflict("This router cannot clear the lock without resetting a separate radio setting.");
            }
          }
          if (settled.length && !cells) {
            if (!saved || settled.some(cell => !confirmedPeer(cell, state))) {
              throw new PartialRollbackConflict("This router cannot confirm preservation of the earlier cell during band recovery.");
            }
            if (!this.#session.independentBands || (saved.networkMode && saved.networkMode !== state.networkMode)) {
              throw new PartialRollbackConflict("This command cannot restore bands independently of an earlier cell.");
            }
          } else if (prior) {
            const peer = prior.rat === "LTE" ? state.lteCell : state.nrCell;
            if (!peer) throw new RollbackExpired();
            if (peer.locked && (!cells || cells.includes(prior.rat) || scope !== "single-radio")) {
              throw new PartialRollbackConflict("This command cannot release one cell without affecting an earlier lock.");
            }
            kept = peer.locked;
          }
        },
      };
      restore.recheck(current, "single-radio");
      if (saved) {
        const baseline = confirmedOpenLists(watched, current);
        if (released.lte || baseline.lte) saved.lte = "all";
        if (baseline.nr && saved.nr !== null) saved.nr = "all";
        if (released.nr) {
          saved.nr = null;
          delete saved.nrNsa;
        }
        if (released.networkMode) saved.networkMode = null;
      }
      const verifyOutcome = () => verifyRollbackReadback(write.check, current.supportedNrNsa !== undefined);
      let target = saved;
      try {
        if (saved) {
          try {
            // A combined form writes the whole selection. Verify the actual
            // restore target against the same options on each fresh read.
            const observedBands = watched.bandReadback?.observedBands;
            const remaining = this.#session.groupedBandSelection && current.bandForm ? { ...saved, bandForm: current.bandForm } : remainingBands(saved, current, observedBands);
            if (remaining.networkMode !== null) write.requireFeature?.("networkMode");
            await this.#session.setBandLock({ ...remaining, ...(observedBands ? { observedBands } : {}), restore }, write.check);
            verifyOutcome();
            const after = saved.nr === null ? await this.#session.lockState().catch((): DriverLockState | null => null) : null;
            const lockState = driverBandLockState(saved, after, write.check, true, observedBands);
            if (prior) {
              if (settled.some(cell => !confirmedPeer(cell, write.check))) {
                throw new PartialRollbackConflict("The router did not confirm the earlier cell after restoring the bands.");
              }
              lockState.mode = "cell_lock";
              lockState.separateBandLock = true;
              lockState.cellLock = settled.find(cell => cell.rat === watched.cellLock?.rat) ?? prior;
            }
            return { outcome: { applied: true, lockState }, restored: true };
          } catch (err) {
            // Only a form rejected before any command can fall back to unlocking.
            if (!(err instanceof CpeControlValidationError) || write.check.endpoints.length) throw err;
            if (this.#session.groupedBandSelection || settled.length || Array.isArray(saved.lte) || Array.isArray(saved.nr) || Array.isArray(saved.nrNsa) || (saved.nr === null && Array.isArray(current.nrBands)) ||
                (saved.nrNsa == null && Array.isArray(current.nrNsaBands)) || (current.networkMode && current.networkMode !== "auto" && saved.networkMode !== "auto")) {
              throw new PartialRollbackConflict("This router cannot restore the selected bands without also clearing a separate setting.");
            }
            target = null;
          }
        }
        const needsCells = expectCellReleases(write.check, watched, guarded, current);
        await this.#session.unlockAll(write.check, restore, preserveMode ? () => false : this.#unlockMode(write));
        verifyRollbackReadback(write.check, needsCells || current.supportedNrNsa !== undefined);
        const lockState = cells ? driverBandLockState(null, current, write.check, false, watched.bandReadback?.observedBands) : completedUnlock(write.check, watched);
        if (kept && prior) {
          if (!confirmedPeer(prior, write.check)) throw new PartialRollbackConflict("The router did not confirm the earlier cell after recovery.");
          lockState.mode = "cell_lock";
          lockState.cellLock = prior;
        }
        return { outcome: { applied: true, lockState }, restored: false };
      } catch (error) {
        const observed = await lockProgress(write.check, current, target, () => this.#session.lockState());
        if (observed) {
          const { left, missing } = observed;
          const lock = watched;
          const evidence = configuredBands(write.check);
          if (evidence.bandReadback) {
            // Recovering one side is not the end of the watch. Keep the
            // established baseline even if the remaining write failed.
            const known = lock.bandReadback?.observedBands;
            if (known) evidence.bandReadback.observedBands = known;
            const listed = lock.bandReadback?.unconfirmed?.listed;
            if (listed || missing) evidence.bandReadback.unconfirmed = { ...(listed ? { listed: observedLists(listed, current) } : {}), ...missing };
          }
          // Acknowledge only a locked-to-unlocked transition confirmed by
          // lockProgress. Forgetting the released target also protects a
          // subsequent manual lock of exactly the same cell.
          const remaining = { ...guarded };
          const cell = lock.cellLock;
          if (cell) remaining[cell.rat] = cell;
          if (current.lteCell?.locked && left.lteCell?.locked === false) delete remaining.LTE;
          if (current.nrCell?.locked && left.nrCell?.locked === false) delete remaining.NR;
          const next = cell && remaining[cell.rat] ? cell : remaining.LTE ?? remaining.NR ?? null;
          request.partlyUndone?.({
            ...lock, ...evidence,
            lteBands: left.lteBands ?? lock.lteBands,
            nrBands: left.nrBands === "all" ? [] : left.nrBands ?? lock.nrBands,
            mode: next ? "cell_lock" : "band_lock",
            cellLock: next,
          }, remaining);
          if (error instanceof PartialRollbackConflict && left.modeParts && current.modeParts &&
              (left.modeParts.nrDisable !== current.modeParts.nrDisable) !== (left.modeParts.preference !== current.modeParts.preference)) {
            // Just one step is verified. Only a later, separately checked
            // session can finish the other, without replaying this one.
            throw new Error("The module only confirmed one of the two network mode settings.");
          }
        }
        throw error;
      }
    });
  }

  /** A redial: the router's own command, else off and on again (connected again at the end in any case). */
  async reconnect(write: WriteContext): Promise<{ reconnecting: true; requestedAtIso: string }> {
    await redial(this.#session, write.check, this.#wait, this.#transport);
    return { reconnecting: true as const, requestedAtIso: new Date().toISOString() };
  }

  /**
   * Self-healing's redial: the WAN as the driver reads it in the session (up: nothing to do), then the
   * data switch where the router has one to read (off: someone switched it off on purpose). A session
   * that cannot read the WAN fails the repair rather than redial blind.
   */
  async autoReconnect(write: WriteContext): Promise<WanRepairOutcome> {
    if ((await this.#session.telemetry()).wan.connected === true) return { applied: false, skipped: "wan_up" };
    if ((await this.#session.data?.enabled().catch((): boolean | null => null)) === false) return { applied: false, skipped: "mobile_data_off" };
    await redial(this.#session, write.check, this.#wait, this.#transport);
    return { applied: true };
  }

  async setMobileData(enabled: boolean, write: WriteContext): Promise<{ mobileDataEnabled: boolean }> {
    if (!this.#session.data) throw noWrite("switch mobile data");
    await this.#session.data.set(enabled, write.check, this.#wait);
    return { mobileDataEnabled: enabled };
  }

  async scanNeighbors(write: WriteContext): Promise<NeighborScanSnapshot> {
    if (!this.#session.scanNeighbors) throw noWrite("have it scan for nearby cells");
    const found = driverNeighbourSnapshot(await this.#session.scanNeighbors(write.check, this.#wait), Date.now());
    settleSearch(write.check, found.totalCount);
    return found;
  }

  async setAntennaMode(mode: AntennaModeName, write: WriteContext): Promise<{ mode: AntennaModeName; rawCode: number }> {
    if (!this.#session.setAntennaMode) throw noWrite("switch the antenna");
    return { mode, rawCode: await this.#session.setAntennaMode(mode, write.check) };
  }

  async reboot(_params: { confirm: boolean }, write: WriteContext): Promise<{ rebooting: true; requestedAtIso: string }> {
    await this.#session.reboot(write.check);
    return { rebooting: true as const, requestedAtIso: new Date().toISOString() };
  }

  // No driver implements these: the gate refuses them before any session (should one get here, nothing is sent)

  setSecuritySwitches(): Promise<void> {
    return Promise.reject(noWrite("change the router's security switches"));
  }

  setWifi7(): Promise<Wifi7Outcome> {
    return Promise.reject(noWrite("change the Wi-Fi 7 settings"));
  }

  setFirewallMacFilter(): Promise<FirewallResult> {
    return Promise.reject(noWrite("edit the firewall MAC list"));
  }

  setWifiAccess(): Promise<WifiWriteResult> {
    return Promise.reject(noWrite("change the Wi-Fi MAC filter"));
  }

  manageTimeRule(): Promise<TimeRuleResult> {
    return Promise.reject(noWrite("change an internet time rule"));
  }
}

/** A driver family, before any session: its facts in `ROUTER_FAMILY_FACTS` say what it reads and writes. */
export function driverFamilyDriver(family: DriverFamily): RouterDriver {
  const facts = ROUTER_FAMILY_FACTS[family];
  return {
    family,
    hasVerifiedModel: false,
    writes: (feature: WriteFeature) => familyWritesAnywhere(family, feature),
    reads(section: SessionlessRead, device: DeviceAccess): boolean {
      if (isLanSection(section) || section === "settings" || section === "accessControl" || section === "endpoints") return false;
      // A family whose notes define no device list, SMS interface or cellular setting gets no request for it
      if (section === "topology") return facts.reads.includes("topology");
      // By the form of the interface this router has, once it is known (NRadio's first generation has no SMS)
      if (section === "sms") return familyCapabilities(family, device.variant).reads.includes("smsRead");
      return CELLULAR_WRITE_FEATURES.some((feature) => familyWritesAnywhere(family, feature));
    },
    keepsSmsReadState: facts.smsReadState === "fengsui",
    ...(facts.fiveGMode ? { checkNetworkMode: (mode: NetworkMode) => checkFiveGMode(family, mode) } : {}),
    // Numbers, NR only where the family locks NR, a mode the family offers; checked again in the session
    checkBandLock(command: BandLockCommand) {
      readDriverBandLockTarget(command, facts);
    },
    checkCellLock(command: CellLockCommand) {
      if (command.more && command.more.length > 0) readDriverCellLockTargets(command, facts);
      else readDriverCellLockTarget(command, facts);
    },
  };
}

/** A 5G mode with a network mode: only a family that keeps the two apart, and only with the automatic mode. */
function checkFiveGMode(family: DriverFamily, mode: NetworkMode): void {
  if (!ROUTER_FAMILY_FACTS[family].fiveGMode) throw new CpeControlValidationError("This router has no 5G mode apart from its network mode: leave fiveGMode out");
  if (mode !== "auto") throw new CpeControlValidationError("The 5G mode is set only with the automatic network mode; nothing was written");
}

/** A write this router's form of the family's interface has no way to do (the gate's last line). */
function noWrite(what: string): CpeControlValidationError {
  return new CpeControlValidationError(`This router's interface gives FengSui no way to ${what}; nothing was sent to it`);
}

/** A wait on a timer alone (a session no client opened: nothing cuts it short). */
const timerSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A request sent once however often it is asked for; in a session a client opened, one the session owes the router. */
function owedOnce(transport: LanHttp | null, send: () => Promise<void>): () => Promise<void> {
  if (transport) return transport.owe(send);
  let sent: Promise<void> | null = null;
  return () => (sent ??= send());
}

/**
 * Redial with the router's own command, or switch data off and on again. The connect is sent in any
 * case, also when the disconnect failed, and also when the session is cut short between the two (its
 * deadline, a stop): then the session's end sends it before the logout (`LanHttp.owe`). A redial never
 * leaves the router disconnected on purpose. Each command goes out once; the polls that follow tell
 * whether a new connection came up.
 */
async function redial(session: DriverSession, check: WriteCheck, wait: DriverWait, transport: LanHttp | null): Promise<void> {
  const data = session.data;
  if (!data) throw noWrite("redial");
  if (data.redial) {
    await data.redial(check);
  } else {
    // Owed before the disconnect goes out: if the session is cut short in between, its end sends the connect
    const connect = owedOnce(transport, () => data.set(true, check, wait));
    try {
      await data.set(false, check, wait);
    } finally {
      await connect();
    }
  }
  settleRestart(check);
}

/**
 * What the rollback writes back after a band lock: the LTE bands read before it, and the NR bands and
 * the network mode where the lock changes them. `null` (every lock is taken off instead) when the LTE
 * bands were unread or every setting was unrestricted. A saved "all" for LTE still matters
 * when another band selection or network mode must survive an automatic recovery.
 */
function savedBandSetting(target: DriverBandLockRequest, before: DriverLockState | null, partial = false, grouped = false): SavedBandSetting | null {
  if (!before?.lteBands || (!grouped && !before.lteBands.length)) return null;
  // Only an actual automatic setting may expand with the capability
  // table. If firmware returned a list, restore that list verbatim.
  const mask = (bands: number[] | "all", offered?: number[]) => {
    const chosen = bands === "all" && before.explicitBands && offered?.length ? offered : bands;
    return chosen === "all" ? "all" : bandsToHex(chosen, { zero: "0" });
  };
  if (before.lteBands === "all" && !before.explicitBands && !partial && before.supportedNrNsa === undefined &&
      !Array.isArray(before.nrBands) && !Array.isArray(before.nrNsaBands) &&
      (!before.networkMode || before.networkMode === "auto") && target.networkMode === null) return null;
  const saved: SavedBandSetting = { lteMask: mask(before.lteBands, before.bandForm?.lte) };
  if (target.nr !== null && !(target.nr === "all" && before.lteOnlyBands)) {
    const nr = before.nrBands;
    if (nr === null || (!grouped && !nr.length)) return null;
    saved.nrMask = mask(nr, before.bandForm?.nrSa);
    if (before.supportedNrNsa !== undefined) {
      const nsa = before.nrNsaBands;
      if (!nsa || (!grouped && !nsa.length)) return null;
      saved.nrNsaMask = mask(nsa, before.bandForm?.nrNsa);
    }
  }
  if (target.networkMode !== null) {
    if (before.networkMode === null) return null;
    saved.networkMode = before.networkMode;
    if (before.modeParts?.nrDisable != null) saved.nrDisable = before.modeParts.nrDisable;
  }
  return saved;
}

/** Track requested restrictions only. Omitted fields belong to the previous
 * watch or the original owner. Only a confirmed release retires a target. */
function bandRestrictions(prior: GuardedBands | undefined, target: DriverBandLockRequest, confirmed: boolean, before?: DriverLockState | null, form?: DriverBandLockTarget): GuardedBands {
  const remaining = { ...prior };
  // Re-submitting the owner's current limited list creates no new
  // restriction. An earlier unproven target still belongs to the watch.
  const unchanged = {
    // A numeric zWRT selection over an automatic sentinel is a change.
    // The factory list in this same session may be truncated.
    lte: target.lte && before && sameSelection(before, target.lte, before.lteBands, before.supportedLte),
    nr: target.nr && before && sameSelection(before, form?.nr ?? target.nr, before.nrBands, before.supportedNr) &&
      (before.supportedNrNsa === undefined || sameBands(form?.nrNsa ?? target.nr, before.nrNsaBands ?? null, before.supportedNrNsa)),
    networkMode: before && target.networkMode === before.networkMode,
  };
  for (const key of ["lte", "nr", "networkMode"] as const) {
    const value = target[key];
    if (value === null) continue;
    if (value === "all" || value === "auto") {
      if (confirmed) delete remaining[key];
    } else if (!unchanged[key]) remaining[key] = true;
  }
  return remaining;
}

/** Independent forms can skip fields a previous step already restored. A
 * combined form still receives its LTE value and can keep the current NR list. */
function remainingBands(saved: DriverBandLockTarget, current: DriverLockState | null, observed?: DriverBandLockTarget["observedBands"]): DriverBandLockTarget {
  if (!current) return saved;
  const keepLte = matchesBandTarget(current, saved.lte, current.lteBands, current.supportedLte, observed?.lte) === true;
  const keepNr = saved.nr !== null && matchesBandTarget(current, saved.nr, current.nrBands, current.supportedNr, observed?.nr) === true;
  const nsa = saved.nrNsa;
  const keepNsa = nsa != null && sameBands(nsa, current.nrNsaBands ?? null, current.supportedNrNsa) === true;
  return { lte: saved.lte, keepLte, nr: keepNr ? null : saved.nr,
    ...(nsa === undefined ? {} : { nrNsa: keepNsa ? null : nsa }),
    ...(saved.nrDisable === undefined ? {} : { nrDisable: saved.nrDisable }),
    networkMode: current.networkMode === saved.networkMode &&
      (saved.nrDisable === undefined || current.modeParts?.nrDisable === saved.nrDisable) ? null : saved.networkMode };
}

/** Decode zero masks only on a form that supports explicit empty groups. */
function bandLockOfSaved(saved: SavedBandSetting, grouped: boolean): DriverBandLockTarget | null {
  if (saved.lteMask === null) throw new CpeControlValidationError("This router cannot restore NR on its own.");
  const lte = saved.lteMask === "all" ? "all" : hexToBands(saved.lteMask);
  if (lte === null || (!grouped && !lte.length)) return null;
  let nr: number[] | "all" | null = null;
  if (saved.nrMask !== undefined) {
    nr = saved.nrMask === "all" ? "all" : hexToBands(saved.nrMask);
    if (nr === null || (!grouped && !nr.length)) return null;
  }
  const result: DriverBandLockTarget = { lte, nr, networkMode: saved.networkMode ?? null,
    ...(saved.nrDisable === undefined ? {} : { nrDisable: saved.nrDisable }) };
  if (saved.nrNsaMask !== undefined) {
    const nsa = saved.nrNsaMask === "all" ? "all" : hexToBands(saved.nrNsaMask);
    if (nr === null || nsa === null || (!grouped && !nsa.length)) return null;
    result.nrNsa = nsa;
  }
  return result;
}

/** A cell release has no band target. Keep the bands the module actually reported,
 * never the serving cell's band. The separate NSA list is not a shared 5G setting. */
function driverBandLockState(
  target: DriverBandLockTarget | null, before: DriverLockState | null, check: WriteCheck,
  restored = false, observed?: DriverBandLockTarget["observedBands"]
): PersistedLockState {
  const evidence = configuredBands(check);
  // A restore ends this watch. It does not erase bands we have seen
  // on this router that are missing from the current defaults.
  if (observed && evidence.bandReadback?.resetDefaults) evidence.bandReadback.observedBands = observed;
  const automatic = !target || ((target.keepLte || target.lte === "all") && (target.nr === null || target.nr === "all"));
  const expanded = !!evidence.bandReadback?.resetDefaults && check.readback === "match" && (restored || automatic);
  const read = expanded && evidence.bandReadback ? confirmedBandLists(evidence.bandReadback, observed) : evidence.bandReadback;
  // A grouped form can translate a set covering every offered band to
  // automatic. Until confirmed, either submitted 5G group may restrict it.
  const grouped = read && (expanded || (read.bandForm && check.readback === "match"));
  const lte = (grouped ? read.lteBands : target?.lte) ?? read?.lteBands ?? before?.lteBands ?? "all";
  const nr = (grouped ? read.nrBands : target?.nr) ?? read?.nrBands ?? before?.nrBands ?? "all";
  const state = genericLockState(lte === "all" ? "all" : [...lte], nr === "all" ? [] : [...nr]);
  if (Array.isArray(read?.nrNsaBands) || Array.isArray(read?.nrBands) ||
      (!grouped && (Array.isArray(target?.nrNsa) || (target?.nrNsa !== undefined && Array.isArray(target.nr)))) ||
      (target?.networkMode && target.networkMode !== "auto")) state.mode = "band_lock";
  return { ...state, ...evidence };
}
