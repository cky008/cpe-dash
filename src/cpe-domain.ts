import type { RedialStatus, SettingWrite } from "./write-effect.ts";
import { accessHosts } from "./access-state.ts";
import type { NicknameOption } from "./device-nickname.ts";
import net from "node:net";
import { CpeControlValidationError } from "./control-error.ts";
import { type BandInput, H168_383_LTE_BANDS, parseBandNumber } from "./rf-bounds.ts";
import type { RouterStatusSnapshot, TemperatureSensor } from "./router-status.ts";
import { CpeAnswerFormatError, CpeApiError, CpeEncryptionUnavailableError } from "./session-errors.ts";
import type { DriverBandForm, DriverModeParts, DriverNetworkMode } from "./protocols/readings.ts";
import type { SmsCounters } from "./sms/types.ts";

export { CpeControlValidationError } from "./control-error.ts";

/**
 * What a router is to FengSui, whatever its brand: the shapes its readings are turned into (telemetry,
 * RF and carriers, neighbour cells, connected devices, router settings), the lock commands and the
 * lock state, and what is judged from them alone (whether a lock still holds, whether a cell was seen,
 * whether a read failed because this model has no such thing). Nothing here sends a request: a
 * brand's requests are its driver's (`src/drivers/`).
 */

export interface CaBannerComponent {
  bandwidthMhz: number;
  arfcn: number;
  band: string;
  rat: "LTE" | "NR";
}

export interface McsCodewordMetric {
  label: string;
  index: number;
  modulation: string | null;
}

export interface TxPowerMetrics {
  puschDbm: number | null;
  pucchDbm: number | null;
  srsDbm: number | null;
  prachDbm: number | null;
}

export interface SecondaryCellEntry {
  rat: "LTE" | "NR";
  arfcn: number | null;
  band: string;
  bandwidthMhz: number | null;
  pci: number | null;
  rsrpDbm: number | null;
  rsrqDb: number | null;
  rssiDbm: number | null;
  sinrDb: number | null;
}

export interface NeighborCellEntry {
  rat: "LTE" | "NR";
  arfcn: number | null;
  band: string;
  pci: number | null;
  rsrpDbm: number | null;
  rsrqDb: number | null;
  rssiDbm: number | null;
  sinrDb: number | null;
}

export interface CellIdentityVerification {
  hasCellIdDecimal: boolean;
  hasCellInfoHex: boolean;
  eciDecimalMatchesHex: boolean | null;
  tacDecimalMatchesHex: boolean | null;
  eNodeBDerivationMatchesTag: boolean | null;
  sectorIdBitWidthOk: boolean | null;
}

/** A 3G (WCDMA) serving cell's readings (3GPP TS 25.215): RSCP, Ec/Io and the primary scrambling code. */
export interface WcdmaSignal {
  rscpDbm: number | null;
  ecioDb: number | null;
  psc: number | null;
}

export interface RfSignalSnapshot {
  operatorName: string;
  plmnNumeric: string;
  ratCode: string;
  /** A driver can report one radio's signal without knowing the serving mode. */
  modeUnreported?: true;
  caBannerRaw: string;
  caCarriers: CaBannerComponent[];
  caActive: boolean;
  caComponentCount: number;
  totalAggregatedBandwidthMhz: number;
  pccBand: string;
  pci: number | null;
  earfcnRaw: string;
  nrArfcnRaw: string;
  lteUlBandwidthMhz: number | null;
  lteDlBandwidthMhz: number | null;
  nrUlBandwidthMhz: number | null;
  nrDlBandwidthMhz: number | null;
  lteRsrpDbm: number | null;
  lteRsrqDb: number | null;
  lteRssiDbm: number | null;
  lteSinrDb: number | null;
  nrRsrpDbm: number | null;
  nrRsrqDb: number | null;
  nrSinrDb: number | null;
  transmissionMode: string;
  lteMimoRank: number | null;
  nrMimoRank: number | null;
  lteCqi0: number | null;
  lteCqi1: number | null;
  nrCqi0: number | null;
  nrCqi1: number | null;
  lteUlMcs: McsCodewordMetric[];
  lteDlMcs: McsCodewordMetric[];
  nrUlMcs: McsCodewordMetric[];
  nrDlMcs: McsCodewordMetric[];
  lteTxPower: TxPowerMetrics;
  nrTxPower: TxPowerMetrics;
  lteScc: SecondaryCellEntry[];
  nrScc: SecondaryCellEntry[];
  cellIdDisplay: string;
  eNodeBDisplay: string;
  tacDisplay: string;
  identityVerification: CellIdentityVerification;
  /** The 3G serving cell, when the router is on 3G and reports it (`null` otherwise). */
  wcdma: WcdmaSignal | null;
  /** The radio connection is active (RRC connected) rather than idle; `null`: not reported. */
  rrcConnected: boolean | null;
  /** The QoS class (QCI / 5QI) of the default bearer, where the router reports it. */
  qci: number | null;
  /** Uplink MIMO layers of the primary carrier, where the router reports them. */
  ulMimoLayers: number | null;
}

export type TerminalAccessMedium =
  | "LAN_1000M"
  | "LAN_100M"
  | "LAN_OTHER"
  | "WIFI_2_4G"
  | "WIFI_5G"
  | "WIFI_OTHER"
  /** The router lists the device without saying whether it is wired or on Wi-Fi (a DHCP lease). */
  | "UNKNOWN";

export interface TerminalHostEntry {
  /** An opaque, short-lived selection bound to this host, not its raw router ID. */
  nickname?: NicknameOption;
  /** Keep a local alias out of router-owned lists, even when nickname editing is disabled. */
  routerDisplayName?: string;
  /** A driver merged more than one device row with this MAC. */
  ambiguousMac?: true;
  macAddress: string;
  displayName: string;
  active: boolean;
  interfaceType: string;
  layer2Interface: string;
  frequency: string;
  medium: TerminalAccessMedium;
  negotiatedRateMbps: number | null;
  rssi: number | null;
  ipv4Address: string;
  ipv6Addresses: string[];
  ipv6Active: boolean;
  addressSource: string;
  leaseTimeRemainingSec: number | null;
  associatedTimeSec: number | null;
  /** `IsLocalDevice`: the router's mark for the client that requested HostInfo (FengSui's host). */
  isLocalDevice: boolean;
}

export interface TopologySummary {
  topLevelNodes: number;
  totalActiveNodes: number;
  meshChildNodes: number;
  ethernetNodes: number;
  wirelessNodes: number;
}

export interface DeviceIdentitySnapshot {
  deviceName: string;
  marketingName: string;
  hardwareVersion: string;
  softwareVersion: string;
  webUiVersion: string;
  uptimeSec: number;
  workMode: string;
  wanIpv4: string;
  wanDnsV4: string[];
  wanIpv6: string;
  wanDnsV6: string[];
  connectionStatus: string;
  /** A serving cell is not evidence that the data connection works. */
  connectionInferred?: true;
  signalIconBars: number;
  simStatus: string;
  /** `<Imei>` of `/api/device/information`; `""` when the firmware omits it. */
  imei: string;
  /** `<Imsi>`; `""` when absent. */
  imsi: string;
  /** The SIM's own number (`<Msisdn>`); most SIMs leave it empty. */
  msisdn: string;
  /** `<WanMacAddress>`, else `<MacAddress1>`; `""` when absent. */
  macAddress: string;
  /** The SIM card's ICCID (`<Iccid>`); `""` when the router names none. */
  iccid: string;
  /**
   * `true` only on the masked copies Bearer API / SSE clients and MCP get while their token masks identifiers
   * (src/redact.ts), where the identifiers above, the WAN addresses and DNS servers are masked.
   * The daemon's own snapshot, and what the web console receives, always carry the plain values.
   */
  sensitiveRedacted: boolean;
}

export interface BandConfigSnapshot {
  networkMode: string;
  networkBandHex: string;
  lteBandHex: string;
  activeLteBands: number[];
  /**
   * The field a 5G HiLink router's `net-mode` names its mode by, as it reported them (the H168-383:
   * `networkOption` with `00`, `LTEBandOption` with `03`); left out where it reports none. The band
   * lock writes the mode along with them (`NetModeKeep`).
   */
  networkOption?: string;
  lteBandOption?: string;
}

export interface TrafficTelemetryDto {
  /** Numeric fields keep their legacy zero placeholders for missing directions. */
  unreportedRates?: ("download" | "upload")[];
  downloadBytesPerSec: number;
  uploadBytesPerSec: number;
  downloadBps: number;
  uploadBps: number;
  downloadRateFormatted: string;
  uploadRateFormatted: string;
  /** Usage fields whose numeric zero is only the old DTO's fallback. */
  unreportedUsage?: ("today" | "month" | "monthDownload" | "monthUpload")[];
  todayUsedBytes: number;
  todayUsedBytesStr: string;
  todayUsedFormatted: string;
  todayDurationSec: number;
  monthDownloadBytes: number;
  monthDownloadBytesStr: string;
  monthUploadBytes: number;
  monthUploadBytesStr: string;
  monthTotalBytes: number;
  monthTotalBytesStr: string;
  monthTotalFormatted: string;
  monthDurationSec: number;
  monthLastClearDate: string;
  sessionConnectTimeSec: number;
  sessionDownloadBytesStr: string;
  sessionUploadBytesStr: string;
  totalUsedBytesStr: string;
  totalConnectTimeSec: number;
  billingStartDay: number | null;
  dataLimitRaw: string;
  monthThresholdPercent: number | null;
}

export interface ThermalSnapshot {
  /** The hottest sensor the router reports. */
  temperatureCelsius: number | null;
  temperatureSupported: boolean;
  /** Each sensor the router names apart (empty: it reports one value, or none). */
  sensors: TemperatureSensor[];
}

/**
 * Parts of a telemetry poll that a model nobody verified may lack (`unavailable`). `uptime`: the router
 * reports no uptime of its own (some other brands), so `device.uptimeSec` holds no reading.
 */
export type TelemetryPart = "signal" | "status" | "traffic" | "month" | "uptime";
export interface GlobalTelemetrySnapshot {
  capturedAtIso: string;
  capturedAtMs: number;
  /**
   * Only on a model nobody verified (read the tolerant way): the parts this poll's router answered
   * with an error code. Their fields hold no data then (zeros, empty), so show them as not
   * available, never as measured. Absent on the H168-383, which must answer every part.
   */
  unavailable?: TelemetryPart[];
  device: DeviceIdentitySnapshot;
  rf: RfSignalSnapshot;
  bandConfig: BandConfigSnapshot;
  traffic: TrafficTelemetryDto;
  thermal: ThermalSnapshot;
  /** `GET /api/sms/sms-count` piggybacked on the telemetry session; `null` when SMS is disabled or unavailable. */
  sms: SmsCounters | null;
  /** Battery, SIM card, airplane mode, roaming, the router's own load (`src/router-status.ts`); `null`: it reports none of it. */
  status: RouterStatusSnapshot | null;
  /** The last redial the router accepted (kept for 15 minutes), and what the polls since have seen of it. */
  redial?: RedialStatus;
}

export interface NeighborScanSnapshot {
  capturedAtIso: string;
  capturedAtMs: number;
  lteNeighbors: NeighborCellEntry[];
  nrNeighbors: NeighborCellEntry[];
  totalCount: number;
}

/** Alternatives to the main device list. DHCP leases do not establish online status. */
export type HostListSource = "lan/HostInfo" | "wlan/host-list" | "dhcp-leases";

export interface TerminalTopologySnapshot {
  /** Matches access-control snapshots read from the same router observation. */
  routerRevision?: string;
  capturedAtIso: string;
  capturedAtMs: number;
  /** `wlan/host-list` holds Wi-Fi clients only. For `dhcp-leases`, active=false means unknown. */
  source?: HostListSource;
  /** Active rows counted by the driver but omitted from hosts for lack of a usable address. */
  unidentifiedActive?: number;
  hosts: TerminalHostEntry[];
  summary: TopologySummary;
  countsByMedium: Record<TerminalAccessMedium, number>;
}

/** `hybrid` (internal and external together) is a mode of some other brands' routers; the H168-383 has the first three. */
export type AntennaModeName = "auto" | "internal" | "external" | "hybrid";

export interface FirewallSwitchState {
  mainSwitch: boolean;
  ipFilterSwitch: boolean;
  wanPortPingSwitch: boolean;
  macFilterSwitch: boolean;
  urlFilterSwitch: boolean;
}

export interface RouterSettingsSnapshot {
  /** Optional identity of this router observation, for confirming security changes. */
  routerRevision?: string;
  capturedAtIso: string;
  capturedAtMs: number;
  upnpEnabled: boolean;
  dmzEnabled: boolean;
  dmzIpAddress: string;
  firewall: FirewallSwitchState;
  natType: number;
  bridgeModeEnabled: boolean;
  wifi7: {
    mloEnable: boolean;
    dbhoEnable: boolean;
  };
  antenna: {
    mode: AntennaModeName;
    rawCode: string;
    antenna1Inserted: boolean;
    antenna2Inserted: boolean;
  };
  mobileDataEnabled: boolean;
  /**
   * The latest accepted write of each followed setting, and what the readings since say of it. The
   * fields above always hold values read from the router: a write nobody has read back is only here.
   * Kept with this snapshot: after a restart the first read of the devices or the access control retires
   * the snapshot, and the records then wait in memory for the next settings read. Another restart before
   * that read loses them; the settings themselves are read again all the same.
   */
  writes?: SettingWrite[];
  /**
   * The snapshot comes from a read of the router. Earlier versions put values asked for into the stored
   * one, and left no such mark: theirs is dropped at the start, never shown as a reading.
   */
  fromRead?: true;
}

export interface PersistedLockState {
  mode: "unlocked" | "band_lock" | "cell_lock";
  updatedAtIso: string;
  lteBands: number[] | "all";
  /** When firmware supports different LTE lock forms, remember which one holds this lock. */
  lteBandPath?: "net-mode" | "lock-freq";
  /** A requested release on lock-freq needs a fresh read before another change or recovery. */
  pendingLteRelease?: true;
  pendingNrRelease?: true;
  /** net-mode holds its own LTE mask independently of lock-freq. */
  pendingLteMaskRelease?: true;
  /** A retained band selection with separate primary and secondary carriers.
   * These two fields are comparison evidence only, never rollback targets. */
  retainedBandInfo?: Partial<Record<"LTE" | "NR", { primary: number[]; all: string }>>;
  /** Configured bands and mode read back after a lock. The target cell's band is not a band setting. */
  bandReadback?: {
    /** Offered groups used to interpret this form, never a restore target. */
    bandForm?: DriverBandForm;
    /** "all" on this reading represents an explicit selection of the listed bands. */
    explicitBands?: true;
    /** Factory lists named by a shared reset. NSA may only be read back. */
    resetDefaults?: DriverBandForm;
    /** A later default list must cover previously seen selections and advertised bands. */
    observedBands?: { lte: number[]; nr: number[] };
    lteBands: number[] | "all" | null;
    nrBands: number[] | "all" | null;
    nrNsaBands?: number[] | "all" | null;
    networkMode: DriverNetworkMode | null;
    modeParts?: DriverModeParts;
    /** A submitted field whose post-write query was silent. A fresh
     * reading may confirm the target or leave the original in place. */
    unconfirmed?: {
      /** A later, separate release, not part of the first combined form. */
      releases?: GuardedBands;
      /** A numeric list stays protected as a restriction until a later
       * factory table confirms it opens the group. A first combined
       * selection can retire only as a whole. */
      listed?: {
        lte?: number[];
        nr?: number[];
        together?: { lte: number[]; nr: number[] };
        /** A factory table proves availability, not application. */
        applied?: Partial<Record<"lte" | "nr" | "together", true>>;
      };
      /** Acknowledged clears without an immediate cell reading. */
      cellReleases?: ("LTE" | "NR")[];
      /** What the driver expected a completed reset to release. */
      fullReset?: { nr: boolean; mode: boolean; cells: ("LTE" | "NR")[] };
      lteBands?: number[] | "all";
      nrBands?: number[] | "all";
      nrNsaBands?: number[] | "all";
      networkMode?: DriverNetworkMode;
      modeParts?: Partial<DriverModeParts>;
    };
    /** Fields reported during the watch or required by the cell command. Missing data cannot confirm an unchanged lock. */
    cellFields?: Partial<Record<"lteCell" | "nrCell", ("arfcn" | "pci" | "band" | "scsKhz")[]>>;
  };
  /** The band lists beside a cell lock are independent selections, not the cell's own band. */
  separateBandLock?: true;
  /** A separate LTE mask was read alongside the cell lock or explicitly written later. */
  explicitLteMask?: true;
  nrBands: number[];
  cellLock: {
    rat: "LTE" | "NR";
    band: number;
    arfcn: number;
    pci: number | null;
    /** NR spacing requested on a module that also reports it. */
    scsKhz?: number;
    /** Further candidate cells locked with it (same RAT), on a router that locks several at once. */
    more?: Array<{ band: number; arfcn: number; pci: number }>;
  } | null;
}

/** Independent restrictions made during the current watch, excluding earlier settings. */
export type GuardedBands = Partial<Record<"lte" | "nr" | "networkMode", true>>;

export function bandsAfterReleases(guarded: GuardedBands | undefined, released: GuardedBands): GuardedBands | undefined {
  if (!guarded) return;
  const left = { ...guarded };
  for (const key of ["lte", "nr", "networkMode"] as const) if (released[key]) delete left[key];
  return left;
}

/** Targets actually requested during a single experimental lock watch. */
export type GuardedCells = Partial<Record<"LTE" | "NR", NonNullable<PersistedLockState["cellLock"]>>> & {
  /** A settled cell carried into a new watch. Compare it, never release it. */
  retained?: NonNullable<PersistedLockState["cellLock"]>;
  /** A band-only change to a separate mask can leave both settled cells intact. */
  retainedPeer?: NonNullable<PersistedLockState["cellLock"]>;
  /** lock-freq reads confirmed during a partial recovery. Only the separate LTE mask remains. */
  frequencyChecked?: ReadonlyArray<"LTE" | "NR">;
};

/** On a partial release keep exactly the cells that have not been
 * confirmed free. A later selection of the same PCI is a new choice. */
export function remainingCells(guarded: GuardedCells | undefined, released: readonly ("LTE" | "NR")[]): GuardedCells {
  const remaining = { ...guarded };
  for (const rat of released) {
    delete remaining[rat];
    if (remaining.retained?.rat === rat) delete remaining.retained;
    if (remaining.retainedPeer?.rat === rat) delete remaining.retainedPeer;
  }
  if (!remaining.retained && remaining.retainedPeer) {
    remaining.retained = remaining.retainedPeer;
    delete remaining.retainedPeer;
  }
  return remaining;
}

/** Narrow the set only on positive release evidence. Presence of an
 * unrelated band or cell does not make it an automatic recovery target. */
export function remainingBandTargets(bands: GuardedBands | undefined, lock: PersistedLockState): GuardedBands | undefined {
  if (!bands) return;
  const left = { ...bands };
  if (lock.lteBands === "all" && !lock.pendingLteMaskRelease && !lock.pendingLteRelease) delete left.lte;
  if (!lock.nrBands.length && !lock.pendingNrRelease) delete left.nr;
  return left;
}

export function onlyCellTargets(bands: GuardedBands | undefined, cells: GuardedCells | undefined): boolean {
  return !!bands && !bands.lte && !bands.nr && !bands.networkMode && !!(cells?.LTE || cells?.NR);
}

/** A cell-only watch never owns a pre-existing band mask or a retained peer. */
export function releaseComplete(lock: PersistedLockState, cells: GuardedCells | undefined, kind?: "cell" | "band", bands?: GuardedBands): boolean {
  if (lock.mode === "unlocked") return true;
  if (kind !== "cell" && (!bands || bands.lte || bands.nr || bands.networkMode)) return false;
  if (cells?.LTE || cells?.NR) return false;
  const rat = lock.cellLock?.rat;
  return !rat || rat === cells?.retained?.rat || rat === cells?.retainedPeer?.rat;
}

export interface BandLockCommand {
  lteBands?: ReadonlyArray<BandInput> | "all";
  nrBands?: ReadonlyArray<BandInput> | "all";
  /**
   * The mode a driver brand switches to along with the lock (REST and MCP never send it). A Huawei
   * band lock keeps the mode the router is in instead (`NetModeKeep`).
   */
  networkMode?: "00" | "03" | "08";
}

export interface CellLockCommand {
  rat: "LTE" | "NR";
  band: BandInput;
  arfcn: number;
  pci?: number;
  /**
   * Further candidate cells of the same RAT, each with its PCI: the router picks among them. Only a
   * router whose interface locks several cells at once takes them; every other one refuses them before
   * anything is queued.
   */
  more?: ReadonlyArray<CellLockCandidate>;
}

/** One more cell a lock may name. */
export interface CellLockCandidate {
  band: BandInput;
  arfcn: number;
  pci: number;
}

export interface SecurityUpdateCommand {
  upnpEnabled?: boolean;
  dmz?: {
    enabled: boolean;
    ipAddress?: string;
  };
  firewall?: Partial<FirewallSwitchState>;
}

/** A read section this router does not provide (a tolerant read on a model nobody verified). */
export class SectionUnavailableError extends Error {
  /** The router's error code; `null` when it answered something FengSui could not read. */
  readonly code: string | null;

  constructor(what: string, code: string | null) {
    super(`${what} is not available on this router${code ? ` (${code})` : ""}`);
    this.name = "SectionUnavailableError";
    this.code = code;
  }
}

/** Error codes that say an endpoint is not there for FengSui (as in the identification probe). */
export const NOT_HERE_CODES: ReadonlySet<string> = new Set(["100002", "100003"]);

/**
 * Whether a tolerant read failed because this model does not provide the section: the router's code
 * (`null`: an answer FengSui's parser refused, or no encrypted channel), or `undefined` for anything
 * that may pass (transport, deadline, session, another code), which fails the session as before.
 */
export function sectionUnavailableCode(err: unknown): string | null | undefined {
  if (err instanceof SectionUnavailableError) return err.code;
  if (err instanceof CpeApiError) return NOT_HERE_CODES.has(err.code) ? err.code : undefined;
  if (err instanceof CpeAnswerFormatError || err instanceof CpeEncryptionUnavailableError) return null;
  return undefined;
}

export function topologySnapshot(hosts: TerminalHostEntry[], summary: TopologySummary, unidentified: readonly TerminalAccessMedium[] = []): TerminalTopologySnapshot {
  const countsByMedium: Record<TerminalAccessMedium, number> = {
    LAN_1000M: 0,
    LAN_100M: 0,
    LAN_OTHER: 0,
    WIFI_2_4G: 0,
    WIFI_5G: 0,
    WIFI_OTHER: 0,
    UNKNOWN: 0,
  };
  // Keep the original rows for protection and nickname ambiguity checks.
  for (const h of accessHosts(hosts).values()) {
    if (h.active) countsByMedium[h.medium] += 1;
  }

  for (const medium of unidentified) countsByMedium[medium] += 1;
  const nowMs = Date.now();
  return {
    capturedAtIso: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    hosts,
    ...(unidentified.length ? { unidentifiedActive: unidentified.length } : {}),
    summary,
    countsByMedium,
  };
}

interface ObservedCell {
  rat: "LTE" | "NR";
  band: number | null;
  arfcn: number | null;
  pci: number | null;
}

function bandOrNull(label: string): number | null {
  try {
    return parseBandNumber(label);
  } catch {
    return null;
  }
}

/**
 * The cell the router is registered on. `pccBand` names its technology: `N41` on a 5G SA connection,
 * where the frequency is in `nrArfcnRaw`; `B3` on LTE, an EN-DC connection included. The carrier
 * banner, which lists it first, covers firmware that leaves the frequency out.
 */
function servingCell(rf: RfSignalSnapshot): ObservedCell {
  const rat = /^\s*N/i.test(rf.pccBand) ? "NR" : "LTE";
  const arfcn = (rat === "NR" ? /(\d+)/.exec(rf.nrArfcnRaw) : /DL:(\d+)/.exec(rf.earfcnRaw))?.[1];
  return { rat, band: bandOrNull(rf.pccBand), arfcn: arfcn ? Number(arfcn) : (rf.caCarriers.find((carrier) => carrier.rat === rat)?.arfcn ?? null), pci: rf.pci };
}

/**
 * Whether a cell (PCI given) or frequency (no PCI) lock targets something the modem has actually
 * reported: the serving cell, an aggregated carrier, a secondary cell or an entry of the latest
 * neighbour scan. Lets agent-facing adapters refuse locks onto invented PCI/ARFCN combinations.
 */
export function isObservedCellTarget(
  command: CellLockCommand,
  telemetry: GlobalTelemetrySnapshot | null,
  neighbors: NeighborScanSnapshot | null
): boolean {
  const band = bandOrNull(String(command.band));
  const observed: ObservedCell[] = [];
  if (telemetry) {
    const rf = telemetry.rf;
    observed.push(servingCell(rf));
    for (const carrier of rf.caCarriers) {
      observed.push({ rat: carrier.rat, band: bandOrNull(carrier.band), arfcn: carrier.arfcn, pci: null });
    }
    for (const scc of [...rf.lteScc, ...rf.nrScc]) {
      observed.push({ rat: scc.rat, band: bandOrNull(scc.band), arfcn: scc.arfcn, pci: scc.pci });
    }
  }
  for (const cell of [...(neighbors?.lteNeighbors ?? []), ...(neighbors?.nrNeighbors ?? [])]) {
    observed.push({ rat: cell.rat, band: bandOrNull(cell.band), arfcn: cell.arfcn, pci: cell.pci });
  }
  return observed.some(
    (cell) =>
      cell.rat === command.rat &&
      cell.band === band &&
      cell.arfcn === command.arfcn &&
      (command.pci === undefined || cell.pci === command.pci)
  );
}

/** Once a reliable LTE reading arrives after an unconfirmed release, pin
 * this choice to that observation. A later re-selection is a new edit. */
export function confirmLteMaskRelease(lock: PersistedLockState, reported: ReadonlyArray<number>, supported: ReadonlyArray<number>): PersistedLockState {
  if (!lock.pendingLteMaskRelease || !reported.length) return lock;
  const left = { ...lock };
  delete left.pendingLteMaskRelease;
  if (!lteMaskReplaced({ ...left, explicitLteMask: true, lteBands: "all" }, reported, supported)) {
    left.lteBands = "all";
    left.explicitLteMask = true;
    if (!left.cellLock && left.nrBands.length === 0) left.mode = "unlocked";
  }
  return left;
}

/** Only a reported band setting can contradict the applied LTE mask. A serving
 * carrier can change during an outage and does not by itself prove a new lock. */
export function lteMaskReplaced(lock: PersistedLockState, reported: ReadonlyArray<number>, supported: ReadonlyArray<number> = H168_383_LTE_BANDS): boolean {
  if ((lock.mode === "cell_lock" && !lock.explicitLteMask) || !reported.length) return false;
  if (lock.lteBands === "all") {
    return !(supported.length > 0 && supported.every(b => reported.includes(b))) && !Array.from({ length: 63 }, (_, i) => i + 1).every(b => reported.includes(b));
  }
  return lock.lteBands.length !== reported.length || !lock.lteBands.every(b => reported.includes(b));
}

/** A lock applied less than this long before a snapshot may still be settling (modem re-attach). */
export const LOCK_SETTLE_MS = 90_000;

export interface LockVerification {
  /**
   * `consistent`: the router matches the lock FengSui applied; `drift`: it does not (changed in the
   * WebUI, dropped by the modem, or never taken); `settling`: mismatch within `LOCK_SETTLE_MS` of
   * applying it; `unknown`: no telemetry, or no observation decides a locked component.
   */
  status: "consistent" | "drift" | "settling" | "unknown";
  /** `capturedAtIso` of the telemetry snapshot that was checked. */
  checkedAtIso: string | null;
  /** LTE bands the router reports enabled (`GET /api/net/net-mode`), its only lock read-back. */
  routerLteBands: number[] | null;
  /** English, one entry per mismatch. */
  issues: string[];
  /**
   * With `unknown`: everything that can be checked matches, and only 5G bands on FengSui's record,
   * which the router does not let it read back, are left open.
   */
  openPart?: "recorded_nr_bands";
}

function bandList(prefix: "B" | "N", bands: ReadonlyArray<number>): string {
  return bands.map((b) => `${prefix}${b}`).join(", ");
}

function describeCell(prefix: "B" | "N", band: number | null, arfcn: number | null, pci: number | null): string {
  return `${prefix}${band ?? "?"}/${arfcn ?? "?"}${pci !== null ? `/PCI ${pci}` : ""}`;
}

/**
 * Reconcile FengSui's persisted lock state with a telemetry snapshot. `GET /api/net/lock-freq` is
 * not readable on the H168-383 (`100003`), so only the LTE band mask (`/api/net/net-mode`) is a true
 * read-back; NR band locks and cell locks are checked against the carriers the modem serves on.
 */
export function verifyLockState(
  lockState: PersistedLockState,
  telemetry: GlobalTelemetrySnapshot | null,
  /** The bands an unlock enables on this model: the H168-383's, or what another model advertises (phase 3). */
  supportedLteBands: ReadonlyArray<number> = H168_383_LTE_BANDS,
  /** `false` on a model that keeps its 4G band lock on `lock-freq` (H155, H153, H158): its net-mode LTE mask says nothing of the lock. */
  lteLockOnNetMode = true,
  /** `true` on a model whose `lock-freq` is read back: its 5G bands beside a 4G cell lock are a reading, not only a record. */
  nrBandsReadBack = false
): LockVerification {
  if (!telemetry) {
    return { status: "unknown", checkedAtIso: null, routerLteBands: null, issues: [] };
  }
  const rf = telemetry.rf;
  const routerLteBands = telemetry.bandConfig.lteBandHex ? [...telemetry.bandConfig.activeLteBands] : null;
  const issues: string[] = [];
  let undecided = !!lockState.bandReadback?.unconfirmed?.fullReset;

  const serving = servingCell(rf);
  // On a 5G SA connection no LTE cell serves, and N41 is not LTE band 41
  const pcc: Omit<ObservedCell, "rat"> = serving.rat === "LTE" ? serving : { band: null, arfcn: null, pci: null };
  const lteCarrierBands = [
    ...new Set(
      [pcc.band, ...rf.caCarriers.filter((c) => c.rat === "LTE").map((c) => bandOrNull(c.band)), ...rf.lteScc.map((c) => bandOrNull(c.band))].filter(
        (b): b is number => b !== null
      )
    ),
  ].sort((a, b) => a - b);
  const nrCarriers = [
    ...(serving.rat === "NR" ? [{ band: serving.band, arfcn: serving.arfcn, pci: serving.pci }] : []),
    ...rf.caCarriers.filter((c) => c.rat === "NR").map((c) => ({ band: bandOrNull(c.band), arfcn: c.arfcn, pci: null as number | null })),
    ...rf.nrScc.map((c) => ({ band: bandOrNull(c.band), arfcn: c.arfcn, pci: c.pci })),
  ];

  // For a silent post-write field, both the original and the submitted
  // list are still possible. A carrier outside both is evidence of drift.
  const read = lockState.bandReadback;
  const pending = read?.unconfirmed;
  const possible = (original: number[] | "all" | null | undefined, target: number[] | "all") => {
    undecided = true;
    return Array.isArray(original) && Array.isArray(target) ? [...new Set([...original, ...target])] : "all";
  };
  const lte = pending?.lteBands ? possible(read?.lteBands, pending.lteBands) : lockState.lteBands;
  // A cell lock alone does not set the net-mode mask. A later LTE band command can set it independently.
  if (!pending?.lteBands && (lockState.mode !== "cell_lock" || lockState.explicitLteMask) && lteLockOnNetMode) {
    if (!routerLteBands) {
      undecided = true;
    } else if (lockState.lteBands === "all") {
      if (!routerLteBands.length || lteMaskReplaced(lockState, routerLteBands, supportedLteBands)) {
        issues.push(`LTE is not unlocked: the router enables only ${bandList("B", routerLteBands)}`);
      }
    } else {
      const expected = [...lockState.lteBands].sort((a, b) => a - b);
      if (expected.join() !== routerLteBands.join()) {
        issues.push(`LTE bands on the router (${bandList("B", routerLteBands)}) differ from the applied lock (${bandList("B", expected)})`);
      }
    }
  }

  const checkBands = lockState.mode === "band_lock" || lockState.separateBandLock === true;
  // Without the mask, only a serving LTE carrier can decide a 4G band lock
  if (!lteLockOnNetMode && checkBands && lte !== "all" && lteCarrierBands.length === 0) undecided = true;

  if (checkBands && lte !== "all") {
    const allowed = lte;
    for (const band of lteCarrierBands.filter((b) => !allowed.includes(b))) {
      issues.push(`serving LTE carrier B${band} is outside the locked LTE bands (${bandList("B", allowed)})`);
    }
  }

  const nsa = read?.nrNsaBands;
  if (checkBands && (lockState.nrBands.length || Array.isArray(nsa) || pending?.nrBands || pending?.nrNsaBands)) {
    // When the primary cell is LTE, an NR secondary carrier uses the NSA list.
    const secondary = serving.rat === "LTE" && (nsa != null || pending?.nrNsaBands != null);
    const target = secondary ? pending?.nrNsaBands : pending?.nrBands;
    const selection = target ? possible(secondary ? nsa : read?.nrBands, target) : secondary ? nsa : lockState.nrBands;
    const allowed = Array.isArray(selection) ? selection : [];
    const servedNr = [...new Set(nrCarriers.map((c) => c.band).filter((b): b is number => b !== null))];
    if (servedNr.length === 0 || !allowed.length || (nsa != null && serving.band === null)) undecided = true;
    else for (const band of servedNr.filter((b) => !allowed.includes(b))) {
      issues.push(`NR carrier N${band} is outside the locked NR bands (${bandList("N", allowed)})`);
    }
  }

  const target = lockState.mode === "cell_lock" ? lockState.cellLock : null;
  // A 5G lock from before a 4G cell lock that did not name it: it may or may not hold still
  const nrRecordOpen = !nrBandsReadBack && !checkBands && target?.rat === "LTE" && lockState.nrBands.length > 0;
  if (target?.rat === "LTE") {
    if (pcc.band === null || pcc.arfcn === null) {
      undecided = true;
    } else if (pcc.band !== target.band || pcc.arfcn !== target.arfcn || (target.pci !== null && pcc.pci !== target.pci)) {
      issues.push(
        `serving LTE cell ${describeCell("B", pcc.band, pcc.arfcn, target.pci !== null ? pcc.pci : null)} is not the locked cell ${describeCell("B", target.band, target.arfcn, target.pci)}`
      );
    }
  } else if (target?.rat === "NR") {
    if (nrCarriers.length === 0) {
      undecided = true;
    } else if (!nrCarriers.some((c) => c.band === target.band && c.arfcn === target.arfcn && (target.pci === null || c.pci === target.pci))) {
      issues.push(`no serving NR carrier matches the locked cell ${describeCell("N", target.band, target.arfcn, target.pci)}`);
    }
  }

  // A snapshot taken before, or shortly after, the lock was applied cannot contradict it yet
  const sinceLockMs = telemetry.capturedAtMs - Date.parse(lockState.updatedAtIso);
  const settling = Number.isFinite(sinceLockMs) && sinceLockMs < LOCK_SETTLE_MS;
  const status: LockVerification["status"] =
    issues.length > 0 ? (settling ? "settling" : "drift") : undecided || nrRecordOpen ? "unknown" : "consistent";
  return {
    status, checkedAtIso: telemetry.capturedAtIso, routerLteBands, issues,
    ...(status === "unknown" && !undecided ? { openPart: "recorded_nr_bands" as const } : {}),
  };
}

/** Why an automatic WAN repair (lock rollback, reconnect) wrote nothing. */
export type WanRepairSkipReason = "wan_up" | "mobile_data_off";

/**
 * Validate a security switch command without touching the CPE (run before queueing a session).
 */
export function validateSecurityUpdateCommand(command: SecurityUpdateCommand): void {
  if (
    command.upnpEnabled === undefined &&
    command.dmz === undefined &&
    command.firewall === undefined
  ) {
    throw new CpeControlValidationError("No security setting changes specified");
  }
  if (
    command.dmz?.ipAddress !== undefined &&
    command.dmz.ipAddress.trim() !== "" &&
    net.isIP(command.dmz.ipAddress.trim()) !== 4
  ) {
    throw new CpeControlValidationError(
      `Invalid DMZ host IPv4 address "${command.dmz.ipAddress.trim()}"`
    );
  }
}
