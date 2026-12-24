import type { NicknameChange, NicknameUpdate } from "./device-nickname.ts";
import { type SecurityChange } from "./network-rules.ts";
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
import type {
  AntennaModeName,
  BandLockCommand,
  CellLockCommand,
  GlobalTelemetrySnapshot,
  NeighborScanSnapshot,
  GuardedCells,
  PersistedLockState,
  RouterSettingsSnapshot,
  SecurityUpdateCommand,
  TerminalTopologySnapshot,
} from "./cpe-domain.ts";
import type { DeviceAccess } from "./device-access.ts";
import type { ReadSection, WriteFeature } from "./features.ts";
import type { DeviceProbeResult, LoginScheme, ProbeOrigin, TokenFlow } from "./device-profile.ts";
import type { DiscoverySession } from "./endpoint-discovery.ts";
import type {
  BandLockOutcome,
  LinkChangeOutcome,
  NetworkModeOutcome,
  LockContext,
  UnlockContext,
  LockOutcome,
  LoginFreeProbe,
  RollbackRequest,
  SmsListRequest,
  SmsListing,
  SmsSendOutcome,
  SmsUnreadPeek,
  WanRepairOutcome,
  Wifi7Outcome,
  WriteContext,
} from "./router-contract.ts";
import type { RouterFamily } from "./router-family.ts";
import type { PreparedSmsSubmission, SubmitSmsOptions } from "./sms/submission.ts";

/**
 * One logged-in session on the router, whatever its brand: what FengSui reads and writes inside it.
 * The backend (`src/router-backend.ts`) queues, gates, audits and records; a brand's session only
 * says what goes to the router. Each brand has one implementation: Huawei HiLink in
 * `src/drivers/huawei/driver.ts`, every other brand through its driver in `src/drivers/adapter.ts`.
 *
 * A read the router has no answer for throws (`SectionUnavailableError`, or the router's own code),
 * and the backend records it as not on this model. A write is sent once and names what it sent in
 * `write.check`; one this router has no way to do throws before sending anything.
 */
export interface RouterSession {
  readonly family: RouterFamily;
  /** Recheck a user's opt-out after any preparatory reads. Once started,
   * a multi-step command must complete (including a reconnect). */
  guardWrite<T>(write: WriteContext, verify: () => void, work: () => Promise<T>): Promise<T>;
  /** GETs for an agent's read-only endpoint discovery, where the brand's interface has them (`probe_router_endpoints`). */
  readonly discovery?: DiscoverySession;
  /** Who the router says it is (`null`: it did not say): a write confirms the model in its own session. */
  readModel(): Promise<{ model: string; softwareVersion: string | null; variant: string | null; identifier?: string } | null>;
  identify(origin: ProbeOrigin): Promise<DeviceProbeResult>;
  /** The console's connection test: what logged in (model, firmware, how the login went) and the start-up identification. */
  testIdentity(): Promise<{ identified: TestedIdentity; probe: DeviceProbeResult }>;
  readTelemetry(opts: { smsCounters: boolean; pollIntervalMs?: number }): Promise<GlobalTelemetrySnapshot>;
  readNeighbors(): Promise<NeighborScanSnapshot>;
  readTopology(): Promise<TerminalTopologySnapshot>;
  readSettings(): Promise<RouterSettingsSnapshot>;
  readAccessControl(): Promise<AccessControlSnapshot>;
  listSms(request: SmsListRequest): Promise<SmsListing>;
  /** `null`: the router reports none of them. */
  readLanSettings(section: LanSection): Promise<LanSettings | null>;
  readCellular(): Promise<CellularSettingsSnapshot | null>;

  lockBands(command: BandLockCommand, ctx: LockContext, write: WriteContext): Promise<BandLockOutcome>;
  lockCell(command: CellLockCommand, write: WriteContext, previous: PersistedLockState, guarded?: GuardedCells, observedRelease?: LockContext["observedRelease"]): Promise<LockOutcome>;
  unlockAll(write: WriteContext, ctx?: UnlockContext): Promise<PersistedLockState>;
  /** `restored`: the saved bands were written back (rather than every lock cleared). */
  rollBackLocks(request: RollbackRequest, write: WriteContext): Promise<{ outcome: WanRepairOutcome; restored: boolean }>;
  reboot(params: { confirm: boolean }, write: WriteContext): Promise<{ rebooting: true; requestedAtIso: string }>;
  reconnect(write: WriteContext): Promise<{ reconnecting: true; requestedAtIso: string }>;
  autoReconnect(write: WriteContext): Promise<WanRepairOutcome>;
  setMobileData(enabled: boolean, write: WriteContext): Promise<{ mobileDataEnabled: boolean }>;
  setSecuritySwitches(command: SecurityUpdateCommand, write: WriteContext, ctx: AccessRequestContext): Promise<void>;
  setWifi7(input: { mloEnable?: boolean; dbhoEnable?: boolean }, write: WriteContext): Promise<Wifi7Outcome>;
  setAntennaMode(mode: AntennaModeName, write: WriteContext): Promise<{ mode: AntennaModeName; rawCode: number }>;
  /** The router's own scan for nearby cells, sent once (it goes offline meanwhile). */
  scanNeighbors(write: WriteContext): Promise<NeighborScanSnapshot>;
  setSecurityRules(change: SecurityChange, ctx: AccessRequestContext, write: WriteContext): Promise<LanResult>;
  setDeviceNickname(change: NicknameChange, write: WriteContext): Promise<NicknameUpdate>;
  setDhcpReservation(change: ReservationChange, ctx: AccessRequestContext, write: WriteContext): Promise<LanResult>;
  setFirewallMacFilter(change: FirewallChange, ctx: AccessRequestContext, write: WriteContext): Promise<FirewallResult>;
  setWifiAccess(change: WifiAccessChange, ctx: AccessRequestContext, write: WriteContext): Promise<WifiWriteResult>;
  manageTimeRule(change: TimeRuleChange, ctx: AccessRequestContext, write: WriteContext): Promise<TimeRuleResult>;
  sendSms(prepared: PreparedSmsSubmission, options: SubmitSmsOptions, write: WriteContext): Promise<SmsSendOutcome>;
  markSmsRead(indices: ReadonlyArray<number>, write: WriteContext): Promise<number>;
  deleteSms(indices: ReadonlyArray<number>, write: WriteContext): Promise<number>;

  /** `fiveGMode`: how 5G attaches, on a router that keeps it apart from the mode (any other refuses it). */
  setNetworkMode(mode: NetworkMode, write: WriteContext, fiveGMode?: FiveGMode): Promise<NetworkModeOutcome>;
  scanOperators(write: WriteContext): Promise<OperatorChoice[]>;
  selectOperator(selection: OperatorSelection, write: WriteContext): Promise<LinkChangeOutcome<OperatorSelection>>;
  setSimSlot(slot: SimSlotRef, write: WriteContext): Promise<LinkChangeOutcome<SimSlotRef>>;
  setApn(choice: ApnChoice, write: WriteContext): Promise<LinkChangeOutcome<ApnRestore>>;
  revertLinkChange(change: LinkChange, write: WriteContext): Promise<WanRepairOutcome>;
  enterSimPin(pin: string, write: WriteContext): Promise<SimPinOutcome>;
  setSimPinLock(enabled: boolean, pin: string, write: WriteContext): Promise<SimPinOutcome>;
  setAirplaneMode(enabled: boolean, write: WriteContext): Promise<{ airplaneMode: boolean }>;
  /** Resolves the switch as this session read it back (`null`: it could not), never the value asked for. */
  setRoaming(enabled: boolean, write: WriteContext): Promise<{ dataRoaming: boolean | null }>;
  setDataLimit(limit: DataLimitSetting, write: WriteContext): Promise<DataLimitSetting>;
  resetTraffic(write: WriteContext): Promise<void>;
  sendUssd(request: UssdRequest, write: WriteContext): Promise<UssdAnswer>;
}

/** What a connection test tells of the router it logged in to. */
export interface TestedIdentity {
  model: string | null;
  firmware: string | null;
  loginScheme: LoginScheme;
  tokenFlow: TokenFlow;
  /** The router's encryption key came signed, and the signature verified. */
  ecc: boolean;
}

/** What a session of any brand is given by the daemon: what it knows of the router, and where it tells what it saw. */
export interface RouterSessionContext {
  readonly device: DeviceAccess;
  /** A read saw the router report its model (a poll on a replaced router still tells it apart). */
  noteRouterModel(model: string | null, softwareVersion: string | null, identifier?: string, partial?: boolean): void;
  /** An ordinary read of the device list showed a record that can be named (the identification may have met an empty list). */
  noteNicknameRow?(): void;
  /** A gap in identity invalidates earlier list confirmations until a fresh sighting. */
  accessObservation?(): number | null;
  /** Last known modem on this connection, retained over temporary gaps in the poll. */
  observedModem?(): string;
  /** A part read inside another read (the SMS counts of a poll): recorded the way the backend records a read. */
  readSection<T>(section: ReadSection, read: () => Promise<T>): Promise<T | null>;
  /** The latest poll (`null` before the first): what a write may go by without asking the router again. */
  latestTelemetry(): GlobalTelemetrySnapshot | null;
}

/** The reads that may need no session at all on a brand (nothing to ask its router). */
export type SessionlessRead = LanSection | "topology" | "settings" | "accessControl" | "sms" | "cellular" | "endpoints";

/**
 * A router brand, before any session: what its interface has, what is checked before a write is
 * queued, and what it answers without a login. The session itself comes from its connection.
 */
export interface RouterDriver {
  readonly family: RouterFamily;
  /**
   * A model of this brand was verified (the H168-383): its writes follow the gate's verified state.
   * Every write on a brand without one is experimental (recorded with its read-back).
   */
  readonly hasVerifiedModel: boolean;
  /** Some form of the brand's interface has this write; none has it: refused before anything is queued. */
  writes(feature: WriteFeature): boolean;
  /** Whether a read is worth a session on this router (`false`: nothing to ask, no session). */
  reads(section: SessionlessRead, device: DeviceAccess): boolean;
  /** FengSui keeps the SMS read state itself: marking read writes nothing to the router. */
  readonly keepsSmsReadState: boolean;
  // Checks a write passes before it is queued (each throws `CpeControlValidationError`); left out: none
  checkBandLock?(command: BandLockCommand, device: DeviceAccess): void;
  checkCellLock?(command: CellLockCommand, device: DeviceAccess): void;
  /** A 5G mode with a network mode (left out: the brand has none, and any 5G mode is refused before queueing). */
  checkNetworkMode?(mode: NetworkMode, fiveGMode: FiveGMode, device: DeviceAccess): void;
  checkSms?(prepared: PreparedSmsSubmission, device: DeviceAccess): void;
  checkAntennaMode?(mode: AntennaModeName): void;
  /** Whether this router keeps a 4G band lock in the LTE mask the polls read (left out: it does). */
  lteLockOnNetMode?(device: DeviceAccess, lock: PersistedLockState): boolean;
  /** The unread count the router gives without a login (left out: it gives none). */
  peekSmsUnread?(scheduler: LoginFreeProbe): Promise<SmsUnreadPeek | null>;
}
