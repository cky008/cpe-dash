import type { ApnChoice, ApnRestore, ApnView, DataLimitSetting, FiveGMode, NetworkMode, OperatorChoice, OperatorSelection, SimPinOutcome, SimSlotRef, UssdAnswer, UssdRequest } from "../cellular.ts";
import type { AntennaModeName, WcdmaSignal } from "../cpe-domain.ts";
import type { WriteCheck } from "../device-access.ts";
import type { CellLockState, DriverCarrier, DriverCell, DriverNeighbour, DriverBandForm, DriverModeParts, DriverNetworkMode, DriverRat, DriverTraffic, ServingMode, SubcarrierSpacingKhz } from "../protocols/readings.ts";
import type { LoginScheme } from "../device-profile.ts";
import type { DriverFamily } from "../router-family.ts";
import type { RouterStatusSnapshot, TemperatureSensor } from "../router-status.ts";
import type { SmsCounters, SmsWireMessage } from "../sms/types.ts";

/**
 * What every driver of a non-Huawei router family hands back, in one shape: FengSui turns it into
 * the same snapshots the HiLink stack produces (`src/drivers/snapshot.ts`), so the console, the
 * alerts, the history and the MCP tools need nothing per family. A field the router does not report
 * is `null`, never a made-up zero. The shapes of single readings (a cell, a carrier, a neighbour, the
 * traffic counters) are in `src/protocols/readings.ts`, where the protocol parts read into them too.
 */

export interface DriverIdentity {
  model: string | null;
  softwareVersion: string | null;
  hardwareVersion: string | null;
  /**
   * The form of the family's interface the router speaks, where the family has more than one; left
   * out: the family's own. The gate goes by it where `ROUTER_FAMILY_FACTS[family].variants` records
   * its facts; another one is only said in the device report.
   */
  variant?: string;
}

export interface DriverTelemetry extends DriverIdentity {
  /** The product name a router reports whose brand FengSui knows under one name (`unnamedModel`): shown, never what anything is keyed by. */
  productName?: string | null;
  operatorName: string | null;
  /** MCC + MNC digits. */
  plmn: string | null;
  mode: ServingMode | null;
  /** The LTE serving cell (or the 4G anchor of EN-DC). */
  lte: DriverCell | null;
  /** The NR serving cell (SA) or the NR leg of EN-DC. */
  nr: DriverCell | null;
  carriers: DriverCarrier[];
  wan: { connected: boolean | null; inferred?: true; ipv4: string | null; ipv6: string | null; uptimeSec: number | null };
  /** `null`: the router has no traffic counters FengSui reads. */
  traffic: DriverTraffic | null;
  /** The hottest temperature the router reports. */
  temperatureC: number | null;
  signalBars: number | null;
  /** Each temperature sensor the router names apart (`temperatureC` stays the hottest). */
  temperatures?: TemperatureSensor[];
  /** What the router reports of its battery, SIM card, radio, roaming and own load (the rest stays `null`). */
  status?: Partial<RouterStatusSnapshot>;
  /** The device's and the SIM card's identifiers, where the router names them (masked for API clients). */
  ids?: Partial<Record<"imei" | "imsi" | "msisdn" | "iccid", string | null>>;
  /** The 3G serving cell, when the router is on 3G. */
  wcdma?: WcdmaSignal | null;
  rrcConnected?: boolean | null;
  qci?: number | null;
  /** Uplink MIMO layers of the primary carrier. */
  ulMimoLayers?: number | null;
}

/** Locks and mode as the router reads them back; `null` where it did not say. */
export interface DriverLockState {
  /** `all`: no band lock (every band the router supports). */
  lteBands: number[] | "all" | null;
  nrBands: number[] | "all" | null;
  /** Separate NSA selection on firmware that reports it. */
  nrNsaBands?: number[] | "all" | null;
  lteCell: CellLockState | null;
  nrCell: CellLockState | null;
  networkMode: DriverNetworkMode | null;
  modeParts?: DriverModeParts;
  /** Only a known LTE-only form can ignore an explicit NR release. */
  lteOnlyBands?: true;
  /** Canonical options for a combined form where a full selection means automatic. */
  bandForm?: DriverBandForm;
  /** "all" on this reading represents an explicit selection of the listed bands. */
  explicitBands?: true;
  /** Factory lists named by a shared reset. NSA may only be read back. */
  resetDefaults?: DriverBandForm;
  /** A shared reset can return a full list instead of the usual unlocked sentinel. */
  expandedReset?: true;
  /** Explicit selections already read after reset. Only their equivalence
   * to automatic is unknown while the factory list is incomplete. */
  unconfirmedExpansion?: Partial<Record<"lteBands" | "nrBands" | "nrNsaBands", number[]>>;
  /** A reported list without the table needed to interpret it safely. */
  missingBandCapabilities?: true;
  /** Bands the router offers, when it names them. */
  supportedLte: number[] | null;
  supportedNr: number[] | null;
  /** Present for modems with a separate, writable NSA band list. */
  supportedNrNsa?: number[] | null;
  /** A reported NSA default for shared resets, not a separately writable list. */
  readOnlyNsaDefaults?: number[] | null;
}

/** Automatic changes recheck any fresher lock reading used to build a command. */
export interface DriverRestore {
  /** A cell-only watch may release these cells, leaving band selection and network mode alone. */
  cells?: readonly DriverRat[];
  requireBandWrite?(): void;
  /** Only single-radio releases can preserve a confirmed cell on the opposite radio. */
  recheck(current: DriverLockState, scope?: "single-radio"): void;
}

export interface DriverBandLockTarget {
  bandForm?: DriverBandForm;
  /** A lower bound on usable factory lists, never written to the device. */
  observedBands?: { lte: number[]; nr: number[] };
  restore?: DriverRestore;
  nrDisable?: 0 | 1 | 2;
  /** Keep LTE untouched where NR has a separate write; lte still holds the expected readback. */
  keepLte?: boolean;
  /** Undefined follows the NR command, null preserves NSA during a partial restore. */
  nrNsa?: number[] | "all" | null;
  lte: number[] | "all";
  /** `null`: leave the NR bands as they are. */
  nr: number[] | "all" | null;
  /** `null`: leave the network mode as it is. */
  networkMode: DriverNetworkMode | null;
}

export interface DriverCellLockTarget {
  rat: DriverRat;
  band: number;
  arfcn: number;
  pci: number;
  /** NR only: the subcarrier spacing some routers need (`null` on LTE). */
  scsKhz: SubcarrierSpacingKhz | null;
}

/** A lock on a channel alone: the router picks the cell on it. */
export type DriverFrequencyLockTarget = Omit<DriverCellLockTarget, "pci">;

/** How one send to one recipient ended. */
export interface DriverSmsSendOutcome {
  /**
   * `sent`: the router says it went out; `failed`: the router refused it or says it did not go out;
   * `unconfirmed`: the router took it and has not said (never sent again).
   */
  state: "sent" | "failed" | "unconfirmed";
  /** The router's code for a failure, when it gives one that may be kept. */
  code: string | null;
}

export interface DriverSmsSendOptions {
  /** How long the router is asked whether the message went out. */
  statusTimeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  /** Called once the router took the message: from then on it is on its way. */
  onAccepted: () => void;
}

/**
 * SMS on a router of a driver family, inside the session that hands it out. A message is the same
 * `SmsWireMessage` the HiLink stack produces: `index` is the handle the router's own interface names
 * it by (always above zero), `date` is `yyyy-MM-dd HH:mm:ss`, `smstat` is `0` unread, `1` read, `3`
 * sent. A write the family's interface has no way to do is left out; one that is there is sent once
 * and names what it sent in `check.endpoints`.
 */
export interface DriverSms {
  /** Every message the router stores, long ones already joined. */
  list(): Promise<SmsWireMessage[]>;
  /** The counts the 5 s poll carries; `listed` spares a family that counts by listing a second listing. */
  counters(listed?: ReadonlyArray<SmsWireMessage>): Promise<SmsCounters>;
  /**
   * Whether this router offers the send the family's interface has (`send` needs a helper this
   * router may lack). Left out: it does wherever `send` is there. Asked in a listing's session.
   */
  canSend?(): Promise<boolean>;
  /** What one delete takes: a message (the default) or the whole conversation it is in. */
  readonly deleteScope?: "message" | "conversation";
  /** Send `content` to one recipient (already checked: a dialable number, text within the segment limit). */
  send?(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome>;
  markRead?(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void>;
  delete?(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void>;
  /** `false`: the router keeps no copy of what it sends. */
  readonly keepsSent: boolean;
}

/** A device the router lists as connected to it, as its own interface names it. */
export interface DriverHost {
  /** The source coalesced several entries with the same MAC. */
  ambiguousMac?: true;
  /** As the router writes it; checked and normalised when the snapshot is made. */
  mac: string;
  name: string | null;
  ipv4: string | null;
  ipv6: string[];
  /** `lan` wired, `wifi` (band not said), `wifi_2_4` / `wifi_5`; `null`: the router does not say. */
  link: "lan" | "wifi" | "wifi_2_4" | "wifi_5" | null;
  /** A reported band beyond the 2.4 and 5 GHz link labels. */
  frequency?: "6GHz";
  /** How long it has been connected, in seconds (`null`: not said). */
  connectedSec: number | null;
  /** How long its DHCP lease has left, in seconds (`null`: not said). */
  leaseSec: number | null;
  rssiDbm: number | null;
}

/** Waiting inside a write's session (injected so tests need not wait). */
export interface DriverWait {
  sleep: (ms: number) => Promise<void>;
}

/**
 * The router's cellular data connection, where its interface can switch it: each write is sent once,
 * names what it sent in `check.endpoints` and reads the result back where the router can say.
 */
export interface DriverDataLink {
  /** Whether mobile data is switched on; `null`: the router reports its connection only, no switch to read. */
  enabled(): Promise<boolean | null>;
  /**
   * Switch mobile data on or off. Switching it off waits (bounded) until the router reports the
   * connection down, so a connect sent right after it does not land in the middle of the disconnect.
   */
  set(enabled: boolean, check: WriteCheck, wait: DriverWait): Promise<void>;
  /** The router's own redial command; left out, a redial is off, then on (`DriverRouterSession`). */
  redial?(check: WriteCheck): Promise<void>;
}

/** What a router reports of its cellular settings; a part its interface has no read for is left out. */
export interface DriverCellularState {
  dataRoaming?: boolean | null;
  /** The network mode in use (`null`: read, but not one FengSui names). */
  networkMode?: NetworkMode | null;
  /** The modes this router can be set to, where it differs from the family's own list. */
  networkModes?: NetworkMode[];
  /**
   * How 5G attaches, on a router that keeps it apart from the network mode, as `CellularSettingsSnapshot`
   * has it: `current` in the automatic mode, `kept` in the others. Left out: no such setting.
   */
  fiveGMode?: { current: FiveGMode | null; kept?: FiveGMode; options: FiveGMode[] };
  /** The SIM slots the router can switch between. */
  simSlots?: SimSlotRef[];
  /** The slot in use, as this read saw it (the poll reports it as well). */
  simSlot?: SimSlotRef | null;
  operator?: { selection: "auto" | "manual" | null; plmn: string | null } | null;
  apn?: ApnView | null;
  /** How the access point in use is switched back to (`null`: nothing FengSui could put back). */
  apnRestore?: ApnRestore | null;
  dataLimit?: { enabled: boolean | null; bytes: number | null; alertPercent: number | null } | null;
  /** Attempts the SIM card has left for its PIN, read right now (`null`: the router does not say). */
  pinAttemptsLeft?: number | null;
}

/**
 * The cellular settings of a router of a driver family, inside the session that hands it out. A write
 * the family's interface has no way to do is left out; one that is there is sent once, names what it
 * sent in `check.endpoints` (command names, never a value) and reads the result back where the
 * router can say.
 */
export interface DriverCellular {
  read(): Promise<DriverCellularState>;
  /** `wait`: for a router whose page restarts the data connection after the change. */
  setNetworkMode?(mode: NetworkMode, check: WriteCheck, wait?: DriverWait): Promise<void>;
  /** How 5G attaches, on a router whose `read` names `fiveGMode`. */
  setFiveGMode?(mode: FiveGMode, check: WriteCheck): Promise<void>;
  setSimSlot?(slot: SimSlotRef, check: WriteCheck): Promise<void>;
  /** `true`: the cellular radio goes off (the router stays reachable on the LAN). */
  setAirplaneMode?(enabled: boolean, check: WriteCheck): Promise<void>;
  /** Whether data may be used while roaming. */
  setRoaming?(enabled: boolean, check: WriteCheck): Promise<void>;
  setApn?(choice: ApnChoice, check: WriteCheck, wait: DriverWait): Promise<void>;
  /** Switch back to the access point a change replaced. */
  restoreApn?(restore: ApnRestore, check: WriteCheck, wait: DriverWait): Promise<void>;
  /** Search for networks (up to a minute; many routers drop the connection meanwhile). */
  scanOperators?(check: WriteCheck, wait: DriverWait): Promise<OperatorChoice[]>;
  selectOperator?(selection: OperatorSelection, check: WriteCheck, wait: DriverWait): Promise<void>;
  /**
   * Enter the card's PIN, once. A wrong PIN resolves `accepted: false`: nothing is sent again.
   * `wait`: for a router whose page reads the result only after a pause.
   */
  enterPin?(pin: string, check: WriteCheck, wait?: DriverWait): Promise<SimPinOutcome>;
  /** Turn "ask for the PIN at every start" on or off with the card's PIN, once. */
  setPinLock?(enabled: boolean, pin: string, check: WriteCheck, wait?: DriverWait): Promise<SimPinOutcome>;
  setDataLimit?(limit: DataLimitSetting, check: WriteCheck): Promise<void>;
  /** Clear the router's own traffic counters. */
  resetTraffic?(check: WriteCheck): Promise<void>;
  ussd?(request: UssdRequest, check: WriteCheck, wait: DriverWait): Promise<UssdAnswer>;
}

/**
 * One logged-in session on a router of a driver family. Every request goes out inside it; the
 * client logs out in `finally`. A write names what it sent in `check.endpoints` (command names,
 * never values) before it sends it.
 */
export interface DriverSession {
  readonly family: DriverFamily;
  /** `false` once the session is over: nothing goes out any more. */
  readonly open: boolean;
  /**
   * How this session logged in, for a family whose login method is chosen per router (ZTE's goform
   * pages); left out where the family logs in one way only. The client remembers the strongest one.
   */
  readonly loginScheme?: LoginScheme;
  identify(): Promise<DriverIdentity>;
  telemetry(): Promise<DriverTelemetry>;
  /** Nearby cells; a family without a documented read throws `SectionUnavailableError`. */
  neighbours(): Promise<DriverNeighbour[]>;
  /**
   * Have the router itself scan for cells, sent once: it goes offline for up to a minute meanwhile, so
   * only a confirmed write runs it, never a read. Resolves the list `neighbours` would, empty when the
   * router found none or was not done.
   */
  scanNeighbors?(check: WriteCheck, wait: DriverWait): Promise<DriverNeighbour[]>;
  lockState(): Promise<DriverLockState>;
  /** A new cell selection replaces the slot shared by both radios. */
  readonly singleCellSlot?: boolean;
  /** A band-only command cannot release either radio's configured cell. */
  readonly independentBands?: boolean;
  /** A combined form with explicit, possibly empty LTE, SA and NSA groups. */
  readonly groupedBandSelection?: boolean;
  nrDisableForMode?(mode: DriverNetworkMode): 0 | 1 | 2 | null;
  setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void>;
  setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void>;
  /**
   * Lock several candidate cells of one RAT at once (the router picks among them), on a family whose
   * notes define it; a model or module of the family that cannot throws before sending anything.
   */
  setCellLocks?(targets: ReadonlyArray<DriverCellLockTarget>, check: WriteCheck): Promise<void>;
  /** Lock a channel without naming a cell, on a family whose notes define it. */
  setFrequencyLock?(target: DriverFrequencyLockTarget, check: WriteCheck): Promise<void>;
  /** Clear band and cell locks (and go back to the automatic network mode). */
  /** A full unlock may clear a separate network mode only while its own switch allows it. */
  unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode?: () => boolean, known?: DriverBandForm): Promise<void>;
  reboot(check: WriteCheck): Promise<void>;
  /** SMS, on a family whose notes define an SMS interface. */
  readonly sms?: DriverSms;
  /** The cellular data connection, on a family whose notes define a way to switch it. */
  readonly data?: DriverDataLink;
  /** Identifies lease-only lists, even when they contain no addresses. */
  readonly hostSource?: "dhcp-leases";
  /** The devices listed by the router, on a family whose notes define a device list. */
  hosts?(): Promise<DriverHost[]>;
  /** Switch the antenna (automatic, internal, external, both), on a family whose notes define it; resolves the code it wrote. */
  setAntennaMode?(mode: AntennaModeName, check: WriteCheck): Promise<number>;
  /** The cellular settings (network mode, SIM slot, PIN, airplane mode, roaming, APN, operator, data limit, USSD) the family's notes define. */
  readonly cellular?: DriverCellular;
}

/** A session as a family's protocol opens it: the client calls `logout` in `finally`. */
export interface DriverSessionHandle extends DriverSession {
  logout(): Promise<void>;
}
