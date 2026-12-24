import { LocalNicknames } from "./local-nicknames.ts";
import type { NicknameUpdate } from "./device-nickname.ts";
import type { LanSection, LanSettings } from "./lan-settings.ts";
import { EventEmitter } from "node:events";
import { type AccessControlSnapshot, type FirewallJournal, firewallNotes } from "./access-control.ts";
import type { CellularSettingsSnapshot } from "./cellular.ts";
import type { GlobalTelemetrySnapshot, NeighborScanSnapshot, RouterSettingsSnapshot, TerminalTopologySnapshot } from "./cpe-domain.ts";
import { type DeviceProbeResult, keepAnswers } from "./device-profile.ts";
import type { ControlAction, ReadSection } from "./features.ts";
import type { DiscoveredEndpoint } from "./endpoint-discovery.ts";
import { ListenerFailureLog } from "./listener-failures.ts";
import { type RouterBackend, SessionBackend } from "./router-backend.ts";
import type { SchedulerPriority } from "./router-contract.ts";
import type { HistoryCategory, HistoryPolicy } from "./history-retention.ts";
import type { TimeSeriesStore } from "./timeseries-store.ts";
import type { RouterFamily } from "./router-family.ts";
import type { ControlAuditEvent, MutexSessionScheduler } from "./scheduler.ts";
import type { EncryptedStateStore } from "./state-store.ts";
import { reportedWan } from "./router-status.ts";
import {
  type LinkSample, type RedialStatus, REDIAL_SHOWN_MS, type SettingValue, type SettingWrite, type WatchedSetting,
  acceptedRedial, acceptedWrite, disturbRedial, observeRedial, observeSetting, settingWriteOver, settleRedial, storedRedial, storedWrites,
} from "./write-effect.ts";
import type {
  TimeSeriesQueryParams,
  TimeSeriesQueryResult,
  TimeSeriesRingBuffer,
} from "./timeseries.ts";

export interface SpeedTickPayload {
  unreportedRates?: ("download" | "upload")[];
  tsMs: number;
  tsIso: string;
  downloadBps: number;
  uploadBps: number;
  downloadRateFormatted: string;
  uploadRateFormatted: string;
}

export interface CpeMonitorOptions {
  scheduler: MutexSessionScheduler;
  stateStore: EncryptedStateStore;
  timeseries: TimeSeriesRingBuffer;
  pollIntervalMs?: number;
  neighborScanIntervalMs?: number;
  stateFlushIntervalMs?: number;
  /** Piggyback `GET /api/sms/sms-count` on every telemetry session (SMS change detection). */
  smsCountersEnabled?: boolean;
  /** Where a listener that throws is reported (the daemon's log; absent: nowhere). */
  log?: (line: string) => void;
  /**
   * The time series' own file (`timeseries.json`). Absent, the series is kept in `state.json` as it
   * was before it had a file of its own.
   */
  timeseriesStore?: TimeSeriesStore | null;
  /** The monotonic clock the poll's backoff goes by, in ms (tests set it); `performance.now()` by default. */
  monotonicNow?: () => number;
}

/** The longest gap between background polls while the router is unreachable (it backs off to this from the poll interval). */
export const UNREACHABLE_POLL_MAX_GAP_MS = 30_000;

/** A setting's write the router accepted, and what its own session read of it, if anything. */
export interface SettingWriteNote {
  setting: WatchedSetting;
  requested: SettingValue;
  before: SettingValue | null;
  observed?: SettingValue;
  /** The session's read-back brought nothing. */
  missedRead?: "failed";
  /** The session's read-back differed, without saying what it read. */
  mismatch?: true;
}

/**
 * Writes that can take the mobile connection down themselves, or start its timer over (clearing the
 * traffic counters does): what follows one is not put down to a redial before it.
 */
const LINK_ACTIONS: ReadonlySet<string> = new Set<ControlAction>([
  "set_mobile_data", "set_network_mode", "scan_operators", "select_operator", "set_sim_slot", "set_apn", "enter_sim_pin", "set_airplane_mode",
  "lock_band", "lock_cell", "unlock_rf_locks", "auto_unlock_rf_locks", "set_antenna_mode", "reboot_cpe", "reset_traffic",
  "auto_restore_sim_slot", "auto_restore_network_mode", "auto_restore_operator", "auto_restore_apn", "scan_neighbors",
]);

/** The value a settings read has for a followed setting. */
function settingIn(snap: RouterSettingsSnapshot, setting: WatchedSetting): SettingValue {
  return setting === "antennaMode" ? snap.antenna.mode : setting === "mobileDataEnabled" ? snap.mobileDataEnabled : snap.wifi7[setting];
}

/** What a poll says of the mobile connection; an inferred state, or a timer at 0, says nothing. */
function linkSampleOf(snap: GlobalTelemetrySnapshot): LinkSample {
  const code = reportedWan(snap.device);
  const wan = code === "901" ? "up" : code === "" ? "unknown" : "down";
  const seconds = snap.unavailable?.includes("traffic") ? 0 : snap.traffic.sessionConnectTimeSec;
  return { atMs: snap.capturedAtMs, wan, sessionStartMs: wan === "up" && seconds > 0 ? snap.capturedAtMs - seconds * 1000 : null };
}

export interface RefreshOptions {
  /** Skip the Layer-2 quiet window and the single-flight join (explicit read-after-write). */
  ignoreCooldown?: boolean;
  /** Telemetry only: answer with the last snapshot instead when it was read less than this many ms ago. */
  reuseWithinMs?: number;
}

/**
 * The shortest gap between two telemetry sessions someone asks for (the console's refresh, an agent's
 * `telemetry` tool with `refresh`): one asked for sooner gets the snapshot just read, as fresh as a new
 * session would make it, rather than another login and its dozen requests.
 */
export const ON_DEMAND_REFRESH_MIN_GAP_MS = 2000;

/** Failed identifications in a row after which catching up waits for the next start or connection test. */
const MAX_IDENTIFY_FAILURES = 3;

/**
 * Read side of FengSui: background polling, single-flight refreshes and cached snapshots.
 *
 * - Every refresh is one read session through the backend (`RouterBackend`), in the same snapshot
 *   shapes on every brand; a section the router's brand does not document is skipped without a
 *   session); concurrent callers of the same refresh join the in-flight
 *   promise (Single-Flight Request Coalescing).
 * - Telemetry feeds the time-series ring buffer and emits `speed` + `telemetry`; sweeps emit
 *   `neighbors` / `topology` / `access-control`; settings reads emit `settings`.
 * - Snapshots live in the encrypted state store so a restart can serve the last known values. They
 *   always hold the plain values: a token's masking applies per response (src/redact.ts).
 */
export class CpeMonitor extends EventEmitter {
  readonly scheduler: MutexSessionScheduler;
  readonly stateStore: EncryptedStateStore;
  readonly nicknames: LocalNicknames;
  readonly timeseries: TimeSeriesRingBuffer;
  readonly pollIntervalMs: number;
  readonly neighborScanIntervalMs: number;
  readonly stateFlushIntervalMs: number;
  readonly smsCountersEnabled: boolean;

  /** When the router's connection timer was last started over by clearing its counters (0: not in this run). */
  #timerResetAtMs = 0;
  #initialized = false;
  #running = false;
  #inflightTelemetry: Promise<GlobalTelemetrySnapshot | null> | null = null;
  #inflightNeighbors: Promise<NeighborScanSnapshot | null> | null = null;
  #inflightTopology: Promise<TerminalTopologySnapshot | null> | null = null;
  #inflightSettings: Promise<RouterSettingsSnapshot | null> | null = null;
  /** The firewall list being read again after a settings read found its switches changed; null once it is in. */
  #listAfterSwitch: Promise<AccessControlSnapshot | null> | null = null;
  #inflightAccessControl: Promise<AccessControlSnapshot | null> | null = null;
  #inflightCellular: Promise<CellularSettingsSnapshot | null> | null = null;
  /** The cellular settings last read, for the brand they were read on (kept in memory: read when the console asks). */
  #cellular: { family: RouterFamily; snapshot: CellularSettingsSnapshot } | null = null;
  #inflightIdentify: Promise<DeviceProbeResult | null> | null = null;
  /** The identification asked for at start has not got in yet: it runs right after the next read that does. */
  #identifyPending = false;
  #identifyFailures = 0;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #slowScanTimer: ReturnType<typeof setInterval> | null = null;
  #flushTimer: ReturnType<typeof setInterval> | null = null;
  readonly #now: () => number;
  /** Background polls in a row that left the router unreachable, and when the next one may start (monotonic ms). */
  #unreachablePolls = 0;
  #nextPollAtMs = 0;
  /** When the last telemetry snapshot was read (monotonic ms), for `reuseWithinMs`. */
  #telemetryReadAtMs: number | null = null;

  /** The backend of the router's family: every read goes through it, whatever the brand. */
  readonly #backend: RouterBackend;
  readonly #listenerFailures: ListenerFailureLog;
  readonly #timeseriesStore: TimeSeriesStore | null;
  #legacyStatePending = false;
  /** The latest accepted write of each followed setting, with its place among the writes (a read that began before it says nothing of it). */
  readonly #settingWrites = new Map<WatchedSetting, { write: SettingWrite; order: number }>();
  #writeOrder = 0;
  /** The settings read a snapshot comes from, for one that only had its write records or a read-back folded in. */
  readonly #settingsRead = new WeakMap<RouterSettingsSnapshot, RouterSettingsSnapshot>();
  #redial: RedialStatus | null = null;

  constructor(options: CpeMonitorOptions) {
    super();
    this.scheduler = options.scheduler;
    this.stateStore = options.stateStore;
    this.nicknames = new LocalNicknames(options.scheduler);
    this.timeseries = options.timeseries;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.neighborScanIntervalMs = options.neighborScanIntervalMs ?? 60000;
    this.stateFlushIntervalMs = options.stateFlushIntervalMs ?? 10 * 60 * 1000;
    this.smsCountersEnabled = options.smsCountersEnabled === true;
    this.#now = options.monotonicNow ?? (() => performance.now());
    this.#backend = new SessionBackend(options.scheduler);
    this.#listenerFailures = new ListenerFailureLog("monitor", options.log ?? (() => undefined));
    this.#timeseriesStore = options.timeseriesStore ?? null;
    // Aggregate counts only. No actor, detail text, phone number or address crosses into history.
    const journal = this.timeseries.journal;
    this.scheduler.on("read:finished", (ok: boolean) => {
      const now = Date.now();
      journal.event("reads", now);
      if (ok) journal.event("readOK", now);
    });
    this.scheduler.on("session:yielded", () => {
      journal.event("yields", Date.now());
      this.#noteOtherSession();
    });
    this.scheduler.on("alert", () => journal.event("alerts", Date.now()));
    this.scheduler.on("control:audit", ({ outcome, action, actor }: ControlAuditEvent) => {
      // A failed one may have reached the router all the same
      if (this.#redial && outcome !== "refused" && LINK_ACTIONS.has(action)) this.#redial = disturbRedial(this.#redial);
      if (action === "reset_traffic" && outcome !== "refused") this.#timerResetAtMs = Date.now();
      if (outcome !== "applied") return;
      const at = Date.now();
      journal.event("writes", at);
      if (action === "reset_traffic" || action === "set_sim_slot" || action === "auto_restore_sim_slot") journal.resetTrafficBaseline();
      if (action === "reconnect_cellular" || action === "auto_reconnect_cellular") journal.event("redials", at);
      if (actor.channel === "self-heal") journal.event("heals", at);
    });
    // A poll or a write saw another model than the stored identification: the router was replaced
    this.scheduler.on("device:changed", () => {
      this.#identifyPending = true;
      this.#identifyFailures = 0;
    });
    for (const event of ["connection:changed", "device:changed"]) {
      this.scheduler.on(event, () => {
        // An identification or a write may precede the new router's first poll.
        // None of them can use the previous router's identity, settings or devices.
        this.timeseries.journal.resetContinuity();
        this.#cellular = null;
        this.#telemetryReadAtMs = null;
        this.#settingWrites.clear();
        this.#redial = null;
        this.#timerResetAtMs = 0;
        this.stateStore.update({
          latestTelemetry: null, latestTopology: null, latestNeighbors: null, latestSettings: null, latestAccessControl: null, pendingFirewall: null,
        });
      });
    }
    // A write (applied, refused or failed) or another router can change what is reported: the next refresh asked for reads it
    for (const event of ["control:audit", "connection:changed"]) {
      this.scheduler.on(event, () => {
        this.#telemetryReadAtMs = null;
      });
    }
  }

  /** Load encrypted state (via the scheduler) and restore the time-series rings (idempotent). */
  init(): void {
    if (this.#initialized) return;
    this.scheduler.init();
    const state = this.stateStore.getState();
    // Its own file first; an earlier version kept the series in state.json, read once from there
    if (this.#timeseriesStore?.restoreSeries) this.#timeseriesStore.restoreSeries(this.timeseries, state.timeseries);
    else this.timeseries.restoreSnapshot(this.#timeseriesStore?.load() ?? state.timeseries);
    // Before v1.0.1, REDACT_SENSITIVE_IN_API masked snapshots at capture time, topology included
    // (with look-alike names and MACs). Serve nothing until the next sweep rather than serve those.
    if (state.latestTelemetry?.device.sensitiveRedacted) {
      this.stateStore.update({ latestTelemetry: null, latestTopology: null });
    }
    this.#restoreFollowed();
    this.#initialized = true;
  }

  /**
   * What an earlier run was still following goes on: its next reading comes after those writes. A record
   * that is not in the known shape counts as none. Settings without the mark of a read come from a
   * version that stored values it had only asked for: they wait to be read again.
   */
  #restoreFollowed(): void {
    const { latestSettings, latestTelemetry } = this.stateStore.getState();
    if (latestSettings && latestSettings.fromRead !== true) {
      this.stateStore.update({ latestSettings: null });
    } else if (latestSettings) {
      const writes = storedWrites(latestSettings.writes);
      for (const write of writes) this.#settingWrites.set(write.setting, { write, order: 0 });
      const { writes: stored, ...read } = latestSettings;
      if (stored !== undefined) this.stateStore.update({ latestSettings: writes.length > 0 ? { ...read, writes } : read });
    }
    if (latestTelemetry?.redial === undefined) return;
    this.#redial = storedRedial(latestTelemetry.redial);
    if (this.#redial) return;
    const { redial: _broken, ...rest } = latestTelemetry;
    this.stateStore.update({ latestTelemetry: rest });
  }

  /** Start the 5 s telemetry poll, the slow neighbor/topology sweep and periodic encrypted flushes. */
  start(): void {
    this.init();
    this.scheduler.markRunning(true);
    if (this.#running) return;
    this.#running = true;

    void this.timeseries.countStored(() => !this.#running);
    // Immediate non-blocking seed sweep
    void this.refreshTelemetry().catch(() => undefined);
    this.#sweep("topology", () => this.refreshTopology());
    this.#sweep("accessControl", () => this.refreshAccessControl());

    this.#pollTimer = setInterval(() => this.#backgroundPoll(), this.pollIntervalMs);
    this.#pollTimer.unref?.();

    this.#slowScanTimer = setInterval(() => {
      this.#sweep("neighbors", () => this.refreshNeighbors());
      this.#sweep("topology", () => this.refreshTopology());
      this.#sweep("accessControl", () => this.refreshAccessControl());
    }, this.neighborScanIntervalMs);
    this.#slowScanTimer.unref?.();

    this.#flushTimer = setInterval(() => {
      void this.flushTimeseries().catch(() => undefined);
      void this.stateStore.flushAsync().catch(() => undefined);
    }, this.stateFlushIntervalMs);
    this.#flushTimer.unref?.();
  }

  /**
   * One tick of the background poll. While the router is unreachable (rebooting, unplugged) the polls back off
   * from the second failure on (one lost poll is followed by the next at the normal interval), doubling the gap up to 30 s, so a router that is starting up is not asked every few seconds; the first poll
   * that reaches it, or any read someone asks for, brings the normal interval back. The offline alert goes by the
   * connection's state, which stays unreachable meanwhile, so it fires as before.
   */
  #backgroundPoll(): void {
    if (this.scheduler.getStatus().mode !== "cpe_unreachable") {
      this.#unreachablePolls = 0;
    } else if (this.#unreachablePolls > 0 && this.#now() < this.#nextPollAtMs - this.pollIntervalMs / 2) {
      return;
    }
    void this.refreshTelemetry()
      .catch(() => undefined)
      .then(() => {
        if (this.scheduler.getStatus().mode !== "cpe_unreachable") {
          this.#unreachablePolls = 0;
          return;
        }
        this.#unreachablePolls++;
        const gapMs = Math.max(this.pollIntervalMs, Math.min(this.pollIntervalMs * 2 ** Math.min(this.#unreachablePolls - 1, 3), UNREACHABLE_POLL_MAX_GAP_MS));
        this.#nextPollAtMs = this.#now() + gapMs;
      });
  }

  /** A background read, left out for a section this model does not provide (a refresh someone asks for still tries). */
  #sweep(section: ReadSection, refresh: () => Promise<unknown>): void {
    if (this.scheduler.device.skips(section)) return;
    void refresh().catch(() => undefined);
  }

  /** Stop the timers and stage the time-series snapshot; `MutexSessionScheduler.stop()` flushes it. */
  stop(): void {
    this.#running = false;
    this.scheduler.markRunning(false);
    for (const timer of [this.#pollTimer, this.#slowScanTimer, this.#flushTimer]) {
      if (timer) clearInterval(timer);
    }
    this.#pollTimer = null;
    this.#slowScanTimer = null;
    this.#flushTimer = null;
    // Without a file of its own the series goes with state.json, which the scheduler's stop() flushes
    if (this.#initialized && !this.#timeseriesStore) {
      this.stateStore.update({ timeseries: this.timeseries.toSnapshot() });
    }
  }

  async changeHistory(policy: HistoryPolicy, forget: readonly HistoryCategory[]): Promise<void> {
    if (!this.#initialized || !this.#timeseriesStore?.changePolicy) throw new Error("The history store is not ready");
    // Finish migrating the old copy before committing an erasure. A failed
    // state rewrite must be retried even if the in-memory copy is already null.
    if (this.#legacyStatePending || this.stateStore.getState().timeseries !== null) await this.flushTimeseries();
    await this.#timeseriesStore.changePolicy(this.timeseries, policy, forget);
    this.#safeEmit("history:changed", { clearLive: forget.includes("traffic") });
  }

  /**
   * Save the time series: to its own file (`timeseries.json`), compressed and off the main thread
   * where it can be, else into `state.json` for its next save. Nothing before `init()`, so an empty
   * series never replaces a saved one.
   */
  async flushTimeseries(): Promise<void> {
    if (!this.#initialized) return;
    const store = this.#timeseriesStore;
    if (!store) {
      this.stateStore.update({ timeseries: this.timeseries.toSnapshot() });
      return;
    }
    if (store.saveSeries) await store.saveSeries(this.timeseries);
    else await store.save(() => this.timeseries.toSnapshot());
    // A concurrent periodic state save may already have serialized the old
    // snapshot. Queue the rewrite only after the standalone history is durable.
    if (this.stateStore.getState().timeseries !== null) {
      this.stateStore.update({ timeseries: null });
      this.#legacyStatePending = true;
    }
    if (this.#legacyStatePending) {
      await this.stateStore.flushAsync();
      this.#legacyStatePending = false;
    }
  }

  getCachedTelemetry(): GlobalTelemetrySnapshot | null {
    const latest = this.stateStore.getState().latestTelemetry;
    // With no poll getting through, only the time that passed ends the watch on a redial
    if (!latest || this.#redial?.effect !== "watching") return latest;
    const settled = settleRedial(this.#redial, Date.now());
    if (settled === this.#redial) return latest;
    this.#redial = settled;
    const next = { ...latest, redial: settled };
    this.stateStore.update({ latestTelemetry: next });
    return next;
  }

  getCachedNeighbors(): NeighborScanSnapshot | null {
    return this.stateStore.getState().latestNeighbors;
  }

  getCachedTopology(): TerminalTopologySnapshot | null {
    return this.stateStore.getState().latestTopology;
  }

  getCachedSettings(): RouterSettingsSnapshot | null {
    return this.stateStore.getState().latestSettings;
  }

  /** A failed secondary read must invalidate the old switches everywhere.
   * Keep a newer snapshot if another request has already supplied one. */
  invalidateSettings(expected: RouterSettingsSnapshot | null): void {
    const current = this.getCachedSettings();
    if (this.#readOf(current) !== this.#readOf(expected)) return;
    this.stateStore.update({ latestSettings: null });
    this.#safeEmit("settings:invalidated", {});
  }

  /** A skipped sweep may return a cached result. Once a new observation
   * arrives, no fallback on another section can refer to the previous one.
   * Keep the local audit trail, never the old router's editable lists. */
  #alignObservation(revision: string | undefined, source: "settings" | "access" | "topology"): void {
    if (!revision) return;
    const { latestSettings, latestTopology, latestAccessControl } = this.stateStore.getState();
    if (source !== "settings" && latestSettings && latestSettings.routerRevision !== revision) this.invalidateSettings(latestSettings);
    if (source !== "topology" && latestTopology && latestTopology.routerRevision !== revision) this.stateStore.update({ latestTopology: null });
    if (source !== "access" && latestAccessControl && latestAccessControl.routerRevision !== revision) {
      const { firewallHistory, firewallNotes } = latestAccessControl;
      this.stateStore.update({ latestAccessControl: null, pendingFirewall: firewallHistory
        ? { firewallHistory, ...(firewallNotes && { firewallNotes }) } : null });
    }
  }

  getCachedAccessControl(): AccessControlSnapshot | null {
    return this.stateStore.getState().latestAccessControl;
  }

  /** The cellular settings last read from the router in use (`null`: none read, or read on another brand's router). */
  getCachedCellular(): CellularSettingsSnapshot | null {
    return this.#cellular !== null && this.#cellular.family === this.scheduler.getFamily() ? this.#cellular.snapshot : null;
  }

  /**
   * The last identification and capability probe, `null` before the first one. A router whose polls
   * name no model (`unnamedModel`) may name its product and firmware there: both are shown with it.
   */
  getDeviceProbe(): DeviceProbeResult | null {
    const { deviceProbe, latestTelemetry } = this.stateStore.getState();
    const polled = latestTelemetry?.device;
    if (!deviceProbe || !polled || polled.deviceName || !(polled.marketingName || polled.softwareVersion)) return deviceProbe;
    const { identity } = deviceProbe;
    return { ...deviceProbe, identity: { ...identity, marketingName: identity.marketingName ?? (polled.marketingName || null), softwareVersion: identity.softwareVersion ?? (polled.softwareVersion || null) } };
  }

  /**
   * Identify the router and probe its capabilities in one low-priority read session (the listed GETs
   * of `DEVICE_PROBE_PATHS`). Run once when the daemon starts, never from the polls. Like every read
   * it is skipped (`null`) while a person uses the router's page or the breaker is latched; then, or
   * when it fails, it stays owed and runs right after the next read that gets in, ahead of the reads
   * still queued, until it succeeds or fails three times in a row. Waiting for that read sends nothing.
   */
  identifyDevice(): Promise<DeviceProbeResult | null> {
    this.#identifyPending = true;
    this.#identifyFailures = 0;
    return this.#identify("low");
  }

  #identify(priority: SchedulerPriority): Promise<DeviceProbeResult | null> {
    // Each family's backend knows how its routers say who they are
    this.#inflightIdentify ??= this.#backend
      .identify(priority)
      .then(
        async (probe) => {
          if (probe) await this.recordDeviceProbe(probe);
          return probe;
        },
        (err: unknown) => {
          this.#identifyFailures += 1;
          if (this.#identifyFailures >= MAX_IDENTIFY_FAILURES) this.#identifyPending = false;
          throw err;
        }
      )
      .finally(() => {
        this.#inflightIdentify = null;
      });
    return this.#inflightIdentify;
  }

  /** A read got in: an identification still owed since the start goes next. */
  #catchUpIdentification(): void {
    if (this.#identifyPending && this.#inflightIdentify === null) void this.#identify("high").catch(() => undefined);
  }

  /**
   * Keep a probe (also the one a console connection test of this router made) and persist it at once.
   * Endpoints that gave no answer this time keep the last one of the same build. They are not asked
   * again by themselves: a router that never answers one would hold the admin slot for up to 70 s more
   * at every start, and what is stored cannot tell it from one that was busy once.
   */
  async recordDeviceProbe(found: DeviceProbeResult): Promise<void> {
    const probe = keepAnswers(found, this.stateStore.getState().deviceProbe);
    this.scheduler.noteIdentification(probe);
    this.#identifyPending = false;
    this.#identifyFailures = 0;
    this.stateStore.update({ deviceProbe: probe });
    // The seed sweep ran before identification knew whether to read this list. One catch-up,
    // including on a firewall-only model that did not answer the initial Wi-Fi read.
    const state = this.scheduler.device.writeState("firewallMacFilter");
    if (this.#running && (state === "enabled" || state === "verified" || state === "disabled") && this.getCachedAccessControl()?.firewallMacFilter === undefined) {
      void this.refreshAccessControl().catch(() => undefined);
    }
    await this.stateStore.flushAsync().catch(() => undefined);
  }

  queryTimeSeries(params: TimeSeriesQueryParams): TimeSeriesQueryResult {
    return this.timeseries.query(params);
  }

  /** For requests: a range that reaches old parts on disk does not hold up the polls. */
  readTimeSeries(params: TimeSeriesQueryParams): Promise<TimeSeriesQueryResult> {
    return this.timeseries.queryInTurns(params);
  }

  /** Coalesced high-frequency telemetry refresh (`5s` default poll + manual/MCP triggers). */
  refreshTelemetry(opts: RefreshOptions = {}): Promise<GlobalTelemetrySnapshot | null> {
    if (opts.reuseWithinMs !== undefined && !opts.ignoreCooldown && this.#telemetryReadAtMs !== null && this.#now() - this.#telemetryReadAtMs < opts.reuseWithinMs) {
      const cached = this.getCachedTelemetry();
      if (cached) return Promise.resolve(cached);
    }
    return this.#coalesce(
      opts,
      () => this.#inflightTelemetry,
      (p) => {
        this.#inflightTelemetry = p;
      },
      () => this.#backend.readTelemetry({ ignoreCooldown: opts.ignoreCooldown, smsCounters: this.smsCountersEnabled, pollIntervalMs: this.pollIntervalMs }),
      (snap) => {
        // Before anyone hears of the snapshot: a write it prompts (self-heal) goes by this model
        this.scheduler.noteRouterModel(snap.device.deviceName, snap.device.softwareVersion, snap.device.sensitiveRedacted ? "" : snap.device.imei);
        this.#followRedial(snap);
        this.stateStore.update({ latestTelemetry: snap });
        this.#telemetryReadAtMs = this.#now();
        // A router without rates can still supply signal or temperature, never a made-up zero.
        const hasRates = !snap.unavailable?.includes("traffic") && snap.traffic.unreportedRates?.length !== 2;
        this.timeseries.recordTelemetry(snap, this.pollIntervalMs);
        if (!hasRates) {
          this.#safeEmit("telemetry", snap);
          return;
        }
        const speedTick: SpeedTickPayload = {
          ...(snap.traffic.unreportedRates && { unreportedRates: snap.traffic.unreportedRates }),
          tsMs: snap.capturedAtMs,
          tsIso: snap.capturedAtIso,
          downloadBps: snap.traffic.downloadBps,
          uploadBps: snap.traffic.uploadBps,
          downloadRateFormatted: snap.traffic.downloadRateFormatted,
          uploadRateFormatted: snap.traffic.uploadRateFormatted,
        };
        this.#safeEmit("speed", speedTick);
        this.#safeEmit("telemetry", snap);
      }
    );
  }

  /** Coalesced 4G/5G neighbor cell scan (each family's own list). */
  refreshNeighbors(opts: RefreshOptions = {}): Promise<NeighborScanSnapshot | null> {
    return this.#coalesce(
      opts,
      () => this.#inflightNeighbors,
      (p) => {
        this.#inflightNeighbors = p;
      },
      () => this.#backend.readNeighbors({ ignoreCooldown: opts.ignoreCooldown }),
      (snap) => this.keepNeighbors(snap)
    );
  }

  /** Keep a list of nearby cells as the latest one and tell the console: a sweep's, or the router's own scan's. */
  keepNeighbors(snap: NeighborScanSnapshot): void {
    this.stateStore.update({ latestNeighbors: snap });
    this.timeseries.journal.neighbors(snap);
    this.#safeEmit("neighbors", snap);
  }

  /** Coalesced sweep of the devices connected to the router (LAN and Wi-Fi). */
  refreshTopology(opts: RefreshOptions = {}): Promise<TerminalTopologySnapshot | null> {
    return this.#coalesce(
      opts,
      () => this.#inflightTopology,
      (p) => {
        this.#inflightTopology = p;
      },
      () => this.nicknames.read(() => this.#backend.readTopology({ ignoreCooldown: opts.ignoreCooldown })),
      (snap) => {
        this.#alignObservation(snap.routerRevision, "topology");
        this.stateStore.update({ latestTopology: snap });
        this.timeseries.journal.topology(snap, this.neighborScanIntervalMs);
        this.#safeEmit("topology", snap);
      }
    );
  }

  /** Coalesced router security, Wi-Fi 7 MLO, antenna, and mobile-data settings read. */
  refreshSettings(opts: RefreshOptions = {}): Promise<RouterSettingsSnapshot | null> {
    // The writes this read comes after: all accepted by the time it is in its session (else, that it never was)
    let after = this.#writeOrder;
    const onSession = (): void => {
      after = this.#writeOrder;
    };
    return this.#coalesce(
      opts,
      () => this.#inflightSettings,
      (p) => {
        this.#inflightSettings = p;
      },
      async () => {
        const snap = await this.#backend.readSettings({ ignoreCooldown: opts.ignoreCooldown, onSession }).catch((err: unknown) => {
          this.#noteMissedRead("failed", after);
          throw err;
        });
        if (!snap) this.#noteMissedRead("skipped", after);
        return snap;
      },
      async (snap) => {
        snap.fromRead = true;
        this.#judgeSettingWrites(snap, after);
        this.#alignObservation(snap.routerRevision, "settings");
        this.stateStore.update({ latestSettings: snap });
        // The list revision includes these switches. Retire a stale list
        // before any concurrent Wi-Fi patch can give it a newer timestamp.
        const cached = this.getCachedAccessControl()?.firewallMacFilter;
        const changed = cached && (cached.mainSwitch !== snap.firewall.mainSwitch || cached.macFilterSwitch !== snap.firewall.macFilterSwitch);
        if (changed) this.patchCachedAccessControl({ firewallMacFilter: null });
        this.#safeEmit("settings", snap);
        // A reading just before this one may have retired the list and be reading it again (a switch write
        // re-reads the settings itself, and somebody else's read can come in ahead of that): these settings
        // are answered with that list too, not with a list still unknown
        const again = changed ? this.refreshAccessControl({ ignoreCooldown: true }).catch(() => null) : this.#listAfterSwitch;
        if (!again) return;
        this.#listAfterSwitch = again;
        await again;
        if (this.#listAfterSwitch === again) this.#listAfterSwitch = null;
      }
    );
  }

  /** On demand only. In particular, never persist a read of router logs. */
  readLanSettings(section: LanSection): Promise<LanSettings | null> {
    return this.#backend.readLanSettings(section);
  }

  /** Coalesced read of the Wi-Fi MAC filter and the internet time rules (low priority). */
  refreshAccessControl(opts: RefreshOptions = {}): Promise<AccessControlSnapshot | null> {
    return this.#coalesce(
      opts,
      () => this.#inflightAccessControl,
      (p) => {
        this.#inflightAccessControl = p;
      },
      async () => {
        const snap = await this.#backend.readAccessControl({ ignoreCooldown: opts.ignoreCooldown });
        const journal = this.getFirewallJournal();
        if (!snap || !journal.firewallHistory) return snap;
        const table = snap.firewallMacFilter ?? this.getCachedAccessControl()?.firewallMacFilter;
        return { ...snap, firewallHistory: journal.firewallHistory, firewallNotes: firewallNotes(table, journal) };
      },
      (snap) => {
        this.#alignObservation(snap.routerRevision, "access");
        this.stateStore.update({ latestAccessControl: snap, pendingFirewall: null });
        this.#safeEmit("access-control", snap);
      }
    );
  }

  /**
   * Coalesced read of the cellular settings (network mode, SIM slots, operator selection, access
   * point, data limit): one session when the console or a tool asks, never from the polls.
   */
  refreshCellular(opts: RefreshOptions = {}): Promise<CellularSettingsSnapshot | null> {
    const family = this.scheduler.getFamily();
    return this.#coalesce(
      opts,
      () => this.#inflightCellular,
      (p) => {
        this.#inflightCellular = p;
      },
      () => this.#backend.readCellular({ ignoreCooldown: opts.ignoreCooldown }),
      (snap) => {
        this.#cellular = { family, snapshot: snap };
      }
    );
  }

  /**
   * An agent's read-only look at endpoints FengSui does not read yet (`probe_router_endpoints`): one
   * low-priority session, GETs only. `null`: no session (someone on the router's page, the breaker, or
   * a router whose interface this discovery does not speak).
   */
  probeEndpoints(paths: ReadonlyArray<string>): Promise<DiscoveredEndpoint[] | null> {
    return this.#backend.probeEndpoints(paths);
  }

  /**
   * Fold the roaming switch a write read back into the cellular settings last read, where that read
   * reports the switch at all: the next `GET /api/cellular` then shows it without another session.
   * Only the switch was read, so only its time moves: the rest stays as old as it was.
   */
  patchCachedCellularRoaming(dataRoaming: boolean): void {
    const cached = this.getCachedCellular();
    if (!cached || cached.dataRoaming === null || !this.#cellular) return;
    this.#cellular = { ...this.#cellular, snapshot: { ...cached, dataRoaming, readAtMs: { ...cached.readAtMs, dataRoaming: Date.now() } } };
  }

  getFirewallJournal(): FirewallJournal {
    const { latestAccessControl, pendingFirewall } = this.stateStore.getState();
    return latestAccessControl ?? pendingFirewall ?? {};
  }

  /** Update only the selected host, retaining the time and other observations of the last sweep. */
  patchCachedNickname(revision: string, patch: NonNullable<NicknameUpdate["patch"]>): void {
    const current = this.getCachedTopology();
    if (!current?.hosts.some(host => host.nickname?.revision === revision)) return;
    const hosts = current.hosts.map(host => {
      if (host.nickname?.revision !== revision) return host;
      const updated = { ...host, ...patch };
      if (patch.routerDisplayName === undefined) delete updated.routerDisplayName;
      return updated;
    });
    const next = { ...current, hosts };
    this.stateStore.update({ latestTopology: next });
    this.#safeEmit("topology", next);
  }

  /**
   * Fold an access-control write's read-back into the cached snapshot and push it over SSE. Returns
   * `false` when nothing is cached yet, so the caller can run a full read instead. `unread`: the write
   * may not have been read back, so its part keeps the time of its earlier reading.
   */
  patchCachedAccessControl(patch: Partial<Pick<AccessControlSnapshot, "wifiMacFilter" | "wifiUnavailable" | "timeRules" | "firewallMacFilter" | "firewallHistory" | "firewallNotes">>, unread = false): boolean {
    const current = this.stateStore.getState().latestAccessControl;
    if (!current) {
      if (patch.firewallHistory && patch.firewallNotes) {
        this.stateStore.update({ pendingFirewall: { firewallHistory: patch.firewallHistory, firewallNotes: patch.firewallNotes } });
      }
      return false;
    }
    const nowMs = Date.now();
    const next: AccessControlSnapshot = { ...current, ...patch, capturedAtMs: nowMs, capturedAtIso: new Date(nowMs).toISOString() };
    if (!next.wifiUnavailable) delete next.wifiUnavailable;
    // The parts this patch leaves alone were not read again: each keeps its own time
    const all = current.capturedAtMs;
    const was = current.readAtMs ?? { wifi: all, timeRules: all, firewall: all };
    const at = (folded: boolean, earlier: number | undefined): number | undefined => (folded && !unread ? nowMs : earlier);
    const wifi = next.wifiUnavailable ? undefined : at(patch.wifiMacFilter !== undefined, was.wifi);
    const timeRules = at(patch.timeRules !== undefined, was.timeRules);
    const firewall = next.firewallMacFilter ? at(patch.firewallMacFilter !== undefined, was.firewall) : undefined;
    next.readAtMs = { ...(wifi === undefined ? {} : { wifi }), ...(timeRules === undefined ? {} : { timeRules }), ...(firewall === undefined ? {} : { firewall }) };
    this.stateStore.update({ latestAccessControl: next });
    this.#safeEmit("access-control", next);
    return true;
  }

  /**
   * Remember settings writes the router accepted, and push the cached snapshot with their records over
   * SSE. `measured` folds in only what the write's own session read from the router: the values asked
   * for never take the place of a reading. Capture times keep marking the last full read, and nothing
   * is pushed while no settings have been read (the records then go with the first read).
   */
  noteSettingWrites(notes: ReadonlyArray<SettingWriteNote>, measured: (current: RouterSettingsSnapshot) => Partial<RouterSettingsSnapshot>): SettingWrite[] {
    const nowMs = Date.now();
    const order = ++this.#writeOrder;
    const writes = notes.map((note) => {
      let write = acceptedWrite(note.setting, note.requested, note.before, nowMs);
      if (note.observed !== undefined) write = observeSetting(write, note.observed, nowMs);
      else if (note.mismatch) write = { ...write, state: "differs" };
      else if (note.missedRead) write = { ...write, missedRead: note.missedRead };
      this.#settingWrites.set(note.setting, { write, order });
      return write;
    });
    const current = this.getCachedSettings();
    if (current) this.#publishSettingWrites({ ...current, ...measured(current) });
    return writes;
  }

  /** The read a cached snapshot comes from (itself, unless something was folded into it since). */
  #readOf(snap: RouterSettingsSnapshot | null): RouterSettingsSnapshot | null {
    return snap && (this.#settingsRead.get(snap) ?? snap);
  }

  #writeRecords(): SettingWrite[] {
    return [...this.#settingWrites.values()].map(({ write }) => write);
  }

  /** The cached settings with the records as they are now, pushed over SSE. */
  #publishSettingWrites(base: RouterSettingsSnapshot | null = this.getCachedSettings()): void {
    const cached = this.getCachedSettings();
    if (!base || !cached) return;
    const next: RouterSettingsSnapshot = { ...base, writes: this.#writeRecords() };
    this.#settingsRead.set(next, this.#readOf(cached)!);
    this.stateStore.update({ latestSettings: next });
    this.#safeEmit("settings", next);
  }

  /** Judge each write by a new settings read, but only the writes accepted before it began (`after`). */
  #judgeSettingWrites(snap: RouterSettingsSnapshot, after: number): void {
    for (const [setting, entry] of this.#settingWrites) {
      if (entry.order > after) continue;
      if (settingWriteOver(entry.write, snap.capturedAtMs)) this.#settingWrites.delete(setting);
      else entry.write = observeSetting(entry.write, settingIn(snap, setting), snap.capturedAtMs);
    }
    if (this.#settingWrites.size > 0) snap.writes = this.#writeRecords();
  }

  /** A settings read brought nothing: the writes it came after stay as they were judged, and say so. */
  #noteMissedRead(how: "failed" | "skipped", after: number): void {
    let changed = false;
    for (const entry of this.#settingWrites.values()) {
      if (entry.order > after || entry.write.missedRead === how) continue;
      entry.write = { ...entry.write, missedRead: how };
      changed = true;
    }
    if (changed) this.#publishSettingWrites();
  }

  /** Someone else is logged in to the router: a write nobody has read back yet may not be the only change. */
  #noteOtherSession(): void {
    let changed = false;
    for (const entry of this.#settingWrites.values()) {
      if (entry.write.state !== "unread" || entry.write.otherSession) continue;
      entry.write = { ...entry.write, otherSession: true };
      changed = true;
    }
    if (changed) this.#publishSettingWrites();
  }

  /**
   * A redial the router accepted: from here on the regular polls say what they see of it (nothing is
   * read for it). The cached telemetry carries it at once, without a push: it is still the old reading.
   */
  noteRedial(source: RedialStatus["source"], requestedAtMs: number): RedialStatus {
    const latest = this.stateStore.getState().latestTelemetry;
    const before = latest && linkSampleOf(latest);
    // The counters were cleared since that poll: the timer runs from then, not from when the connection began
    if (before?.wan === "up" && this.#timerResetAtMs > before.atMs) before.sessionStartMs = this.#timerResetAtMs;
    const redial = acceptedRedial(source, requestedAtMs, before);
    this.#redial = redial;
    if (latest) this.stateStore.update({ latestTelemetry: { ...latest, redial } });
    return redial;
  }

  /** Add to a poll what it and those before it say of the last redial. */
  #followRedial(snap: GlobalTelemetrySnapshot): void {
    if (!this.#redial) return;
    if (snap.capturedAtMs - this.#redial.requestedAtMs > REDIAL_SHOWN_MS) {
      this.#redial = null;
      return;
    }
    this.#redial = observeRedial(this.#redial, linkSampleOf(snap));
    snap.redial = this.#redial;
  }

  #coalesce<T>(
    opts: RefreshOptions,
    getInflight: () => Promise<T | null> | null,
    setInflight: (promise: Promise<T | null> | null) => void,
    /** One read session through the scheduler; `null`: nothing to keep (skipped, or a section this model does not provide). */
    read: () => Promise<T | null>,
    onFresh: (value: T) => void | Promise<void>
  ): Promise<T | null> {
    const inflight = getInflight();
    if (inflight && !opts.ignoreCooldown) return inflight;

    const promise: Promise<T | null> = read()
      .then(async (value) => {
        if (value === null) return null;
        await onFresh(value);
        this.#catchUpIdentification();
        return value;
      })
      .finally(() => {
        if (getInflight() === promise) setInflight(null);
      });

    if (!opts.ignoreCooldown) setInflight(promise);
    return promise;
  }

  #safeEmit(event: string, payload: unknown): void {
    // Each listener on its own: a failing one (e.g. a disconnected SSE client) must never break polling, nor keep
    // the snapshot from the listeners after it (self-healing, the SMS counters). Raw listeners keep `once` working.
    for (const listener of this.rawListeners(event)) {
      try {
        Reflect.apply(listener, this, [payload]);
      } catch (listenerErr) {
        // Isolated: the other listeners still get the snapshot, and the log says which one failed
        this.#listenerFailures.report(event, listenerErr);
      }
    }
  }
}
