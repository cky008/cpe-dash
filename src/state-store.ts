import { type LocalNickname, restoreLocalNicknames } from "./device-nickname.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import { type AccessTimerState, restoreAccessTimers } from "./access-timer-state.ts";
import type { AccessControlSnapshot, FirewallJournal } from "./access-control.ts";
import { LINK_CHANGE_KINDS, type LinkChange, type LinkChangeKind, isLinkChange } from "./cellular.ts";
import { type ConnectionPauseRecord, isPauseRecord } from "./connection-pause.ts";
import { onlyCellTargets, releaseComplete, remainingBandTargets } from "./cpe-domain.ts";
import type {
  GlobalTelemetrySnapshot,
  NeighborScanSnapshot,
  PersistedLockState,
  GuardedBands,
  GuardedCells,
  RouterSettingsSnapshot,
  TerminalTopologySnapshot,
} from "./cpe-domain.ts";
import { type KnownWriteForm, MAX_KNOWN_FORMS, type ReadRecord, type WriteResultRecord, isKnownWriteForm, isReadRecord, isWriteResultRecord } from "./device-access.ts";
import { type DeviceProbeResult, type LoginScheme, isDeviceProbeResult } from "./device-profile.ts";
import { AtomicFileWriter, StorageCipher, assertKnownDataFormat } from "./encrypted-file.ts";
import type { SerializedTimeSeriesSnapshot } from "./timeseries.ts";
import type { CircuitBreakerState } from "./types.ts";

export interface AlertEventRecord {
  id: string;
  tsIso: string;
  severity: "info" | "warning" | "critical";
  code: string;
  messageZh: string;
  messageEn: string;
}

export interface PersistedRuntimeState {
  schemaVersion: 1;
  savedAtIso: string;
  circuitBreaker: CircuitBreakerState;
  lockState: PersistedLockState;
  latestTelemetry: GlobalTelemetrySnapshot | null;
  latestNeighbors: NeighborScanSnapshot | null;
  latestTopology: TerminalTopologySnapshot | null;
  latestSettings: RouterSettingsSnapshot | null;
  accessTimers: AccessTimerState;
  localNicknames: LocalNickname[];
  /** Connection/model hashes that have supplied a hardware identifier, even if a later poll omitted it. */
  identifiedRouters: string[];
  latestAccessControl: AccessControlSnapshot | null;
  /** A verified write may arrive before the first full access snapshot. */
  pendingFirewall: FirewallJournal | null;
  recentAlerts: AlertEventRecord[];
  timeseries: SerializedTimeSeriesSnapshot | null;
  /** The unverified model / firmware build `FIRMWARE_UNVERIFIED` was raised for (once per build). */
  firmwareNotice: { fingerprint: string; notifiedAtIso: string } | null;
  /** The last identification and capability probe (daemon start, or the console's connection test). */
  deviceProbe: DeviceProbeResult | null;
  /**
   * How the router in use logs in, as a background session or a saved connection last found it (a
   * SCRAM router then never gets a legacy password). A console test that is not saved never changes
   * it; state written before it existed falls back to the stored identification.
   */
  knownLoginScheme: LoginScheme | null;
  /** The router has signed its encryption key at a login (CPE_REQUIRE_ECC_SIGNATURE then requires it). */
  eccSigned: boolean;
  /** What a model nobody verified answered per read section (it decides which cards and tools show). */
  deviceReads: ReadRecord | null;
  /** The last generic writes on a model nobody verified (endpoints, codes, read-backs; never a value). */
  genericWrites: WriteResultRecord[];
  /** Per model, the written form that took for a write with several on record, tried first the next time. */
  knownWriteForms: KnownWriteForm[];
  /**
   * The WAN redials self-heal spent in the last 24 h and the backoff of the outage it is in, so a
   * restart (a deploy, a crash loop) neither refills the day's budget nor shortens the next wait.
   */
  selfHealReconnect: SelfHealReconnectState | null;
  /** Connection and modem for pending repairs and the owner's intentional disconnection. */
  selfHealTarget: SelfHealTarget | null;
  /**
   * The lock self-heal's rollback watches (by the lock's `updatedAtIso`) and whether that watch has
   * ended (the WAN proved the lock, or it was rolled back or given up), so a restart neither drops an
   * open watch past its deadline nor re-arms a lock the WAN already proved.
   */
  selfHealLockWatch: SelfHealLockWatchState | null;
  /**
   * The cellular settings self-heal watches after a change that can cut the WAN (SIM slot, network
   * mode, operator selection, access point), with the value each is put back to: only the open ones,
   * so a restart carries on with them. An access point is kept as the router's own id for it, never
   * its credentials.
   */
  selfHealLinkWatches: SelfHealLinkWatchState[];
  /**
   * The pause of the connection its owner asked for (FengSui settings → Router), with its end: a restart
   * carries on with it to that same end, neither sooner nor longer (`null`: not paused).
   */
  connectionPause: ConnectionPauseRecord | null;
}

export interface SelfHealLinkWatchState {
  kind: LinkChangeKind;
  /** What the setting is put back to (`null`: no value was read before the change). */
  change: LinkChange | null;
  armedAtMs: number;
}

function isLinkWatchState(value: unknown): value is SelfHealLinkWatchState {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const kind = record["kind"];
  if (typeof kind !== "string" || !(LINK_CHANGE_KINDS as ReadonlyArray<string>).includes(kind)) return false;
  if (typeof record["armedAtMs"] !== "number" || !Number.isFinite(record["armedAtMs"])) return false;
  const change = record["change"];
  return change === null || (isLinkChange(change) && change.kind === kind);
}

export interface SelfHealReconnectState {
  reconnectsMs: number[];
  nextReconnectAtMs: number;
  backoffIndex: number;
}

/** Local digests only. An absent identifier may be learned later but never silently downgraded. */
export interface SelfHealTarget {
  connection: string;
  model?: string;
  hardware?: string;
  disconnected?: { data: boolean; flight: boolean };
}

export interface SelfHealLockWatchState {
  /** Second cell still in place after both radios proved online. Never a release target. */
  settledPeer?: NonNullable<PersistedLockState["cellLock"]>;
  guardedBands?: GuardedBands;
  guardedCells?: GuardedCells;
  lockUpdatedAtIso: string;
  settled: boolean;
  /**
   * The lock went to a router nobody verified: watched for 3 minutes whatever the rollback setting
   * says (absent in a record of a version before 1.9.0: no such watch).
   */
  guard?: boolean;
  /** With `guard`: the LTE mask read before the lock. A null mask with a saved NR mask restores NR alone. */
  restoreLteMask?: string | null;
  /**
   * With `restoreLteMask`: the NR bands (`"all"` or a hexadecimal mask) and the network mode from right
   * before the lock, where it changed them (absent: the lock left them alone, or a record of 1.9.0).
   */
  restoreNrMask?: string;
  restoreNrNsaMask?: string;
  restoreNetworkMode?: string;
  restoreNrDisable?: 0 | 1 | 2;
  /** With `guard`: the kind of lock watched (absent in a record before it was kept: told by the lock state). */
  kind?: "band" | "cell";
}

/** Apply positive release evidence to the persisted watch before the next
 * command. When the last band is gone the saved masks are no longer ours. */
export function narrowedWatch(watch: SelfHealLockWatchState, state: PersistedLockState, guardedCells: GuardedCells): SelfHealLockWatchState {
  const bands = remainingBandTargets(watch.guardedBands, state);
  if (releaseComplete(state, guardedCells, watch.kind, bands)) {
    const peer = [guardedCells.retained, guardedCells.retainedPeer].find(cell => cell && cell.rat !== state.cellLock?.rat);
    return { lockUpdatedAtIso: state.updatedAtIso, settled: true, ...(state.cellLock && peer ? { settledPeer: peer } : {}) };
  }
  if (onlyCellTargets(bands, guardedCells)) {
    return { lockUpdatedAtIso: state.updatedAtIso, guard: true, kind: "cell", settled: false, guardedCells };
  }
  return { ...watch, guardedCells, ...(bands ? { guardedBands: bands } : {}) };
}

/** Numeric opening candidates are possible rollback baselines for a
 * single watch. A later command starts with the owner's current bands. */
export function lockForNextCommand(lock: PersistedLockState, watch: SelfHealLockWatchState | null): PersistedLockState {
  const prior = lock.bandReadback;
  if (!prior?.unconfirmed?.listed || (watch?.guard && !watch.settled && watch.lockUpdatedAtIso === lock.updatedAtIso)) return lock;
  const pending = { ...prior.unconfirmed };
  delete pending.listed;
  const read = { ...prior };
  if (Object.keys(pending).length) read.unconfirmed = pending;
  else delete read.unconfirmed;
  return { ...lock, bandReadback: read };
}

/** Never carry a target into another watch, even if the router still reports the same cell. */
export function guardedCellsFor(watch: SelfHealLockWatchState | null, at: string): GuardedCells | undefined {
  return watch?.guard === true && !watch.settled && watch.lockUpdatedAtIso === at ? watch.guardedCells : undefined;
}

/** How many of the newest write results the state keeps whatever they wrote (the device report shows them). */
export const MAX_GENERIC_WRITES = 20;

/**
 * The write results the state keeps, oldest first: the newest `MAX_GENERIC_WRITES`, and before them the
 * latest of each feature on the router written last. A run that changes every feature and puts it back
 * is longer than twenty writes, and the device report judges a feature by its latest write: without
 * this, the features written first would read as never tried (#71). At most one more per write feature.
 */
export function keptWrites<T extends Pick<WriteResultRecord, "feature" | "model">>(records: ReadonlyArray<T>): T[] {
  const model = records.at(-1)?.model;
  const latest = new Map<string, T>();
  for (const record of records) if (record.model === model) latest.set(record.feature, record);
  const newest = records.length - MAX_GENERIC_WRITES;
  return records.filter((record, i) => i >= newest || latest.get(record.feature) === record);
}

export const MAX_IDENTIFIED_ROUTERS = 512;

function identifiedRouters(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const key of value) {
    if (typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) keys.add(key);
    if (keys.size >= MAX_IDENTIFIED_ROUTERS) break;
  }
  return [...keys];
}

function createDefaultState(): PersistedRuntimeState {
  return {
    schemaVersion: 1,
    savedAtIso: new Date().toISOString(),
    circuitBreaker: {
      tripped: false,
      code: null,
      reason: null,
      trippedAtIso: null,
      remainCount: null,
      waitTime: null,
      passwordFingerprintHex: null,
    },
    lockState: {
      mode: "unlocked",
      updatedAtIso: new Date().toISOString(),
      lteBands: "all",
      nrBands: [],
      cellLock: null,
    },
    latestTelemetry: null,
    latestNeighbors: null,
    latestTopology: null,
    latestSettings: null,
    accessTimers: { jobs: [], starts: [] },
    localNicknames: [],
    identifiedRouters: [],
    latestAccessControl: null,
    pendingFirewall: null,
    recentAlerts: [],
    timeseries: null,
    firmwareNotice: null,
    deviceProbe: null,
    knownLoginScheme: null,
    eccSigned: false,
    deviceReads: null,
    genericWrites: [],
    knownWriteForms: [],
    selfHealReconnect: null,
    selfHealTarget: null,
    selfHealLockWatch: null,
    selfHealLinkWatches: [],
    connectionPause: null,
  };
}

const KNOWN_LOGIN_SCHEMES: ReadonlySet<unknown> = new Set<LoginScheme>(["scram", "sha256", "sha256-unsalted", "base64"]);

/**
 * Fill device fields added after a snapshot was persisted (identifiers came with Phase 3), so the
 * cached snapshot served before the first poll still matches `GlobalTelemetrySnapshot`.
 */
function upgradeTelemetry(snapshot: GlobalTelemetrySnapshot | null): GlobalTelemetrySnapshot | null {
  if (!snapshot?.device) return snapshot;
  const device: Partial<GlobalTelemetrySnapshot["device"]> = snapshot.device;
  const rf: Partial<GlobalTelemetrySnapshot["rf"]> = snapshot.rf;
  const thermal: Partial<GlobalTelemetrySnapshot["thermal"]> = snapshot.thermal;
  const stored: Partial<GlobalTelemetrySnapshot> = snapshot;
  return {
    ...snapshot,
    device: {
      ...snapshot.device,
      imei: device.imei ?? "",
      imsi: device.imsi ?? "",
      msisdn: device.msisdn ?? "",
      macAddress: device.macAddress ?? "",
      iccid: device.iccid ?? "",
      sensitiveRedacted: device.sensitiveRedacted ?? false,
    },
    // Readings added in v1.9.0 (the router status, temperature sensors, 3G, RRC and QCI)
    rf: { ...snapshot.rf, wcdma: rf.wcdma ?? null, rrcConnected: rf.rrcConnected ?? null, qci: rf.qci ?? null, ulMimoLayers: rf.ulMimoLayers ?? null },
    thermal: { ...snapshot.thermal, sensors: thermal.sensors ?? [] },
    status: stored.status ?? null,
  };
}

/**
 * Encrypted, crash-safe, NAS-hibernation-friendly state persistence store (`0600` AES-256-GCM).
 *
 * - Serializes async disk writes (`fs.promises.open` + `sync()` + atomic `rename`) so disk spin-up never
 *   stalls SSE streams or holds open an ephemeral CPE session.
 * - Gracefully recovers if `DATA_ENCRYPTION_KEY` / `CPE_PASSWORD` was rotated (renames unreadable file to
 *   `*.unreadable-<ts>` instead of crash-looping).
 */
/** Snapshots saved before `isLocalDevice` existed read it as `false`. */
function upgradeTopology(snapshot: TerminalTopologySnapshot | null): TerminalTopologySnapshot | null {
  if (!snapshot || !Array.isArray(snapshot.hosts)) return snapshot;
  return { ...snapshot, hosts: snapshot.hosts.map((host) => ({ ...host, isLocalDevice: host.isLocalDevice === true })) };
}

export class EncryptedStateStore {
  readonly filePath: string;
  #cipher: StorageCipher;
  #state: PersistedRuntimeState;
  #writer: AtomicFileWriter;
  #savingProposal: Promise<void> | null = null;

  /** Throws on an empty key: runtime state (WAN IPs, locks, breaker) is never written unencrypted. */
  constructor(opts: { filePath: string; encryptionKey: string }) {
    this.filePath = opts.filePath;
    this.#cipher = new StorageCipher(opts.encryptionKey);
    this.#state = createDefaultState();
    this.#writer = new AtomicFileWriter(opts.filePath);
  }

  /**
   * Load persisted state at startup; archives unreadable files safely if key rotated.
   */
  load(): PersistedRuntimeState {
    if (!fs.existsSync(this.filePath)) {
      return this.#state;
    }
    const loaded = this.#cipher.readJsonFileOrQuarantine<Partial<PersistedRuntimeState>>(this.filePath);
    assertKnownDataFormat(this.filePath, loaded?.schemaVersion, 1);
    if (!loaded) {
      this.#state = createDefaultState();
    } else if (loaded.schemaVersion === 1) {
      this.#state = {
        ...createDefaultState(),
        ...loaded,
        latestTelemetry: upgradeTelemetry(loaded.latestTelemetry ?? null),
        accessTimers: restoreAccessTimers(loaded.accessTimers),
        localNicknames: restoreLocalNicknames(loaded.localNicknames),
        identifiedRouters: identifiedRouters(loaded.identifiedRouters),
        latestTopology: upgradeTopology(loaded.latestTopology ?? null),
        deviceProbe: isDeviceProbeResult(loaded.deviceProbe) ? loaded.deviceProbe : null,
        knownLoginScheme: KNOWN_LOGIN_SCHEMES.has(loaded.knownLoginScheme) ? (loaded.knownLoginScheme ?? null) : null,
        eccSigned: loaded.eccSigned === true,
        deviceReads: isReadRecord(loaded.deviceReads) ? loaded.deviceReads : null,
        genericWrites: Array.isArray(loaded.genericWrites) ? keptWrites(loaded.genericWrites.filter(isWriteResultRecord)) : [],
        knownWriteForms: Array.isArray(loaded.knownWriteForms) ? loaded.knownWriteForms.filter(isKnownWriteForm).slice(-MAX_KNOWN_FORMS) : [],
        recentAlerts: Array.isArray(loaded.recentAlerts) ? loaded.recentAlerts.slice(-100) : [],
        selfHealLinkWatches: Array.isArray(loaded.selfHealLinkWatches) ? loaded.selfHealLinkWatches.filter(isLinkWatchState).slice(-LINK_CHANGE_KINDS.length) : [],
        connectionPause: isPauseRecord(loaded.connectionPause) ? loaded.connectionPause : null,
      };
    }
    return this.#state;
  }

  rotateEncryptionKey(newKey: string): void {
    this.#cipher = new StorageCipher(newKey);
  }

  getState(): Readonly<PersistedRuntimeState> {
    return this.#state;
  }

  update(patch: Partial<Omit<PersistedRuntimeState, "schemaVersion" | "savedAtIso">>): void {
    this.#state = {
      ...this.#state,
      ...patch,
      savedAtIso: new Date().toISOString(),
    };
  }

  appendAlert(alert: Omit<AlertEventRecord, "id" | "tsIso">): AlertEventRecord {
    const record: AlertEventRecord = {
      id: crypto.randomUUID(),
      tsIso: new Date().toISOString(),
      ...alert,
    };
    const next = [...this.#state.recentAlerts, record];
    if (next.length > 100) {
      next.splice(0, next.length - 100);
    }
    this.#state = {
      ...this.#state,
      recentAlerts: next,
      savedAtIso: record.tsIso,
    };
    return record;
  }

  /**
   * Enqueue an asynchronous crash-safe atomic write (`0600` + `fsync` + `rename`). The state is read
   * when the write starts, so saves asked for while one runs become one write of the newest state.
   */
  flushAsync(accessTimers?: AccessTimerState): Promise<void> {
    return this.#saveProposal(accessTimers ? { accessTimers } : undefined);
  }

  saveNicknames(localNicknames: LocalNickname[]): Promise<void> {
    return this.#saveProposal({ localNicknames });
  }

  async #saveProposal(proposal?: Pick<PersistedRuntimeState, "accessTimers"> | Pick<PersistedRuntimeState, "localNicknames">): Promise<void> {
    // A proposed schedule or nickname is private to one write. Ordinary
    // saves must neither replace its serializer nor commit it on failure.
    while (this.#savingProposal) await this.#savingProposal.catch(() => undefined);
    const write = this.#writer.write(() => this.#cipher.serializeJson({
      ...this.#state, ...proposal, savedAtIso: new Date().toISOString(),
    }));
    if (!proposal) return write;
    this.#savingProposal = write;
    try {
      await write;
      this.update(proposal);
    } finally { this.#savingProposal = null; }
  }
}
